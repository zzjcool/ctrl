import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { MEMORY_MIGRATIONS, SCHEMA_VERSION, migrate, openMemoryDb } from "../../src/memory/db.ts"
import { ensureFocusArchiveTable } from "../../src/memory/focus-archive.ts"
import { addMemory } from "../../src/memory/memories.ts"
import {
  appliedMigrations,
  runMigrations,
  validateMigrations,
  type MemoryMigration,
} from "../../src/memory/migrations.ts"
import { rmTreeSync } from "../support/scratch.ts"

function tempDbFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-db-migrations-"))
  return path.join(dir, "memory.db")
}

function cleanup(file: string): void {
  rmTreeSync(path.dirname(file))
}

function migration(version: number, name: string, up: MemoryMigration["up"], transactional?: boolean): MemoryMigration {
  return transactional === undefined ? { version, name, up } : { version, name, up, transactional }
}

test("a fresh database records every migration in schema_migrations in ascending order", () => {
  const db = openMemoryDb(":memory:")
  try {
    const rows = appliedMigrations(db)
    assert.deepEqual(
      rows.map((row) => row.version),
      MEMORY_MIGRATIONS.map((item) => item.version),
      "every registered migration is recorded",
    )
    assert.deepEqual(
      rows.map((row) => row.name),
      MEMORY_MIGRATIONS.map((item) => item.name),
    )
    for (const row of rows) {
      assert.equal(Number.isInteger(row.version), true)
      assert.equal(typeof row.appliedAt, "string")
      assert.equal(Number.isFinite(Date.parse(row.appliedAt)), true)
    }
    assert.equal(SCHEMA_VERSION, MEMORY_MIGRATIONS.length)
    assert.equal(rows.at(-1)?.version, SCHEMA_VERSION)
  } finally {
    db.close()
  }
})

test("reopening the same database is idempotent and applies nothing twice", () => {
  const file = tempDbFile()
  try {
    const first = openMemoryDb(file)
    const recorded = appliedMigrations(first)
    first.close()
    const second = openMemoryDb(file)
    try {
      assert.deepEqual(appliedMigrations(second), recorded, "the applied ledger is unchanged")
      const db = new DatabaseSync(file)
      try {
        assert.deepEqual(runMigrations(db, MEMORY_MIGRATIONS), [], "a second run applies no migration")
      } finally {
        db.close()
      }
    } finally {
      second.close()
    }
  } finally {
    cleanup(file)
  }
})

test("a legacy database without schema_migrations is upgraded with all data preserved", () => {
  const file = tempDbFile()
  try {
    const seed = openMemoryDb(file)
    seed.prepare("INSERT INTO events(seq, ts, type, data) VALUES (1, ?, 'user', '{\"text\":\"hi\"}')").run(
      "2026-01-01T00:00:00.000Z",
    )
    seed
      .prepare("INSERT INTO focus(id, text, title, state) VALUES ('foc-1', 'legacy focus', 'legacy focus', 'open')")
      .run()
    addMemory(seed, { text: "a legacy memory", tags: ["legacy"], now: new Date("2026-01-01T00:00:00.000Z") })
    seed
      .prepare(
        "INSERT INTO proposals(id, branch, base, task, status, created_at) VALUES ('prop-1', 'b', 'main', 'task', 'open', ?)",
      )
      .run("2026-01-01T00:00:00.000Z")
    seed.prepare("INSERT INTO usage(id, ts, kind) VALUES ('use-1', ?, 'turn')").run("2026-01-01T00:00:00.000Z")
    seed.exec("DROP TABLE schema_migrations")
    seed.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '11')").run()
    seed.close()

    const upgraded = openMemoryDb(file)
    try {
      assert.equal(appliedMigrations(upgraded).length, MEMORY_MIGRATIONS.length, "the ledger is rebuilt")
      assert.equal(Number(upgraded.prepare("SELECT count(*) AS n FROM events").get()?.n), 1)
      assert.equal(String(upgraded.prepare("SELECT text FROM focus WHERE id = 'foc-1'").get()?.text), "legacy focus")
      assert.equal(Number(upgraded.prepare("SELECT count(*) AS n FROM memories").get()?.n), 1)
      assert.equal(String(upgraded.prepare("SELECT text FROM memories").get()?.text), "a legacy memory")
      assert.equal(Number(upgraded.prepare("SELECT count(*) AS n FROM proposals WHERE id = 'prop-1'").get()?.n), 1)
      assert.equal(Number(upgraded.prepare("SELECT count(*) AS n FROM usage WHERE id = 'use-1'").get()?.n), 1)
      assert.equal(Number(upgraded.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value), SCHEMA_VERSION)
    } finally {
      upgraded.close()
    }
  } finally {
    cleanup(file)
  }
})

