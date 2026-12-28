import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { MEMORY_MIGRATIONS, SCHEMA_VERSION, migrate, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import {
  READING_POSITION_RETENTION_MS,
  emptyReadingPosition,
  migrateReadingPositionSeenAnchor,
  pruneReadingPositions,
  readReadingPosition,
  sameReadingPosition,
  writeReadingPosition,
} from "../../src/memory/store-read-position.ts"
import type { WriteReadingPositionInput } from "../../src/memory/store-read-position.ts"
import { rmTreeSync } from "../support/scratch.ts"

test("migration 58 creates the reading position table on fresh and legacy databases", () => {
  const migration = MEMORY_MIGRATIONS.find((entry) => entry.version === 58)
  assert.ok(migration !== undefined)
  assert.equal(migration.name, "reading-position")
  assert.equal(SCHEMA_VERSION, 66)
  const memory = openMemoryDb(":memory:")
  try {
    assert.equal(schemaVersion(memory), SCHEMA_VERSION)
    const table = memory
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_read_position'")
      .get()
    assert.equal(table?.name, "session_read_position")
    const index = memory
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'session_read_position_updated'")
      .get()
    assert.equal(index?.name, "session_read_position_updated")
  } finally {
    memory.close()
  }
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-reading-position-"))
  const file = path.join(dir, "memory.db")
  try {
    const legacy = openMemoryDb(file)
    legacy
      .prepare("INSERT INTO events(seq, ts, type, data) VALUES (1, ?, 'user_message', '{\"text\":\"kept\"}')")
      .run("2026-01-01T00:00:00.000Z")
    legacy.exec("DROP TABLE session_read_position")
    legacy.exec("DELETE FROM schema_migrations WHERE version = 58")
    legacy.prepare("UPDATE meta SET value = '57' WHERE key = 'schema_version'").run()
    legacy.close()
    const upgraded = openMemoryDb(file)
    try {
      assert.equal(schemaVersion(upgraded), SCHEMA_VERSION)
      assert.equal(Number(upgraded.prepare("SELECT count(*) AS n FROM events").get()?.n), 1)
      const table = upgraded
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_read_position'")
        .get()
      assert.equal(table?.name, "session_read_position")
    } finally {
      upgraded.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})

test("migrate recreates a dropped reading position table on a recorded database", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("DROP TABLE session_read_position")
    migrate(db)
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_read_position'")
      .get()
    assert.equal(table?.name, "session_read_position")
  } finally {
    db.close()
  }
})

test("reading position starts empty and each changed write increments the revision", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(readReadingPosition(db, "main"), null)
    assert.deepEqual(emptyReadingPosition("main"), {
      sessionId: "main",
      revision: 0,
      anchor: null,
      atBottom: true,
      scrollRatio: null,
      updatedAt: null,
      origin: { deviceId: "", tabId: "" },
      seenThroughSeq: null,
      ownerId: "",
      ownerEpoch: 0,
      ownerSince: null,
      ownerHeartbeatAt: null,
      ownerLeaseExpiresAt: null,
      ownerActive: false,
    })
    const firstAt = new Date("2026-02-03T04:05:06.000Z")
    const first = writeReadingPosition(db, {
      sessionId: "main",
      expectedRevision: 0,
      anchor: { seq: 12, offsetRatio: 0.25 },
      atBottom: false,
      scrollRatio: 0.4,
      origin: { deviceId: "dev-a", tabId: "tab-a" },
      now: firstAt,
    })
    assert.equal(first.kind, "saved")
    assert.deepEqual(first.position, {
      sessionId: "main",
      revision: 1,
      anchor: { seq: 12, offsetRatio: 0.25 },
      atBottom: false,
      scrollRatio: 0.4,
      updatedAt: firstAt.toISOString(),
      origin: { deviceId: "dev-a", tabId: "tab-a" },
      seenThroughSeq: 12,
      ownerId: "dev-a:tab-a",
      ownerEpoch: 1,
      ownerSince: firstAt.toISOString(),
      ownerHeartbeatAt: firstAt.toISOString(),
      ownerLeaseExpiresAt: new Date(firstAt.getTime() + 12_000).toISOString(),
      ownerActive: true,
    })
    assert.deepEqual(readReadingPosition(db, "main", firstAt), first.position)
    const second = writeReadingPosition(db, {
      sessionId: "main",
      expectedRevision: 1,
      anchor: { seq: 15, offsetRatio: 0.75 },
      atBottom: false,
      scrollRatio: 0.6,
      origin: { deviceId: "dev-b", tabId: "tab-b" },
      now: new Date("2026-02-03T04:05:07.000Z"),
    })
    assert.equal(second.kind, "saved")
    assert.equal(second.position.revision, 2)
    assert.equal(second.position.updatedAt, "2026-02-03T04:05:07.000Z")
    assert.deepEqual(second.position.anchor, { seq: 15, offsetRatio: 0.75 })
    assert.deepEqual(second.position.origin, { deviceId: "dev-b", tabId: "tab-b" })
    assert.deepEqual(readReadingPosition(db, "main", new Date("2026-02-03T04:05:07.000Z")), second.position)
  } finally {
    db.close()
  }
})

