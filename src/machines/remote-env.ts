import type { DatabaseSync } from "node:sqlite"
import type { Machine } from "../shared/machine-types.ts"
import type { RoleSnapshot } from "../shared/role-types.ts"
import { parseRoleSnapshot } from "../shared/role-types.ts"
import { explicitRoleMachines, parseStoredRoleMachines } from "../shared/role-machines.ts"
import {
  LOCAL_MACHINE_ID,
  cleanRemotePath,
  validateRemoteAbsolutePath,
} from "../shared/machine-types.ts"
import { getRemoteMachineFromDb, machineView, recordMachineAudit } from "./service.ts"
import { base64Text, classifySshStderr, execSsh, isMachineFailure, machineFailure, readPinnedHostKey, scrubProxyDiagnostic, shellQuote } from "./ssh.ts"

interface RemoteRoleRow {
  id: string
  name: string
  machines?: string[]
}

function readRoleRow(db: DatabaseSync, roleId: string): RemoteRoleRow | undefined {
  let row: Record<string, unknown> | undefined
  try {
    row = db.prepare("SELECT id, name, machines_json FROM roles WHERE id = ?").get(roleId) as Record<string, unknown> | undefined
  } catch {
    try {
      row = db.prepare("SELECT id, name FROM roles WHERE id = ?").get(roleId) as Record<string, unknown> | undefined
    } catch {
      return undefined
    }
  }
  if (row === undefined) return undefined
  const machines = parseStoredRoleMachines(row.machines_json)
  return {
    id: String(row.id),
    name: String(row.name),
    ...(machines === undefined ? {} : { machines }),
  }
}

export interface ResolvedRemoteRole {
  id?: string
  name?: string
  machines?: string[]
  machineMismatch?: boolean
  fromSnapshot?: boolean
}

export interface ResolveRemoteRoleInput {
  roleId?: string
  roleSnapshot?: RoleSnapshot
  focusId?: string
  machineId: string
}

function roleFromSnapshot(snapshot: RoleSnapshot): ResolvedRemoteRole {
  const machines = explicitRoleMachines(snapshot)
  return {
    id: snapshot.id,
    name: snapshot.name,
    ...(machines === undefined ? {} : { machines }),
    fromSnapshot: true,
  }
}

function readFocusMachineBinding(db: DatabaseSync, focusId: string): {
  machineId?: string
  snapshot?: RoleSnapshot
} | undefined {
  for (const table of ["focus", "focus_archive"]) {
    try {
      const row = db
        .prepare(`SELECT machine_id, role_snapshot_json FROM ${table} WHERE id = ?`)
        .get(focusId) as Record<string, unknown> | undefined
      if (row === undefined) continue
      const machineId = typeof row.machine_id === "string" && row.machine_id.trim() !== "" ? row.machine_id.trim() : undefined
      let snapshot: RoleSnapshot | undefined
      if (typeof row.role_snapshot_json === "string" && row.role_snapshot_json.trim() !== "") {
        try {
          snapshot = parseRoleSnapshot(JSON.parse(row.role_snapshot_json))
        } catch {
          snapshot = undefined
        }
      }
      return { ...(machineId === undefined ? {} : { machineId }), ...(snapshot === undefined ? {} : { snapshot }) }
    } catch {
      continue
    }
  }
  return undefined
}

export function resolveRemoteRole(
  db: DatabaseSync,
  input: ResolveRemoteRoleInput,
): ResolvedRemoteRole {
  if (input.roleSnapshot !== undefined) {
    const resolved = roleFromSnapshot(input.roleSnapshot)
    const focus = input.focusId === undefined ? undefined : readFocusMachineBinding(db, input.focusId)
    if (focus?.machineId !== undefined && focus.machineId !== input.machineId) {
      resolved.machineMismatch = true
    }
    return resolved
  }
  const focus = input.focusId === undefined ? undefined : readFocusMachineBinding(db, input.focusId)
  if (focus !== undefined) {
    if (focus.machineId !== undefined && focus.machineId !== input.machineId) {
      return { ...(focus.snapshot === undefined ? {} : roleFromSnapshot(focus.snapshot)), machineMismatch: true }
    }
    if (focus.snapshot !== undefined) return roleFromSnapshot(focus.snapshot)
  }
  if (input.roleId === undefined || input.roleId === "") return {}
  const row = readRoleRow(db, input.roleId)
  if (row === undefined) return {}
  return {
    id: row.id,
    name: row.name,
    ...(row.machines === undefined ? {} : { machines: row.machines }),
  }
}

