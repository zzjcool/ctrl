import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { SCHEMA_VERSION, openMemoryDb } from "../../src/memory/db.ts"
import {
  createActorFocus,
  findLatestActorFocusByKey,
  findLiveActorFocusByKey,
  getActorFocus,
  updateActorFocusCwd,
  updateActorFocusSpec,
} from "../../src/memory/focus-actor-ledger.ts"
import { rmTreeSync } from "../support/scratch.ts"

const STAMP = "2026-01-01T00:00:00.000Z"

function openTestDb(): ReturnType<typeof openMemoryDb> {
  return openMemoryDb(":memory:")
}

function columnNames(db: ReturnType<typeof openMemoryDb>, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) =>
    String(row.name ?? ""),
  )
}

function seedFocus(db: ReturnType<typeof openMemoryDb>, id: string, extra: Record<string, unknown> = {}) {
  return createActorFocus(db, {
    id,
    title: id,
    goal: `goal for ${id}`,
    cwd: "/workspace",
    sessionDir: `/tmp/session/${id}`,
    now: STAMP,
    ...extra,
  })
}

test("migration 51 keeps depends_on on focus and focus_archive through the current schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-focus-deps-migration-"))
  const file = join(dir, "memory.db")
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)")
    legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    legacy.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, title TEXT, state TEXT, updated_at TEXT, source TEXT)")
    legacy.exec("CREATE TABLE focus_archive (id TEXT PRIMARY KEY, text TEXT, state TEXT)")
    const applied = legacy.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
    for (let version = 1; version <= 50; version += 1) applied.run(version, `legacy-${version}`, STAMP)
    legacy.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '50')").run()
    legacy.close()
    const db = openMemoryDb(file)
    try {
      assert.equal(SCHEMA_VERSION, 65)
      for (const table of ["focus", "focus_archive"]) {
        assert.ok(columnNames(db, table).includes("depends_on"), `${table} has depends_on`)
      }
    } finally {
      db.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})

test("a fresh database has depends_on on focus at the current schema", () => {
  const db = openTestDb()
  try {
    assert.equal(SCHEMA_VERSION, 65)
    assert.ok(columnNames(db, "focus").includes("depends_on"), "focus has depends_on")
  } finally {
    db.close()
  }
})

test("createActorFocus persists a normalized key and dependsOn list and reads them back", () => {
  const db = openTestDb()
  try {
    const created = seedFocus(db, "foc-deps-create", {
      key: "  Rail Nav!! ",
      dependsOn: ["foc-a", "foc-b"],
    })
    assert.equal(created.key, "rail-nav")
    assert.deepEqual(created.dependsOn, ["foc-a", "foc-b"])
    const loaded = getActorFocus(db, "foc-deps-create")
    assert.equal(loaded?.key, "rail-nav")
    assert.deepEqual(loaded?.dependsOn, ["foc-a", "foc-b"])
    const blankKey = seedFocus(db, "foc-deps-blank-key", { key: "!!!" })
    assert.equal(blankKey.key, undefined)
    const noDeps = seedFocus(db, "foc-deps-no-deps", { dependsOn: [] })
    assert.equal(noDeps.dependsOn, undefined)
  } finally {
    db.close()
  }
})

test("findLiveActorFocusByKey finds open states and ignores settled focuses while findLatest sees them", () => {
  const db = openTestDb()
  try {
    seedFocus(db, "foc-deps-active", {
      key: "Shared Task",
      actorState: "active",
      now: "2026-01-01T00:00:01.000Z",
    })
    seedFocus(db, "foc-deps-queued", {
      key: "Queued Task",
      actorState: "queued",
      now: "2026-01-01T00:00:02.000Z",
    })
    seedFocus(db, "foc-deps-waiting", {
      key: "Waiting Task",
      actorState: "waiting_human",
      now: "2026-01-01T00:00:03.000Z",
    })
    assert.equal(findLiveActorFocusByKey(db, "shared-task")?.id, "foc-deps-active")
    assert.equal(findLiveActorFocusByKey(db, "queued-task")?.id, "foc-deps-queued")
    assert.equal(findLiveActorFocusByKey(db, "waiting-task")?.id, "foc-deps-waiting")
    assert.equal(findLiveActorFocusByKey(db, "!!!"), undefined)

    seedFocus(db, "foc-deps-done", {
      key: "Settled Task",
      actorState: "done",
      now: "2026-01-01T00:00:04.000Z",
    })
    seedFocus(db, "foc-deps-dropped", {
      key: "Dropped Task",
      actorState: "dropped",
      now: "2026-01-01T00:00:05.000Z",
    })
    assert.equal(findLiveActorFocusByKey(db, "settled-task"), undefined)
    assert.equal(findLiveActorFocusByKey(db, "dropped-task"), undefined)
    assert.equal(findLatestActorFocusByKey(db, "settled-task")?.id, "foc-deps-done")
    assert.equal(findLatestActorFocusByKey(db, "dropped-task")?.id, "foc-deps-dropped")
    assert.equal(findLatestActorFocusByKey(db, "shared-task")?.id, "foc-deps-active")
  } finally {
    db.close()
  }
})