test("an identical write is unchanged and does not bump revision, time or origin", () => {
  const db = openMemoryDb(":memory:")
  try {
    const base: WriteReadingPositionInput = {
      sessionId: "main",
      anchor: { seq: 3, offsetRatio: 0.5 },
      atBottom: false,
      scrollRatio: 0.2,
      origin: { deviceId: "dev-a", tabId: "tab-a" },
      now: new Date("2026-03-01T00:00:00.000Z"),
    }
    const saved = writeReadingPosition(db, base)
    const unchanged = writeReadingPosition(db, {
      ...base,
      origin: { deviceId: "dev-b", tabId: "tab-b" },
      now: new Date("2026-03-02T00:00:00.000Z"),
    })
    assert.equal(unchanged.kind, "unchanged")
    assert.deepEqual(unchanged.position, { ...saved.position, ownerActive: false })
    assert.equal(readReadingPosition(db, "main")?.revision, 1)
    assert.equal(readReadingPosition(db, "main")?.updatedAt, "2026-03-01T00:00:00.000Z")
    assert.deepEqual(readReadingPosition(db, "main")?.origin, { deviceId: "dev-a", tabId: "tab-a" })
    const stale = writeReadingPosition(db, {
      ...base,
      anchor: { seq: 4, offsetRatio: 0.5 },
      expectedRevision: 0,
    })
    assert.equal(stale.kind, "conflict")
    assert.deepEqual(stale.position, saved.position)
    const firstMissing = writeReadingPosition(db, { ...base, sessionId: "other", expectedRevision: 0 })
    assert.equal(firstMissing.kind, "saved")
    assert.equal(firstMissing.position.revision, 1)
    const staleMissing = writeReadingPosition(db, {
      ...base,
      sessionId: "other",
      anchor: { seq: 9, offsetRatio: 0 },
      expectedRevision: 0,
    })
    assert.equal(staleMissing.kind, "conflict")
    assert.equal(staleMissing.position.revision, 1)
    assert.equal(staleMissing.position.anchor?.seq, 3)
  } finally {
    db.close()
  }
})

test("a null anchor stores offset 0 and keeps atBottom and scrollRatio", () => {
  const db = openMemoryDb(":memory:")
  try {
    const saved = writeReadingPosition(db, {
      sessionId: "main",
      anchor: null,
      atBottom: true,
      scrollRatio: null,
      origin: { deviceId: "d", tabId: "t" },
    })
    assert.equal(saved.kind, "saved")
    assert.deepEqual(saved.position.anchor, null)
    assert.equal(saved.position.atBottom, true)
    assert.equal(saved.position.scrollRatio, null)
    const row = db
      .prepare(
        "SELECT anchor_seq, seen_through_seq, offset_ratio, at_bottom FROM session_read_position WHERE session_id = 'main'",
      )
      .get() as Record<string, unknown>
    assert.equal(row.anchor_seq, null)
    assert.equal(row.seen_through_seq, null)
    assert.equal(row.offset_ratio, 0)
    assert.equal(row.at_bottom, 1)
    const next = writeReadingPosition(db, {
      sessionId: "main",
      anchor: null,
      atBottom: false,
      scrollRatio: 0.9,
      origin: { deviceId: "d2", tabId: "t2" },
      expectedRevision: 1,
    })
    assert.equal(next.kind, "saved")
    assert.equal(next.position.revision, 2)
    assert.equal(next.position.atBottom, false)
    assert.equal(next.position.scrollRatio, 0.9)
    assert.deepEqual(next.position.origin, { deviceId: "d2", tabId: "t2" })
  } finally {
    db.close()
  }
})

