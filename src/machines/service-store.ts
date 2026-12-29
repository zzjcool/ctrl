import type { DatabaseSync } from "node:sqlite"
import type {
  Machine,
  MachineHealth,
  MachineHostKey,
  MachineKind,
  MachineState,
} from "../shared/machine-types.ts"
import {
  LOCAL_MACHINE_ID,
  LOCAL_SSH_AUTH_REF,
  localMachine,
  maskFingerprint,
} from "../shared/machine-types.ts"
import { parseStoredRoleMachines } from "../shared/role-machines.ts"
import { hasMachineProxyPassword, machineCredentialMask } from "./secrets.ts"
import { maskProxyForList, parseStoredProxy } from "./proxy.ts"
import { parseStoredForwards } from "./port-forward-config.ts"

export class MachineError extends Error {
  readonly status: number
  readonly body?: Record<string, unknown>
  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message)
    this.name = "MachineError"
    this.status = status
    this.body = body
  }
}

export interface MachineAuditInput {
  machineId?: string
  actor: string
  action: string
  ok?: boolean
  detail?: Record<string, unknown>
}

export function recordMachineAudit(db: DatabaseSync, input: MachineAuditInput): void {
  try {
    db.prepare(
      "INSERT INTO machine_audit(ts, machine_id, actor, action, detail_json, ok) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      new Date().toISOString(),
      input.machineId ?? null,
      input.actor,
      input.action,
      input.detail === undefined ? null : JSON.stringify(input.detail),
      input.ok === false ? 0 : 1,
    )
  } catch {}
}

interface MachineRow {
  id: string
  name: string
  kind: string
  host: string
  port: number
  username: string
  credential_ref: string | null
  proxy_json: string | null
  forwards_json: string | null
  tags_json: string
  policy_json: string
  state: string
  health_json: string | null
  host_key_json: string | null
  created_at: string
  updated_at: string
}

