import type { MemoryDb } from "./store-sqlite.ts"

export const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`

export interface MemoryMigration {
  readonly version: number
  readonly name: string
  readonly up: (db: MemoryDb, file?: string) => void
  readonly transactional?: boolean
}

export interface AppliedMigration {
  readonly version: number
  readonly name: string
  readonly appliedAt: string
}

export function validateMigrations(migrations: readonly MemoryMigration[]): void {
  const seen = new Set<number>()
  let previous = 0
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`invalid migration version ${migration.version}: versions must be positive integers`)
    }
    if (seen.has(migration.version)) {
      throw new Error(`duplicate migration version ${migration.version}`)
    }
    if (migration.version <= previous) {
      throw new Error(`migration version ${migration.version} must be greater than ${previous}`)
    }
    if (typeof migration.name !== "string" || migration.name.trim() === "") {
      throw new Error(`migration version ${migration.version} has an empty name`)
    }
    seen.add(migration.version)
    previous = migration.version
  }
}

export function appliedMigrations(db: MemoryDb): AppliedMigration[] {
  const present = db
    .prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get()
  if (present === undefined) return []
  const rows = db
    .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
    .all() as Array<Record<string, unknown>>
  return rows.map((row) => ({
    version: Number(row.version),
    name: String(row.name ?? ""),
    appliedAt: String(row.applied_at ?? ""),
  }))
}

export function runMigrations(
  db: MemoryDb,
  migrations: readonly MemoryMigration[],
  file?: string,
  now: () => Date = () => new Date(),
): number[] {
  validateMigrations(migrations)
  db.exec(SCHEMA_MIGRATIONS_DDL)
  const applied = new Set(appliedMigrations(db).map((migration) => migration.version))
  const record = db.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
  const ran: number[] = []
  for (const migration of migrations) {
    if (applied.has(migration.version)) continue
    const stamp = now().toISOString()
    if (migration.transactional === false) {
      migration.up(db, file)
      record.run(migration.version, migration.name, stamp)
      ran.push(migration.version)
      continue
    }
    runOneMigration(db, migration, record, file, stamp)
    ran.push(migration.version)
  }
  return ran
}

function runOneMigration(
  db: MemoryDb,
  migration: MemoryMigration,
  record: { run: (...values: Array<string | number>) => unknown },
  file: string | undefined,
  stamp: string,
): void {
  const savepoint = `memory_migration_${migration.version}`
  db.exec(`SAVEPOINT ${savepoint}`)
  try {
    migration.up(db, file)
    record.run(migration.version, migration.name, stamp)
    db.exec(`RELEASE SAVEPOINT ${savepoint}`)
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
      db.exec(`RELEASE SAVEPOINT ${savepoint}`)
    } catch {

    }
    throw error
  }
}
