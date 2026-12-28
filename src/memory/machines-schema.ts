import type { MemoryDb } from "./store-sqlite.ts"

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
  for (const table of ["focus", "focus_archive"]) {
    addColumnIfMissing(db, table, "machine_id", "TEXT")
    addColumnIfMissing(db, table, "machine_name", "TEXT")
  }
}