export function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.trim() === "") return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowToMachine(row: MachineRow): Machine {
  const tags = parseJson<unknown>(row.tags_json, [])
  const policyRaw = parseJson<Record<string, unknown>>(row.policy_json, {})
  const health = parseJson<MachineHealth | null>(row.health_json, null)
  const hostKey = parseJson<MachineHostKey | null>(row.host_key_json, null)
  const proxy = parseStoredProxy(row.proxy_json)
  const forwards = parseStoredForwards(row.forwards_json)
  const kind: MachineKind = row.kind === "ssh" ? "ssh" : "ssh"
  return {
    id: String(row.id),
    name: String(row.name),
    kind,
    host: String(row.host),
    port: Number(row.port),
    username: String(row.username),
    ...(row.credential_ref === null || row.credential_ref === "" ? {} : { credentialRef: String(row.credential_ref) }),
    ...(proxy === undefined ? {} : { proxy }),
    ...(forwards.length === 0 ? {} : { forwards }),
    tags: Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [],
    policy: {
      disabled: policyRaw.disabled === true,
      allowedRoleIds: Array.isArray(policyRaw.allowedRoleIds)
        ? policyRaw.allowedRoleIds.filter((id): id is string => typeof id === "string")
        : [],
    },
    state: isMachineState(row.state) ? row.state : "unknown",
    ...(health !== null && typeof health === "object" ? { health } : {}),
    ...(hostKey !== null && typeof hostKey === "object" && typeof hostKey.fingerprint === "string"
      ? { hostKey }
      : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function isMachineState(value: unknown): value is MachineState {
  return (
    value === "unknown" ||
    value === "online" ||
    value === "offline" ||
    value === "auth_failed" ||
    value === "host_key_changed" ||
    value === "disabled"
  )
}

function listMachineRows(db: DatabaseSync): MachineRow[] {
  try {
    return db.prepare("SELECT * FROM machines ORDER BY name ASC, id ASC").all() as unknown as MachineRow[]
  } catch {
    return []
  }
}

export function listRemoteMachinesFromDb(db: DatabaseSync): Machine[] {
  return listMachineRows(db).map(rowToMachine)
}

export function getRemoteMachineFromDb(db: DatabaseSync, idOrName: string): Machine | undefined {
  const key = idOrName.trim()
  if (key === "") return undefined
  for (const machine of listRemoteMachinesFromDb(db)) {
    if (machine.id === key || machine.name === key) return machine
  }
  return undefined
}

export function resolveMachineFromDb(db: DatabaseSync, ref: string): Machine | undefined {
  const key = ref.trim()
  if (key === "" || key === LOCAL_MACHINE_ID || key === "本机" || key === "local") return localMachine()
  return getRemoteMachineFromDb(db, key)
}

function machineRowById(db: DatabaseSync, id: string): MachineRow | undefined {
  try {
    return db.prepare("SELECT * FROM machines WHERE id = ?").get(id) as unknown as MachineRow | undefined
  } catch {
    return undefined
  }
}

export function machineRowByName(db: DatabaseSync, name: string): MachineRow | undefined {
  try {
    return db.prepare("SELECT * FROM machines WHERE name = ?").get(name) as unknown as MachineRow | undefined
  } catch {
    return undefined
  }
}

export interface RoleMachineRef {
  id: string
  name: string
}

export function rolesReferencingMachine(db: DatabaseSync, machine: Machine): RoleMachineRef[] {
  let rows: Array<{ id: unknown; name: unknown; machines_json?: unknown }> = []
  try {
    rows = db.prepare("SELECT id, name, machines_json FROM roles ORDER BY name ASC").all() as Array<{
      id: unknown
      name: unknown
      machines_json?: unknown
    }>
  } catch {
    try {
      rows = db.prepare("SELECT id, name FROM roles ORDER BY name ASC").all() as Array<{
        id: unknown
        name: unknown
        machines_json?: unknown
      }>
    } catch {
      return []
    }
  }
  const out: RoleMachineRef[] = []
  for (const row of rows) {
    const machines = parseStoredRoleMachines(row.machines_json)
    if (machines !== undefined && machines.includes(machine.id)) {
      out.push({ id: String(row.id), name: String(row.name) })
    }
  }
  return out
}

export function activeFocusesOnMachine(db: DatabaseSync, machineId: string): Array<{ id: string; title: string }> {
  try {
    const rows = db
      .prepare("SELECT id, title FROM focus WHERE machine_id = ? AND (actor_state IS NULL OR actor_state NOT IN ('done', 'dropped')) ORDER BY updated_at DESC")
      .all(machineId) as Array<{ id: unknown; title: unknown }>
    return rows.map((row) => ({ id: String(row.id), title: String(row.title ?? "") }))
  } catch {
    return []
  }
}

export function machineView(machine: Machine, ctrlRoot: string, options: { detail?: boolean; roles?: RoleMachineRef[] } = {}): Record<string, unknown> {
  if (machine.kind === "local") {
    return {
      ...machine,
      authType: "local",
      hasCredential: false,
      credentialHint: "••••",
      associatedRoles: options.roles ?? [],
      roleCount: (options.roles ?? []).length,
    }
  }
  const credential = machineCredentialMask(ctrlRoot, machine.credentialRef)
  const proxyView = machine.proxy === undefined
    ? undefined
    : machine.proxy.type === "socks5"
      ? { ...machine.proxy, hasPassword: hasMachineProxyPassword(ctrlRoot, machine.id) }
      : options.detail === true
        ? machine.proxy
        : maskProxyForList(machine.proxy)
  const isLocalSsh = machine.credentialRef === LOCAL_SSH_AUTH_REF
  const isAgent = !isLocalSsh && (machine.credentialRef === undefined || machine.credentialRef === "")
  const authType = isLocalSsh ? "local" : isAgent ? "agent" : "key"
  const roles = options.roles ?? []
  const maskedHostKey =
    machine.hostKey === undefined
      ? undefined
      : {
          algo: machine.hostKey.algo,
          fingerprint: maskFingerprint(machine.hostKey.fingerprint),
          fingerprintMasked: maskFingerprint(machine.hostKey.fingerprint),
          trustedAt: machine.hostKey.trustedAt,
        }
  return {
    id: machine.id,
    name: machine.name,
    kind: machine.kind,
    host: machine.host,
    port: machine.port,
    username: machine.username,
    authType,
    hasCredential: credential.hasCredential,
    credentialHint: credential.hasCredential ? credential.credentialHint : authType === "agent" ? "ssh-agent" : authType === "local" ? "local-ssh" : "••••",
    ...(proxyView === undefined ? {} : { proxy: proxyView }),
    tags: machine.tags,
    policy: machine.policy,
    state: machine.policy.disabled ? "disabled" : machine.state,
    ...(machine.health === undefined ? {} : { health: machine.health }),
    ...(maskedHostKey === undefined ? {} : { hostKey: maskedHostKey }),
    roleCount: roles.length,
    ...(options.detail === true ? { associatedRoles: roles } : {}),
    createdAt: machine.createdAt,
    updatedAt: machine.updatedAt,
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function rejectUnknown(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const extra = Object.keys(record).filter((key) => !allowed.includes(key) && record[key] !== undefined)
  if (extra.length > 0) throw new MachineError(400, `${label}: unexpected field(s): ${extra.join(", ")}`)
}
