import type { DatabaseSync } from "node:sqlite"
import type { Machine, MachineRoot, RoleMachinePolicy } from "../shared/machine-types.ts"
import type { RoleSnapshot } from "../shared/role-types.ts"
import { parseRoleSnapshot } from "../shared/role-types.ts"
import { explicitRoleMachines, parseStoredRoleMachines, roleMachineBindingPolicy } from "../shared/role-machines.ts"
import {
  LOCAL_MACHINE_ID,
  cleanRemotePath,
  effectiveRoleMachinePolicy,
  machineAllowedByRolePolicy,
  machinePathIsWithin,
  remoteRoleApprovalAllows,
  remoteRoleToolAllowed,
  validateRemoteAbsolutePath,
} from "../shared/machine-types.ts"
import { getRemoteMachineFromDb, machineView, recordMachineAudit } from "./service.ts"
import { base64Text, classifySshStderr, execSsh, isMachineFailure, machineFailure, readPinnedHostKey, shellQuote } from "./ssh.ts"

export function parsePolicyJson(raw: unknown): RoleMachinePolicy | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    const value = JSON.parse(raw) as unknown
    if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0) return undefined
    return effectiveRoleMachinePolicy({ machinePolicy: value })
  } catch {
    return undefined
  }
}

export interface RoleMachinePolicyRow {
  id: string
  name: string
  policy: RoleMachinePolicy
  machines?: string[]
  raw: RoleMachinePolicy | undefined
}

function readRolePolicyRaw(db: DatabaseSync, roleId: string): Record<string, unknown> | undefined {
  try {
    return db
      .prepare("SELECT id, name, machine_policy_json, machines_json FROM roles WHERE id = ?")
      .get(roleId) as Record<string, unknown> | undefined
  } catch {
    try {
      return db.prepare("SELECT id, name, machine_policy_json FROM roles WHERE id = ?").get(roleId) as Record<string, unknown> | undefined
    } catch {
      return undefined
    }
  }
}

export function loadRolePolicyRow(db: DatabaseSync, roleId: string): RoleMachinePolicyRow | undefined {
  const row = readRolePolicyRaw(db, roleId)
  if (row === undefined) return undefined
  const rawPolicy = parsePolicyJson(row.machine_policy_json)
  const machines = parseStoredRoleMachines(row.machines_json)
  return {
    id: String(row.id),
    name: String(row.name),
    policy: roleMachineBindingPolicy({ machines, machinePolicy: rawPolicy }),
    ...(machines === undefined ? {} : { machines }),
    raw: rawPolicy,
  }
}

export interface ResolvedRemoteRole {
  id?: string
  name?: string
  policy?: RoleMachinePolicy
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
    policy: roleMachineBindingPolicy(snapshot),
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
  const row = loadRolePolicyRow(db, input.roleId)
  if (row === undefined) return {}
  return {
    id: row.id,
    name: row.name,
    policy: row.policy,
    ...(row.machines === undefined ? {} : { machines: row.machines }),
  }
}

export interface AuthorizedRemote {
  machine: Machine
  policy: RoleMachinePolicy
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
  tool?: string
  focusId?: string
  actor?: string
}

function authorizeRoleForMachine(
  input: AuthorizeRemoteInput,
  machine: Machine,
): { id: string; name: string; policy: RoleMachinePolicy } {
  if ((input.roleId === undefined || input.roleId === "") && input.roleSnapshot === undefined) {
    throw machineFailure("PERMISSION_DENIED", "remote focus requires a role with machinePolicy")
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
  if (resolved.id === undefined || resolved.name === undefined || resolved.policy === undefined) {
    throw machineFailure("PERMISSION_DENIED", "role no longer exists; reopen the Focus with a valid role")
  }
  const explicitAllows = resolved.machines === undefined || resolved.machines.includes(machine.id)
  if (!explicitAllows || !machineAllowedByRolePolicy(resolved.policy, machine)) {
    throw machineFailure("PERMISSION_DENIED", `role ${resolved.name} is not allowed to use machine ${machine.name}`)
  }
  return { id: resolved.id, name: resolved.name, policy: resolved.policy }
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
  if (input.tool !== undefined) {
    if (!remoteRoleToolAllowed(role.policy, input.tool)) {
      throw machineFailure("PERMISSION_DENIED", `role ${role.name} does not allow remote tool ${input.tool}`)
    }
    const approval = remoteRoleApprovalAllows(role.policy, input.tool)
    if (!approval.ok) {
      throw machineFailure("PERMISSION_DENIED", approval.reason)
    }
  }
  const cwdProblem = validateRemoteAbsolutePath(input.cwd)
  if (cwdProblem !== undefined) throw machineFailure("ROOT_NOT_FOUND", `invalid remote cwd: ${cwdProblem}`)
  return { machine, policy: role.policy, roleId: role.id, roleName: role.name, cwd: cleanRemotePath("/", input.cwd) }
}

export interface RemotePathResolution {
  inputPath: string
  resolvedPath: string
  kind: "dir" | "file" | "other" | "missing"
  roots: Array<{ input: string; resolved?: string; access: "ro" | "rw" }>
  matchedRoot?: { input: string; resolved?: string; access: "ro" | "rw" }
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
  "shift",
  "for r in \"$@\"; do",
  "  rr=$(b64d \"$r\") || { printf 'ROOT=-\\n'; continue; }",
  "  rp=$(resolve_path \"$rr\") || { printf 'ROOT=-\\n'; continue; }",
  "  if [ -d \"$rp\" ]; then printf 'ROOT=%s\\n' \"$rp\"; else printf 'ROOT=-\\n'; fi",
  "done",
].join("\n")

export function scriptCommand(script: string, args: readonly string[]): string {
  const encoded = args.map((value) => shellQuote(base64Text(value))).join(" ")
  return `sh -c ${shellQuote(script)} _ ${encoded}`
}

export function parseResolveOutput(stdout: string): { target: string; kind: string; roots: string[] } {
  let target = ""
  let kind = ""
  const roots: string[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith("TARGET=")) target = line.slice("TARGET=".length)
    else if (line.startsWith("KIND=")) kind = line.slice("KIND=".length)
    else if (line.startsWith("ROOT=")) roots.push(line.slice("ROOT=".length))
  }
  return { target, kind, roots }
}