test("pruneReadingPositions deletes rows older than the retention window and keeps recent ones", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(READING_POSITION_RETENTION_MS, 90 * 24 * 60 * 60 * 1000)
    const now = new Date("2026-06-01T00:00:00.000Z")
    const old = new Date(now.getTime() - READING_POSITION_RETENTION_MS - 1000)
    const recent = new Date(now.getTime() - READING_POSITION_RETENTION_MS + 1000)
    const base = {
      anchor: null,
      atBottom: false,
      scrollRatio: null,
      origin: { deviceId: "d", tabId: "t" },
    }
    writeReadingPosition(db, { ...base, sessionId: "old", now: old })
    writeReadingPosition(db, { ...base, sessionId: "recent", now: recent })
    assert.equal(readReadingPosition(db, "old")?.sessionId, "old")
    const removed = pruneReadingPositions(db, READING_POSITION_RETENTION_MS, now.getTime())
    assert.equal(removed, 1)
    assert.equal(readReadingPosition(db, "old"), null)
    assert.equal(readReadingPosition(db, "recent")?.sessionId, "recent")
    assert.equal(pruneReadingPositions(db, READING_POSITION_RETENTION_MS, now.getTime()), 0)
  } finally {
    db.close()
  }
})

test("an accepted save opportunistically prunes expired rows", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-06-01T00:00:00.000Z")
    const stale = new Date(now.getTime() - READING_POSITION_RETENTION_MS - 1000)
    const base = {
      anchor: null,
      atBottom: false,
      scrollRatio: null,
      origin: { deviceId: "d", tabId: "t" },
    }
    writeReadingPosition(db, { ...base, sessionId: "stale", now: stale })
    assert.equal(readReadingPosition(db, "stale")?.sessionId, "stale")
    writeReadingPosition(db, { ...base, sessionId: "fresh", now })
    assert.equal(readReadingPosition(db, "stale"), null)
    assert.equal(readReadingPosition(db, "fresh")?.sessionId, "fresh")
  } finally {
    db.close()
  }
})

test("writeReadingPosition rejects malformed input defensively", () => {
  const db = openMemoryDb(":memory:")
  try {
    const base = {
      sessionId: "main",
      anchor: { seq: 1, offsetRatio: 0.5 },
      atBottom: false,
      scrollRatio: 0.2,
      origin: { deviceId: "d", tabId: "t" },
    }
    const bad: unknown[] = [
      { ...base, sessionId: "" },
      { ...base, anchor: { seq: -1, offsetRatio: 0.5 } },
      { ...base, anchor: { seq: 1.5, offsetRatio: 0.5 } },
      { ...base, anchor: { seq: 1, offsetRatio: 1.5 } },
      { ...base, atBottom: "no" },
      { ...base, scrollRatio: -0.1 },
      { ...base, origin: { deviceId: "", tabId: "t" } },
      { ...base, origin: { deviceId: "d", tabId: "x".repeat(65) } },
      { ...base, expectedRevision: -1 },
      { ...base, expectedRevision: 1.2 },
      { ...base, seenThroughSeq: -1 },
      { ...base, seenThroughSeq: 1.5 },
      { ...base, seenThroughSeq: "2" },
      { ...base, seenThroughSeq: Number.NaN },
      { ...base, seenThroughSeq: Number.POSITIVE_INFINITY },
      { ...base, seenThroughSeq: true },
      { ...base, now: new Date(Number.NaN) },
    ]
    for (const input of bad) {
      assert.throws(() => writeReadingPosition(db, input as WriteReadingPositionInput), Error)
    }
    assert.equal(readReadingPosition(db, "main"), null)
  } finally {
    db.close()
  }
})

const OLD_READ_POSITION_DDL =
  "CREATE TABLE session_read_position (session_id TEXT PRIMARY KEY, anchor_seq INTEGER, " +
  "offset_ratio REAL NOT NULL DEFAULT 0, scroll_ratio REAL, at_bottom INTEGER NOT NULL DEFAULT 0, " +
  "revision INTEGER NOT NULL, origin_device TEXT NOT NULL DEFAULT '', origin_tab TEXT NOT NULL DEFAULT '', " +
  "updated_at TEXT NOT NULL, owner_id TEXT NOT NULL DEFAULT '', owner_epoch INTEGER NOT NULL DEFAULT 0, " +
  "owner_since TEXT, owner_heartbeat_at TEXT, owner_lease_expires_at TEXT)"