test("appliedMigrations returns an empty list when the table does not exist", () => {
  const db = new DatabaseSync(":memory:")
  try {
    assert.deepEqual(appliedMigrations(db), [])
  } finally {
    db.close()
  }
})

test("validateMigrations rejects bad version numbers, duplicate versions and empty names", () => {
  const noop = () => {}
  assert.throws(() => validateMigrations([migration(1, "a", noop), migration(1, "b", noop)]), /duplicate/u)
  assert.throws(() => validateMigrations([migration(2, "a", noop), migration(1, "b", noop)]), /greater/u)
  assert.throws(() => validateMigrations([migration(0, "a", noop)]), /positive/u)
  assert.throws(() => validateMigrations([migration(-3, "a", noop)]), /positive/u)
  assert.throws(() => validateMigrations([migration(1.5, "a", noop)]), /positive/u)
  assert.throws(() => validateMigrations([migration(1, "  ", noop)]), /empty name/u)
  assert.doesNotThrow(() => validateMigrations([migration(1, "a", noop), migration(2, "b", noop)]))
})

test("a failing migration rolls back its schema changes and leaves no version row behind", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const safe = migration(1, "safe", (handle) => {
      handle.exec("CREATE TABLE safe_table (id TEXT PRIMARY KEY)")
    })
    const broken = migration(2, "broken", (handle) => {
      handle.exec("CREATE TABLE fragile_table (id TEXT PRIMARY KEY)")
      handle.exec("INSERT INTO fragile_table(id) VALUES ('half')")
      throw new Error("boom in migration")
    })
    assert.throws(() => runMigrations(db, [safe, broken]), /boom in migration/u)
    assert.deepEqual(
      appliedMigrations(db).map((row) => row.version),
      [1],
      "only the completed migration is recorded",
    )
    const fragile = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'fragile_table'").get()
    assert.equal(fragile, undefined, "the failed migration's table was rolled back")

    const fixed = migration(2, "fixed", (handle) => {
      handle.exec("CREATE TABLE fragile_table (id TEXT PRIMARY KEY)")
      handle.exec("INSERT INTO fragile_table(id) VALUES ('whole')")
    })
    const third = migration(3, "third", (handle) => {
      handle.exec("CREATE TABLE third_table (id TEXT PRIMARY KEY)")
    })
    assert.deepEqual(runMigrations(db, [safe, fixed, third]), [2, 3], "a repaired rerun resumes from version 2")
    assert.deepEqual(
      appliedMigrations(db).map((row) => row.version),
      [1, 2, 3],
    )
    assert.equal(String(db.prepare("SELECT id FROM fragile_table").get()?.id), "whole")
  } finally {
    db.close()
  }
})

test("runMigrations stamps rows with the supplied clock and supports non-transactional migrations", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const when = new Date("2026-03-04T05:06:07.000Z")
    const plain = migration(1, "plain", (handle) => {
      handle.exec("CREATE TABLE plain_table (id TEXT)")
    })
    const outside = migration(
      2,
      "outside",
      (handle) => {
        handle.exec("CREATE TABLE outside_table (id TEXT)")
      },
      false,
    )
    assert.deepEqual(runMigrations(db, [plain, outside], undefined, () => when), [1, 2])
    const rows = appliedMigrations(db)
    assert.deepEqual(
      rows.map((row) => row.appliedAt),
      [when.toISOString(), when.toISOString()],
    )
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'outside_table'").get()?.n), 1)
  } finally {
    db.close()
  }
})