test("updateActorFocusSpec updates and clears dependsOn without losing other fields", () => {
  const db = openTestDb()
  try {
    seedFocus(db, "foc-deps-update", {
      key: "Spec Task",
      dependsOn: ["foc-a", "foc-b"],
      stages: ["design", "build"],
      stageCurrent: "build",
      checks: [{ kind: "command", label: "test", run: "npm test" }],
      tokenBudget: 1234,
      maxSteps: 9,
    })
    const renamed = updateActorFocusSpec(db, "foc-deps-update", {
      title: "renamed",
      now: "2026-01-02T00:00:00.000Z",
    })
    assert.equal(renamed?.title, "renamed")
    assert.deepEqual(renamed?.dependsOn, ["foc-a", "foc-b"])
    assert.equal(renamed?.key, "spec-task")
    assert.equal(renamed?.tokenBudget, 1234)
    assert.equal(renamed?.maxSteps, 9)
    assert.deepEqual(renamed?.stages, ["design", "build"])
    assert.equal(renamed?.stageCurrent, "build")
    assert.equal(renamed?.cwd, "/workspace")

    const replaced = updateActorFocusSpec(db, "foc-deps-update", {
      dependsOn: ["foc-c"],
      now: "2026-01-03T00:00:00.000Z",
    })
    assert.deepEqual(replaced?.dependsOn, ["foc-c"])
    assert.equal(replaced?.title, "renamed")
    assert.equal(replaced?.tokenBudget, 1234)

    const clearedArray = updateActorFocusSpec(db, "foc-deps-update", {
      dependsOn: [],
      now: "2026-01-04T00:00:00.000Z",
    })
    assert.equal(clearedArray?.dependsOn, undefined)
    assert.equal(clearedArray?.title, "renamed")
    assert.deepEqual(clearedArray?.stages, ["design", "build"])

    updateActorFocusSpec(db, "foc-deps-update", { dependsOn: ["foc-d"] })
    const clearedNull = updateActorFocusSpec(db, "foc-deps-update", {
      dependsOn: null,
      now: "2026-01-05T00:00:00.000Z",
    })
    assert.equal(clearedNull?.dependsOn, undefined)
    assert.equal(clearedNull?.key, "spec-task")
    assert.equal(clearedNull?.tokenBudget, 1234)
  } finally {
    db.close()
  }
})

test("updateActorFocusCwd updates cwd and timestamp while keeping other fields", () => {
  const db = openTestDb()
  try {
    seedFocus(db, "foc-deps-cwd", { key: "Cwd Task", dependsOn: ["foc-a"], cwd: "/old" })
    const updated = updateActorFocusCwd(db, "foc-deps-cwd", "/new", "2026-02-01T00:00:00.000Z")
    assert.equal(updated?.cwd, "/new")
    assert.equal(updated?.updatedAt, "2026-02-01T00:00:00.000Z")
    assert.equal(updated?.key, "cwd-task")
    assert.deepEqual(updated?.dependsOn, ["foc-a"])
    assert.equal(getActorFocus(db, "foc-deps-cwd")?.cwd, "/new")
    assert.equal(updateActorFocusCwd(db, "foc-missing", "/new"), undefined)
  } finally {
    db.close()
  }
})