export interface AuthorizedRemote {
  machine: Machine
  roleId: string
  roleName: string
  cwd: string
}

export interface AuthorizeRemoteInput {
  db: DatabaseSync
  ctrlRoot: string
  machineId: string
  roleId: string | undefined
  roleSnapshot?: RoleSnapshot
  cwd: string
  focusId?: string
  actor?: string
}

function authorizeRoleForMachine(
  input: AuthorizeRemoteInput,
  machine: Machine,
): { id: string; name: string } {
  if ((input.roleId === undefined || input.roleId === "") && input.roleSnapshot === undefined) {
    throw machineFailure("PERMISSION_DENIED", "remote focus requires a role with machine binding")
  }
  const resolved = resolveRemoteRole(input.db, {
    ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
    ...(input.roleSnapshot === undefined ? {} : { roleSnapshot: input.roleSnapshot }),
    ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
    machineId: input.machineId,
  })
  if (resolved.machineMismatch === true) {
    throw machineFailure("PERMISSION_DENIED", `machine ${machine.name} is not the fixed machine for this focus`)
  }
  if (resolved.id === undefined || resolved.name === undefined) {
    throw machineFailure("PERMISSION_DENIED", "role no longer exists; reopen the Focus with a valid role")
  }
  const explicitAllows = resolved.machines !== undefined && resolved.machines.includes(machine.id)
  if (!explicitAllows) {
    throw machineFailure("PERMISSION_DENIED", `role ${resolved.name} is not bound to machine ${machine.name}`)
  }
  return { id: resolved.id, name: resolved.name }
}

export function authorizeRemote(input: AuthorizeRemoteInput): AuthorizedRemote {
  const machine = getRemoteMachineFromDb(input.db, input.machineId)
  if (machine === undefined) throw machineFailure("MACHINE_UNKNOWN", `machine not found: ${input.machineId}`)
  if (machine.kind === "local" || machine.id === LOCAL_MACHINE_ID) {
    throw machineFailure("MACHINE_UNKNOWN", "remote execution requires an SSH machine")
  }
  const role = authorizeRoleForMachine(input, machine)
  if (machine.policy.disabled) {
    throw machineFailure("MACHINE_DISABLED", `machine ${machine.name} is disabled`)
  }
  if (machine.policy.allowedRoleIds.length > 0 && !machine.policy.allowedRoleIds.includes(role.id)) {
    throw machineFailure("PERMISSION_DENIED", `machine ${machine.name} allowedRoleIds does not include role ${role.name}`)
  }
  if (readPinnedHostKey(input.ctrlRoot, machine) === undefined) {
    throw machineFailure("HOST_KEY_UNKNOWN", `machine ${machine.name} host key is not trusted`)
  }
  const cwdProblem = validateRemoteAbsolutePath(input.cwd)
  if (cwdProblem !== undefined) throw machineFailure("ROOT_NOT_FOUND", `invalid remote cwd: ${cwdProblem}`)
  return { machine, roleId: role.id, roleName: role.name, cwd: cleanRemotePath("/", input.cwd) }
}

export interface RemotePathResolution {
  inputPath: string
  resolvedPath: string
  kind: "dir" | "file" | "other" | "missing"
}

const RESOLVE_SCRIPT = [
  "b64d() { printf '%s' \"$1\" | base64 -d 2>/dev/null || printf '%s' \"$1\" | base64 -D 2>/dev/null; }",
  "target=$(b64d \"$1\") || exit 2",
  "resolve_path() {",
  "  p=$1",
  "  if [ -e \"$p\" ] || [ -L \"$p\" ]; then",
  "    if command -v realpath >/dev/null 2>&1; then",
  "      rp=$(realpath -- \"$p\" 2>/dev/null) && { printf '%s' \"$rp\"; return 0; }",
  "    fi",
  "    d=$(dirname -- \"$p\"); b=$(basename -- \"$p\")",
  "    cd -- \"$d\" 2>/dev/null || return 1",
  "    printf '%s/%s' \"$(pwd -P)\" \"$b\"",
  "    return 0",
  "  fi",
  "  d=$(dirname -- \"$p\"); b=$(basename -- \"$p\")",
  "  while [ ! -e \"$d\" ] && [ ! -L \"$d\" ] && [ \"$d\" != \"/\" ]; do",
  "    b=\"$(basename -- \"$d\")/$b\"",
  "    d=$(dirname -- \"$d\")",
  "  done",
  "  [ -e \"$d\" ] || return 1",
  "  cd -- \"$d\" 2>/dev/null || return 1",
  "  printf '%s/%s' \"$(pwd -P)\" \"$b\"",
  "}",
  "rp=$(resolve_path \"$target\") || exit 3",
  "printf 'TARGET=%s\\n' \"$rp\"",
  "if [ -d \"$rp\" ]; then k=D; elif [ -f \"$rp\" ]; then k=F; elif [ -e \"$rp\" ]; then k=O; elif [ -L \"$rp\" ]; then k=L; else k=M; fi",
  "printf 'KIND=%s\\n' \"$k\"",
].join("\n")