function insertOldRow(db: DatabaseSync, sessionId: string, anchorSeq: number | null, seen: number | null, revision: number): void {
  db.prepare(
    "INSERT INTO session_read_position(session_id, anchor_seq, seen_through_seq, offset_ratio, scroll_ratio, " +
      "at_bottom, revision, origin_device, origin_tab, updated_at, owner_id, owner_epoch, owner_since, " +
      "owner_heartbeat_at, owner_lease_expires_at) VALUES (?, ?, ?, 0.25, 0.5, 0, ?, 'dev-old', 'tab-old', " +
      "'2026-02-01T00:00:00.000Z', '', 0, NULL, NULL, NULL)",
  ).run(sessionId, anchorSeq, seen, revision)
}

test("migration 63 adds seen_through_seq and backfills only old anchored rows", () => {
  const migration = MEMORY_MIGRATIONS.find((entry) => entry.version === 63)
  assert.ok(migration !== undefined)
  assert.equal(migration.name, "reading-position-seen-anchor")
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-reading-seen-"))
  const file = path.join(dir, "memory.db")
  try {
    const created = openMemoryDb(file)
    created.close()
    const raw = new DatabaseSync(file)
    raw.exec("DROP TABLE session_read_position")
    raw.exec(OLD_READ_POSITION_DDL)
    raw
      .prepare(
        "INSERT INTO session_read_position(session_id, anchor_seq, offset_ratio, scroll_ratio, at_bottom, " +
          "revision, origin_device, origin_tab, updated_at, owner_id, owner_epoch, owner_since, " +
          "owner_heartbeat_at, owner_lease_expires_at) VALUES (?, ?, 0.25, 0.5, 0, ?, 'dev-old', 'tab-old', " +
          "'2026-02-01T00:00:00.000Z', '', 0, NULL, NULL, NULL)",
      )
      .run("no-anchor", null, 3)
    raw
      .prepare(
        "INSERT INTO session_read_position(session_id, anchor_seq, offset_ratio, scroll_ratio, at_bottom, " +
          "revision, origin_device, origin_tab, updated_at, owner_id, owner_epoch, owner_since, " +
          "owner_heartbeat_at, owner_lease_expires_at) VALUES (?, ?, 0.25, 0.5, 0, ?, 'dev-old', 'tab-old', " +
          "'2026-02-01T00:00:00.000Z', '', 0, NULL, NULL, NULL)",
      )
      .run("anchored", 7, 5)
    raw.exec("DELETE FROM schema_migrations WHERE version >= 63")
    raw.prepare("UPDATE meta SET value = '62' WHERE key = 'schema_version'").run()
    raw.close()
    const upgraded = openMemoryDb(file)
    try {
      assert.equal(schemaVersion(upgraded), SCHEMA_VERSION)
      const columns = (upgraded.prepare("PRAGMA table_info(session_read_position)").all() as Array<Record<string, unknown>>).map(
        (row) => String(row.name ?? ""),
      )
      assert.ok(columns.includes("seen_through_seq"))
      const noAnchor = readReadingPosition(upgraded, "no-anchor", new Date("2026-03-01T00:00:00.000Z"))
      assert.ok(noAnchor !== null)
      assert.equal(noAnchor.seenThroughSeq, null)
      assert.equal(noAnchor.anchor, null)
      assert.equal(noAnchor.revision, 3)
      const anchored = readReadingPosition(upgraded, "anchored", new Date("2026-03-01T00:00:00.000Z"))
      assert.ok(anchored !== null)
      assert.equal(anchored.seenThroughSeq, 7)
      assert.equal(anchored.anchor?.seq, 7)
      assert.equal(anchored.revision, 5)
    } finally {
      upgraded.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})

test("migrateReadingPositionSeenAnchor is idempotent and keeps explicit seen values", () => {
  const db = openMemoryDb(":memory:")
  try {
    insertOldRow(db, "old-anchor", 4, null, 2)
    insertOldRow(db, "kept-seen", 9, 3, 2)
    insertOldRow(db, "empty-anchor", null, null, 2)
    migrateReadingPositionSeenAnchor(db)
    const row = (sessionId: string): Record<string, unknown> =>
      db
        .prepare("SELECT seen_through_seq FROM session_read_position WHERE session_id = ?")
        .get(sessionId) as Record<string, unknown>
    assert.equal(row("old-anchor").seen_through_seq, 4)
    assert.equal(row("kept-seen").seen_through_seq, 3)
    assert.equal(row("empty-anchor").seen_through_seq, null)
    migrateReadingPositionSeenAnchor(db)
    assert.equal(row("old-anchor").seen_through_seq, 4)
    assert.equal(row("kept-seen").seen_through_seq, 3)
    assert.equal(row("empty-anchor").seen_through_seq, null)
  } finally {
    db.close()
  }
})

test("a bottom write stores concrete anchor and seenThroughSeq and returns them", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-04-01T00:00:00.000Z")
    const saved = writeReadingPosition(db, {
      sessionId: "main",
      anchor: { seq: 9, offsetRatio: 0.5 },
      atBottom: true,
      scrollRatio: null,
      seenThroughSeq: 9,
      origin: { deviceId: "dev-a", tabId: "tab-a" },
      now,
    })
    assert.equal(saved.kind, "saved")
    assert.equal(saved.position.atBottom, true)
    assert.deepEqual(saved.position.anchor, { seq: 9, offsetRatio: 0.5 })
    assert.equal(saved.position.seenThroughSeq, 9)
    assert.equal(saved.position.revision, 1)
    const row = db
      .prepare(
        "SELECT anchor_seq, seen_through_seq, at_bottom FROM session_read_position WHERE session_id = 'main'",
      )
      .get() as Record<string, unknown>
    assert.equal(row.anchor_seq, 9)
    assert.equal(row.seen_through_seq, 9)
    assert.equal(row.at_bottom, 1)
    assert.deepEqual(readReadingPosition(db, "main", now), saved.position)
  } finally {
    db.close()
  }
})