export async function resolveRemotePath(
  machine: Machine,
  ctrlRoot: string,
  rawPath: string,
  roots: readonly MachineRoot[],
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RemotePathResolution> {
  const problem = validateRemoteAbsolutePath(rawPath)
  if (problem !== undefined) throw machineFailure("PATH_DENIED", problem)
  const cleaned = cleanRemotePath("/", rawPath)
  const result = await execSsh(machine, ctrlRoot, scriptCommand(RESOLVE_SCRIPT, [cleaned, ...roots.map((root) => root.path)]), {
    timeoutMs: options.timeoutMs ?? 15_000,
    maxOutputBytes: 64 * 1024,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (result.aborted) throw machineFailure("CANCELLED", "operation aborted")
  if (result.timedOut) throw machineFailure("TIMEOUT", "remote path resolution timed out")
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8")
    if (result.exitCode === 255 || stderr.trim() !== "") {
      const code = classifySshStderr(stderr, true)
      if (result.exitCode === 255) {
        throw machineFailure(code, stderr.trim() || "SSH connection failed")
      }
    }
    throw machineFailure("ROOT_NOT_FOUND", `path does not exist or is not reachable: ${cleaned}`)
  }
  const parsed = parseResolveOutput(result.stdout.toString("utf8"))
  if (parsed.target === "") throw machineFailure("ROOT_NOT_FOUND", `could not resolve remote path: ${cleaned}`)
  const kind: RemotePathResolution["kind"] =
    parsed.kind === "D" ? "dir" : parsed.kind === "F" ? "file" : parsed.kind === "M" ? "missing" : "other"
  const rootEntries = roots.map((root, index) => {
    const resolved = parsed.roots[index]
    return {
      input: root.path,
      ...(resolved === undefined || resolved === "-" ? {} : { resolved }),
      access: root.access,
    }
  })
  return { inputPath: cleaned, resolvedPath: parsed.target, kind, roots: rootEntries }
}

export function checkPathWithinRoots(
  resolution: RemotePathResolution,
  mode: "read" | "write" | "cwd",
): { root: { input: string; resolved?: string; access: "ro" | "rw" } } {
  const matched = resolution.roots.find((root) => {
    if (root.resolved === undefined) return false
    return machinePathIsWithin(root.resolved, resolution.resolvedPath)
  })
  if (matched === undefined) {
    throw machineFailure("PATH_DENIED", `${resolution.inputPath} is outside the machine roots`)
  }
  if (matched.resolved === undefined) {
    throw machineFailure("ROOT_NOT_FOUND", `machine root does not exist on the remote host: ${matched.input}`)
  }
  if (mode === "write" && matched.access !== "rw") {
    throw machineFailure("PATH_DENIED", `${matched.input} is read-only`)
  }
  if (mode === "cwd" && resolution.kind !== "dir") {
    throw machineFailure("ROOT_NOT_FOUND", `remote working directory does not exist or is not a directory: ${resolution.inputPath}`)
  }
  return { root: matched }
}

export async function validateRemoteDirectory(
  machine: Machine,
  ctrlRoot: string,
  cwd: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const resolution = await resolveRemotePath(machine, ctrlRoot, cwd, machine.roots, options)
  checkPathWithinRoots(resolution, "cwd")
  return resolution.resolvedPath
}

export async function checkedRemotePath(
  machine: Machine,
  ctrlRoot: string,
  cwd: string,
  inputPath: string,
  mode: "read" | "write",
  options: { signal?: AbortSignal } = {},
): Promise<{ inputPath: string; resolvedPath: string; kind: RemotePathResolution["kind"]; root: { input: string; resolved?: string; access: "ro" | "rw" } }> {
  const normalized = inputPath.startsWith("/") ? inputPath : cleanRemotePath(cwd, inputPath)
  const resolution = await resolveRemotePath(machine, ctrlRoot, normalized, machine.roots, options)
  const { root } = checkPathWithinRoots(resolution, mode)
  if (mode === "read" && resolution.kind === "missing") {
    throw machineFailure("PATH_DENIED", `path not found: ${normalized}`)
  }
  return { inputPath: normalized, resolvedPath: resolution.resolvedPath, kind: resolution.kind, root }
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