export function scriptCommand(script: string, args: readonly string[]): string {
  const encoded = args.map((value) => shellQuote(base64Text(value))).join(" ")
  return `sh -c ${shellQuote(script)} _ ${encoded}`
}

export function parseResolveOutput(stdout: string): { target: string; kind: string } {
  let target = ""
  let kind = ""
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith("TARGET=")) target = line.slice("TARGET=".length)
    else if (line.startsWith("KIND=")) kind = line.slice("KIND=".length)
  }
  return { target, kind }
}

export async function resolveRemotePath(
  machine: Machine,
  ctrlRoot: string,
  rawPath: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RemotePathResolution> {
  const problem = validateRemoteAbsolutePath(rawPath)
  if (problem !== undefined) throw machineFailure("PATH_DENIED", problem)
  const cleaned = cleanRemotePath("/", rawPath)
  const result = await execSsh(machine, ctrlRoot, scriptCommand(RESOLVE_SCRIPT, [cleaned]), {
    timeoutMs: options.timeoutMs ?? 15_000,
    maxOutputBytes: 64 * 1024,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (result.aborted) throw machineFailure("CANCELLED", "operation aborted")
  if (result.timedOut) throw machineFailure("TIMEOUT", "remote path resolution timed out")
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8")
    if (result.exitCode === 255 || /Host key verification failed|REMOTE HOST IDENTIFICATION|Permission denied|Authentication failed|Could not resolve hostname|Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|CTRL_PROXY_ERROR/iu.test(stderr)) {
      const proxy = machine.proxy !== undefined || /CTRL_PROXY_ERROR|Connection closed by UNKNOWN|kex_exchange_identification/iu.test(stderr)
      const code = classifySshStderr(stderr, readPinnedHostKey(ctrlRoot, machine) !== undefined, { proxy })
      throw machineFailure(code, scrubProxyDiagnostic(stderr.trim() || "SSH connection failed", machine))
    }
    throw machineFailure("ROOT_NOT_FOUND", `could not resolve remote path: ${cleaned}`)
  }
  const parsed = parseResolveOutput(result.stdout.toString("utf8"))
  if (parsed.target === "") throw machineFailure("ROOT_NOT_FOUND", `could not resolve remote path: ${cleaned}`)
  const kind: RemotePathResolution["kind"] =
    parsed.kind === "D" ? "dir" : parsed.kind === "F" ? "file" : parsed.kind === "M" ? "missing" : "other"
  return { inputPath: cleaned, resolvedPath: parsed.target, kind }
}

export async function validateRemoteDirectory(
  machine: Machine,
  ctrlRoot: string,
  cwd: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const resolution = await resolveRemotePath(machine, ctrlRoot, cwd, options)
  if (resolution.kind === "missing") {
    throw machineFailure("ROOT_NOT_FOUND", `remote working directory does not exist: ${resolution.inputPath}`)
  }
  if (resolution.kind !== "dir") {
    throw machineFailure("ROOT_NOT_FOUND", `remote working directory is not a directory: ${resolution.inputPath}`)
  }
  return resolution.resolvedPath
}

export function remoteExecAudit(input: {
  db?: DatabaseSync
  machineId: string
  roleId?: string
  focusId?: string
  tool: string
  ok: boolean
  code?: string
}): void {
  if (input.db === undefined) return
  recordMachineAudit(input.db, {
    machineId: input.machineId,
    actor: input.focusId === undefined ? `role:${input.roleId ?? "-"}` : `focus:${input.focusId}`,
    action: `tool:${input.tool}`,
    ok: input.ok,
    detail: {
      ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
      ...(input.code === undefined ? {} : { code: input.code }),
    },
  })
}

export function remoteMachineSummary(machine: Machine, ctrlRoot: string): Record<string, unknown> {
  return machineView(machine, ctrlRoot, { detail: true })
}

export function isRemoteMachineId(machineId: string | undefined): machineId is string {
  return typeof machineId === "string" && machineId !== "" && machineId !== LOCAL_MACHINE_ID
}

export { isMachineFailure }
export { base64Text }