test("seenThroughSeq changes save with a revision bump while omitted seen derives from anchor", () => {
  const db = openMemoryDb(":memory:")
  try {
    const base: WriteReadingPositionInput = {
      sessionId: "main",
      anchor: { seq: 3, offsetRatio: 0.5 },
      atBottom: false,
      scrollRatio: 0.2,
      origin: { deviceId: "dev-a", tabId: "tab-a" },
      now: new Date("2026-03-01T00:00:00.000Z"),
    }
    const first = writeReadingPosition(db, base)
    assert.equal(first.kind, "saved")
    assert.equal(first.position.seenThroughSeq, 3)
    assert.equal(sameReadingPosition(first.position, base), true)
    const unchanged = writeReadingPosition(db, {
      ...base,
      origin: { deviceId: "dev-b", tabId: "tab-b" },
      now: new Date("2026-03-02T00:00:00.000Z"),
    })
    assert.equal(unchanged.kind, "unchanged")
    assert.equal(unchanged.position.revision, 1)
    assert.equal(unchanged.position.seenThroughSeq, 3)
    const advanced = writeReadingPosition(db, {
      ...base,
      seenThroughSeq: 5,
      now: new Date("2026-03-03T00:00:00.000Z"),
    })
    assert.equal(advanced.kind, "saved")
    assert.equal(advanced.position.revision, 2)
    assert.equal(advanced.position.seenThroughSeq, 5)
    assert.equal(advanced.position.updatedAt, "2026-03-03T00:00:00.000Z")
    assert.equal(readReadingPosition(db, "main")?.seenThroughSeq, 5)
    const explicitNull = writeReadingPosition(db, {
      ...base,
      sessionId: "other",
      seenThroughSeq: null,
    })
    assert.equal(explicitNull.kind, "saved")
    assert.equal(explicitNull.position.seenThroughSeq, null)
    assert.equal(
      (db.prepare("SELECT seen_through_seq FROM session_read_position WHERE session_id = 'other'").get() as Record<string, unknown>)
        .seen_through_seq,
      null,
    )
  } finally {
    db.close()
  }
})

test("reading positions never advance seenThroughSeq without an explicit write", () => {
  const db = openMemoryDb(":memory:")
  try {
    const saved = writeReadingPosition(db, {
      sessionId: "main",
      anchor: { seq: 4, offsetRatio: 0.5 },
      atBottom: true,
      scrollRatio: null,
      seenThroughSeq: 4,
      origin: { deviceId: "dev-a", tabId: "tab-a" },
      now: new Date("2026-03-01T00:00:00.000Z"),
    })
    assert.equal(saved.kind, "saved")
    for (let index = 1; index <= 5; index += 1) {
      const reread = readReadingPosition(db, "main", new Date(Date.parse("2026-03-01T00:00:00.000Z") + index * 60_000))
      assert.ok(reread !== null)
      assert.equal(reread.seenThroughSeq, 4)
      assert.equal(reread.revision, 1)
      assert.equal(reread.updatedAt, saved.position.updatedAt)
    }
  } finally {
    db.close()
  }
})
