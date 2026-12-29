import type { MemoryDb } from "./store-sqlite.ts"
import { LOCAL_MACHINE_ID } from "../shared/machine-types.ts"
import { normalizeMachineId, normalizeRoleMachinesList, parseStoredRoleMachines } from "../shared/role-machines.ts"

const MACHINES_DDL = `
CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('ssh')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL,
  credential_ref TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  roots_json TEXT NOT NULL DEFAULT '[]',
  default_root TEXT NOT NULL DEFAULT '',
  policy_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'unknown',
  health_json TEXT,
  host_key_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
`

const MACHINE_AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS machine_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  machine_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT,
  ok INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS machine_audit_machine_ts ON machine_audit(machine_id, ts DESC);
`

function addColumnIfMissing(db: MemoryDb, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  if (columns.some((row) => String(row.name ?? "") === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export function migrateRoleMachines(db: MemoryDb): void {
  addColumnIfMissing(db, "roles", "machines_json", "TEXT")
}

export function migrateMachines(db: MemoryDb): void {
  db.exec(MACHINES_DDL)
  db.exec(MACHINE_AUDIT_DDL)
  addColumnIfMissing(db, "roles", "machine_policy_json", "TEXT NOT NULL DEFAULT '{}'")
  addColumnIfMissing(db, "machines", "proxy_json", "TEXT NOT NULL DEFAULT '{}'")
  addColumnIfMissing(db, "machines", "forwards_json", "TEXT NOT NULL DEFAULT '[]'")
  for (const table of ["focus", "focus_archive"]) {
    addColumnIfMissing(db, table, "machine_id", "TEXT")
    addColumnIfMissing(db, table, "machine_name", "TEXT")
  }
}

interface LegacyRemoteMachine {
  id: string
  tags: string[]
}

function legacyRemoteMachines(db: MemoryDb): LegacyRemoteMachine[] {
  let rows: Array<{ id?: unknown; tags_json?: unknown }> = []
  try {
    rows = db.prepare("SELECT id, tags_json FROM machines ORDER BY name ASC, id ASC").all() as Array<{
      id?: unknown
      tags_json?: unknown
    }>
  } catch {
    return []
  }
  const out: LegacyRemoteMachine[] = []
  for (const row of rows) {
    const rawId = normalizeMachineId(row.id)
    if (rawId === undefined || rawId === LOCAL_MACHINE_ID) continue
    let tags: string[] = []
    if (typeof row.tags_json === "string" && row.tags_json.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(row.tags_json)
        if (Array.isArray(parsed)) {
          tags = parsed.filter((entry): entry is string => typeof entry === "string")
        }
      } catch {
        tags = []
      }
    }
    out.push({ id: rawId, tags })
  }
  return out
}

function legacyPolicyMachinesSection(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    const section = (parsed as Record<string, unknown>).machines
    if (typeof section !== "object" || section === null || Array.isArray(section)) return undefined
    return section as Record<string, unknown>
  } catch {
    return undefined
  }
}

function legacyMachinesForPolicy(rawPolicy: unknown, remoteMachines: readonly LegacyRemoteMachine[]): string[] {
  const section = legacyPolicyMachinesSection(rawPolicy)
  if (section === undefined) return [LOCAL_MACHINE_ID]
  const mode = typeof section.mode === "string" ? section.mode : "local-only"
  if (mode === "local-only") return [LOCAL_MACHINE_ID]
  const rawIds = Array.isArray(section.ids)
    ? section.ids.filter((entry): entry is string => typeof entry === "string")
    : []
  const rawTags = Array.isArray(section.tags)
    ? section.tags
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
    : []
  const rawDefault = typeof section.default === "string" ? normalizeMachineId(section.default) : undefined
  if (mode === "selected") {
    const remote: string[] = []
    for (const entry of rawIds) {
      const id = normalizeMachineId(entry)
      if (id !== undefined && id !== LOCAL_MACHINE_ID) remote.push(id)
    }
    if (rawDefault !== undefined && rawDefault !== LOCAL_MACHINE_ID) remote.push(rawDefault)
    return normalizeRoleMachinesList(remote)
  }
  if (mode === "tagged") {
    const tagSet = new Set(rawTags)
    const matched = remoteMachines
      .filter((machine) => machine.tags.some((tag) => tagSet.has(tag)))
      .map((machine) => machine.id)
    return normalizeRoleMachinesList(matched)
  }
  if (mode === "any") {
    return normalizeRoleMachinesList(remoteMachines.map((machine) => machine.id))
  }
  return [LOCAL_MACHINE_ID]
}

function legacySnapshotRecord(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function legacySnapshotMachines(
  snapshot: Record<string, unknown>,
  machineId: string | undefined,
  remoteMachines: readonly LegacyRemoteMachine[],
): string[] {
  const rawPolicy = snapshot.machinePolicy
  const machines = legacyMachinesForPolicy(
    rawPolicy === undefined ? undefined : JSON.stringify(rawPolicy),
    remoteMachines,
  )
  const ids = [...machines]
  if (machineId !== undefined && machineId !== LOCAL_MACHINE_ID) ids.push(machineId)
  return normalizeRoleMachinesList(ids)
}

function migrateSnapshotTable(db: MemoryDb, table: string, remoteMachines: readonly LegacyRemoteMachine[]): void {
  let rows: Array<{ id?: unknown; machine_id?: unknown; role_snapshot_json?: unknown }> = []
  try {
    rows = db.prepare(`SELECT id, machine_id, role_snapshot_json FROM ${table} WHERE role_snapshot_json IS NOT NULL`).all() as Array<{
      id?: unknown
      machine_id?: unknown
      role_snapshot_json?: unknown
    }>
  } catch {
    return
  }
  let update: ReturnType<MemoryDb["prepare"]>
  try {
    update = db.prepare(`UPDATE ${table} SET role_snapshot_json = ? WHERE id = ?`)
  } catch {
    return
  }
  for (const row of rows) {
    if (row.id === undefined || row.id === null) continue
    const snapshot = legacySnapshotRecord(row.role_snapshot_json)
    if (snapshot === undefined || Array.isArray(snapshot.machines) || snapshot.machinePolicy === undefined) continue
    const machineId = normalizeMachineId(row.machine_id)
    const machines = legacySnapshotMachines(snapshot, machineId, remoteMachines)
    delete snapshot.machinePolicy
    snapshot.machines = machines
    update.run(JSON.stringify(snapshot), String(row.id))
  }
}

export function migrateRoleMachinesFromLegacyPolicy(db: MemoryDb): void {
  addColumnIfMissing(db, "roles", "machines_json", "TEXT")
  addColumnIfMissing(db, "roles", "machine_policy_json", "TEXT NOT NULL DEFAULT '{}'")
  let rows: Array<{ id?: unknown; machines_json?: unknown; machine_policy_json?: unknown }> = []
  try {
    rows = db.prepare("SELECT id, machines_json, machine_policy_json FROM roles").all() as Array<{
      id?: unknown
      machines_json?: unknown
      machine_policy_json?: unknown
    }>
  } catch {
    rows = []
  }
  const remoteMachines = legacyRemoteMachines(db)
  if (rows.length > 0) {
    const update = db.prepare("UPDATE roles SET machines_json = ?, machine_policy_json = '{}' WHERE id = ?")
    const clearLegacy = db.prepare("UPDATE roles SET machine_policy_json = '{}' WHERE id = ?")
    for (const row of rows) {
      if (row.id === undefined || row.id === null) continue
      if (parseStoredRoleMachines(row.machines_json) !== undefined) {
        clearLegacy.run(String(row.id))
        continue
      }
      const machines = legacyMachinesForPolicy(row.machine_policy_json, remoteMachines)
      update.run(JSON.stringify(machines), String(row.id))
    }
  }
  migrateSnapshotTable(db, "focus", remoteMachines)
  migrateSnapshotTable(db, "focus_archive", remoteMachines)
}