test("migrating twice over a live file keeps existing rows and does not duplicate ledger entries", () => {
  const file = tempDbFile()
  try {
    const db = new DatabaseSync(file)
    try {
      db.exec("PRAGMA journal_mode = WAL")
      db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`)
      const first = runMigrations(db, MEMORY_MIGRATIONS, file)
      assert.deepEqual(first, MEMORY_MIGRATIONS.map((item) => item.version))
      const second = runMigrations(db, MEMORY_MIGRATIONS, file)
      assert.deepEqual(second, [])
      assert.equal(appliedMigrations(db).length, MEMORY_MIGRATIONS.length)
    } finally {
      db.close()
    }
    const reopened = openMemoryDb(file)
    try {
      assert.equal(schemaVersionOf(reopened), SCHEMA_VERSION)
    } finally {
      reopened.close()
    }
  } finally {
    cleanup(file)
  }
})

test("migrate repairs a missing column on an already recorded database", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("ALTER TABLE compaction_runs DROP COLUMN hallucinated")
    assert.equal(
      (db.prepare("PRAGMA table_info(compaction_runs)").all() as Array<Record<string, unknown>>).some(
        (row) => String(row.name) === "hallucinated",
      ),
      false,
    )
    migrate(db)
    assert.equal(
      (db.prepare("PRAGMA table_info(compaction_runs)").all() as Array<Record<string, unknown>>).some(
        (row) => String(row.name) === "hallucinated",
      ),
      true,
    )
  } finally {
    db.close()
  }
})

test("migrations past schema 38 add deliverable and acked_by to focus and focus_archive and keep old rows", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)")
    db.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT)")
    db.exec("CREATE TABLE focus_archive (archived_at TEXT NOT NULL, id TEXT PRIMARY KEY, text TEXT, state TEXT)")
    db.prepare("INSERT INTO focus(id, text, state) VALUES ('foc-old', 'old goal', 'done')").run()
    db.prepare("INSERT INTO focus_archive(archived_at, id, text, state) VALUES ('2026-01-01T00:00:00.000Z', 'foc-arch', 'old', 'done')").run()
    const stamp = "2026-01-01T00:00:00.000Z"
    const applied = db.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
    for (const item of MEMORY_MIGRATIONS) {
      if (item.version > 38) continue
      applied.run(item.version, item.name, stamp)
    }
    assert.deepEqual(runMigrations(db, MEMORY_MIGRATIONS), [39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68])
    for (const table of ["focus", "focus_archive"]) {
      const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) =>
        String(row.name ?? ""),
      )
      assert.ok(columns.includes("deliverable"), `${table} gains the deliverable column`)
      assert.ok(columns.includes("acked_by"), `${table} gains the acked_by column`)
      assert.ok(columns.includes("stages"), `${table} gains the stages column`)
      assert.ok(columns.includes("stage_current"), `${table} gains the stage_current column`)
      assert.ok(columns.includes("queued_at"), `${table} gains the queued_at column`)
      assert.ok(columns.includes("role_id"), `${table} gains the role_id column`)
      assert.ok(columns.includes("role_name"), `${table} gains the role_name column`)
      assert.ok(columns.includes("role_snapshot_json"), `${table} gains the role_snapshot_json column`)
      assert.ok(columns.includes("depends_on"), `${table} gains the depends_on column`)
      assert.ok(columns.includes("trigger_id"), `${table} gains the trigger_id column`)
      assert.ok(columns.includes("trigger_name"), `${table} gains the trigger_name column`)
    }
    const rolesPresent = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'roles'").get()
    assert.equal(rolesPresent?.name, "roles")
    const roleColumns = (db.prepare("PRAGMA table_info(roles)").all() as Array<Record<string, unknown>>).map((row) => String(row.name ?? ""))
    assert.ok(roleColumns.includes("machines_json"))
    const capabilitiesPresent = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'capabilities'")
      .get()
    assert.equal(capabilitiesPresent?.name, "capabilities")
    const row = db.prepare("SELECT text, deliverable FROM focus WHERE id = 'foc-old'").get()
    assert.equal(String(row?.text), "old goal")
    assert.equal(row?.deliverable, null)
    const archived = db.prepare("SELECT text, deliverable FROM focus_archive WHERE id = 'foc-arch'").get()
    assert.equal(String(archived?.text), "old")
    assert.equal(archived?.deliverable, null)
  } finally {
    db.close()
  }
})

test("migrate repairs a missing deliverable column on an already recorded database", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("ALTER TABLE focus DROP COLUMN deliverable")
    const present = (): boolean =>
      (db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>).some(
        (row) => String(row.name) === "deliverable",
      )
    assert.equal(present(), false)
    migrate(db)
    assert.equal(present(), true)
  } finally {
    db.close()
  }
})

function schemaVersionOf(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
  return Number.parseInt(String(row?.value ?? ""), 10)
}

test("migration 66 clears stored roots and default_root while preserving machine rows", () => {
  const file = tempDbFile()
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)")
    legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    legacy.exec(
      "CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 22, " +
        "username TEXT NOT NULL, credential_ref TEXT, tags_json TEXT NOT NULL DEFAULT '[]', roots_json TEXT NOT NULL DEFAULT '[]', " +
        "default_root TEXT NOT NULL DEFAULT '', policy_json TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'unknown', " +
        "health_json TEXT, host_key_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    const stamp = "2026-01-01T00:00:00.000Z"
    const applied = legacy.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
    for (const item of MEMORY_MIGRATIONS) {
      if (item.version < 66) applied.run(item.version, item.name, stamp)
    }
    legacy.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '65')").run()
    legacy.prepare(
      "INSERT INTO machines(id, name, kind, host, port, username, tags_json, roots_json, default_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("mach-old", "old-box", "ssh", "127.0.0.1", 22, "root", '["dev"]', '[{"path":"/srv/app","access":"rw"}]', "/srv/app", stamp, stamp)
    legacy.close()
    const db = openMemoryDb(file)
    try {
      assert.equal(SCHEMA_VERSION, 68)
      assert.equal(Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value), 68)
      const row = db.prepare("SELECT name, tags_json, roots_json, default_root FROM machines WHERE id = 'mach-old'").get() as Record<string, unknown>
      assert.equal(row.name, "old-box")
      assert.equal(row.tags_json, '["dev"]')
      assert.equal(row.roots_json, "[]")
      assert.equal(row.default_root, "")
    } finally {
      db.close()
    }
  } finally {
    cleanup(file)
  }
})

function seedMigration67LegacyRoles(seed: ReturnType<typeof openMemoryDb>): void {
  const stamp = "2026-01-01T00:00:00.000Z"
  const insertMachine = seed.prepare(
    "INSERT INTO machines(id, name, kind, host, port, username, tags_json, created_at, updated_at) VALUES (?, ?, 'ssh', ?, ?, ?, ?, ?, ?)",
  )
  insertMachine.run("mach-dev", "dev-box", "127.0.0.1", 22, "root", '["dev"]', stamp, stamp)
  insertMachine.run("mach-prod", "prod-box", "127.0.0.1", 22, "root", '["prod"]', stamp, stamp)
  const policy = (machines: Record<string, unknown>) => JSON.stringify({ version: 1, machines })
  const insertRole = seed.prepare(
    "INSERT INTO roles (id, name, workdir, skills_json, mcp_servers_json, extensions_json, machines_json, machine_policy_json, created_at, updated_at) VALUES (?, ?, '', '[]', '[]', '[]', ?, ?, ?, ?)",
  )
  insertRole.run("role-local-only", "legacy-local-only", null, policy({ mode: "local-only", ids: [], tags: [], default: "local" }), stamp, stamp)
  insertRole.run("role-selected", "legacy-selected", null, policy({ mode: "selected", ids: ["mach-dev"], tags: [], default: "mach-prod" }), stamp, stamp)
  insertRole.run("role-tagged", "legacy-tagged", null, policy({ mode: "tagged", ids: [], tags: ["dev"], default: "local" }), stamp, stamp)
  insertRole.run("role-any", "legacy-any", null, policy({ mode: "any", ids: [], tags: [], default: "local" }), stamp, stamp)
  insertRole.run("role-empty", "legacy-empty", "", policy({ mode: "tagged", ids: [], tags: ["prod"], default: "local" }), stamp, stamp)
  insertRole.run("role-explicit", "legacy-explicit", JSON.stringify(["local", "mach-prod"]), policy({ mode: "selected", ids: ["mach-dev"], tags: [], default: "local" }), stamp, stamp)
  ensureFocusArchiveTable(seed)
  const legacySnapshot = (id: string, name: string, machinePolicy: Record<string, unknown>) =>
    JSON.stringify({
      id,
      name,
      description: "",
      systemPrompt: "",
      workdir: "",
      skills: [],
      mcpServers: [],
      extensions: [],
      machinePolicy,
      createdAt: stamp,
      updatedAt: stamp,
    })
  seed
    .prepare("INSERT INTO focus (id, text, title, state, role_snapshot_json, machine_id, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?)")
    .run(
      "foc-legacy-tagged",
      "legacy tagged",
      "legacy tagged",
      legacySnapshot("role-tagged", "legacy-tagged", { version: 1, machines: { mode: "tagged", ids: [], tags: ["dev"], default: "local" } }),
      "mach-prod",
      stamp,
    )
  seed
    .prepare("INSERT INTO focus_archive (archived_at, id, text, title, state, role_snapshot_json, machine_id, updated_at) VALUES (?, ?, ?, ?, 'done', ?, ?, ?)")
    .run(
      stamp,
      "foc-legacy-any",
      "legacy any",
      "legacy any",
      legacySnapshot("role-any", "legacy-any", { version: 1, machines: { mode: "any", ids: [], tags: [], default: "local" } }),
      "mach-dev",
      stamp,
    )
}

test("migration 67 converts legacy role machine policies and snapshots into explicit machines", () => {
  const file = tempDbFile()
  try {
    const seed = openMemoryDb(file)
    seedMigration67LegacyRoles(seed)
    seed.exec("DELETE FROM schema_migrations WHERE version = 67")
    seed.prepare("UPDATE meta SET value = '66' WHERE key = 'schema_version'").run()
    seed.close()
    const db = openMemoryDb(file)
    try {
      assert.equal(SCHEMA_VERSION, 68)
      assert.equal(Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value), 68)
      const roleColumns = (db.prepare("PRAGMA table_info(roles)").all() as Array<Record<string, unknown>>).map((row) => String(row.name ?? ""))
      assert.ok(roleColumns.includes("machines_json"))
      assert.ok(roleColumns.includes("machine_policy_json"))
      const expectedRoles: Array<[string, string[]]> = [
        ["role-local-only", ["local"]],
        ["role-selected", ["local", "mach-dev", "mach-prod"]],
        ["role-tagged", ["local", "mach-dev"]],
        ["role-any", ["local", "mach-dev", "mach-prod"]],
        ["role-empty", ["local", "mach-prod"]],
        ["role-explicit", ["local", "mach-prod"]],
      ]
      for (const [id, expected] of expectedRoles) {
        const row = db.prepare("SELECT machines_json, machine_policy_json FROM roles WHERE id = ?").get(id) as { machines_json?: string | null; machine_policy_json?: string | null }
        assert.deepEqual(JSON.parse(String(row.machines_json)), expected, id)
        assert.equal(row.machine_policy_json, "{}", id)
      }
      const snapshotOf = (table: string, id: string) => {
        const row = db.prepare(`SELECT role_snapshot_json FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown>
        return JSON.parse(String(row.role_snapshot_json)) as Record<string, unknown>
      }
      const focusSnapshot = snapshotOf("focus", "foc-legacy-tagged")
      assert.deepEqual(focusSnapshot.machines, ["local", "mach-dev", "mach-prod"])
      assert.equal("machinePolicy" in focusSnapshot, false)
      const archiveSnapshot = snapshotOf("focus_archive", "foc-legacy-any")
      assert.deepEqual(archiveSnapshot.machines, ["local", "mach-dev", "mach-prod"])
      assert.equal("machinePolicy" in archiveSnapshot, false)
    } finally {
      db.close()
    }
  } finally {
    cleanup(file)
  }
})
