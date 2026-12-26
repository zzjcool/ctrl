import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { SCHEMA_VERSION, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import {
  acquireReadingPosition,
  claimReadingPosition,
  ensureSessionReadPositionTable,
  readReadingPosition,
  releaseReadingPosition,
  renewReadingPosition,
  writeOwnedReadingPosition,
  writeReadingPosition,
  READING_POSITION_LEASE_MS,
  READING_POSITION_OWNER_MAX_LENGTH,
} from "../../src/memory/store-read-position.ts"
import type { ReadingPositionFields } from "../../src/memory/store-read-position.ts"
import { rmTreeSync } from "../support/scratch.ts"

function fields(seq: number, scrollRatio = 0.25, deviceId = "dev-a", tabId = "tab-a"): ReadingPositionFields {
  return {
    anchor: { seq, offsetRatio: 0.5 },
    atBottom: false,
    scrollRatio,
    origin: { deviceId, tabId },
  }
}

function at(ms: number): Date {
  return new Date(Date.parse("2026-05-01T00:00:00.000Z") + ms)
}

function leaseAt(ms: number): string {
  return new Date(Date.parse("2026-05-01T00:00:00.000Z") + ms + READING_POSITION_LEASE_MS).toISOString()
}

function seedLegacyFile(file: string): void {
  const created = openMemoryDb(file)
  created.close()
  const raw = new DatabaseSync(file)
  raw.exec("DROP TABLE session_read_position")
  raw.exec(
    "CREATE TABLE session_read_position (session_id TEXT PRIMARY KEY, anchor_seq INTEGER, " +
      "offset_ratio REAL NOT NULL DEFAULT 0, scroll_ratio REAL, at_bottom INTEGER NOT NULL DEFAULT 0, " +
      "revision INTEGER NOT NULL, origin_device TEXT NOT NULL DEFAULT '', origin_tab TEXT NOT NULL DEFAULT '', " +
      "updated_at TEXT NOT NULL)",
  )
  raw
    .prepare(
      "INSERT INTO session_read_position(session_id, anchor_seq, offset_ratio, scroll_ratio, at_bottom, " +
        "revision, origin_device, origin_tab, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run("legacy", 4, 0.25, 0.5, 0, 5, "dev-old", "tab-old", "2026-02-01T00:00:00.000Z")
  raw.exec("DELETE FROM schema_migrations WHERE version >= 62")
  raw.prepare("UPDATE meta SET value = '61' WHERE key = 'schema_version'").run()
  raw.close()
}

function ownerColumns(db: DatabaseSync): string[] {
  const rows = db.prepare("PRAGMA table_info(session_read_position)").all() as Array<Record<string, unknown>>
  return rows.map((row) => String(row.name ?? ""))
}

test("migration 62 adds ownership columns to old tables and preserves existing rows", () => {
  assert.equal(SCHEMA_VERSION, 63)
  const fresh = openMemoryDb(":memory:")
  try {
    assert.equal(schemaVersion(fresh), 63)
    assert.deepEqual(ownerColumns(fresh).slice(-5), [
      "owner_id",
      "owner_epoch",
      "owner_since",
      "owner_heartbeat_at",
      "owner_lease_expires_at",
    ])
  } finally {
    fresh.close()
  }
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-reading-owner-"))
  const file = path.join(dir, "memory.db")
  try {
    seedLegacyFile(file)
    const upgraded = openMemoryDb(file)
    try {
      assert.equal(schemaVersion(upgraded), 63)
      assert.equal(ownerColumns(upgraded).includes("owner_lease_expires_at"), true)
      ensureSessionReadPositionTable(upgraded)
      ensureSessionReadPositionTable(upgraded)
      const row = readReadingPosition(upgraded, "legacy", at(0))
      assert.ok(row !== null)
      assert.equal(row.revision, 5)
      assert.equal(row.anchor?.seq, 4)
      assert.equal(row.scrollRatio, 0.5)
      assert.deepEqual(row.origin, { deviceId: "dev-old", tabId: "tab-old" })
      assert.equal(row.updatedAt, "2026-02-01T00:00:00.000Z")
      assert.equal(row.ownerId, "")
      assert.equal(row.ownerEpoch, 0)
      assert.equal(row.ownerSince, null)
      assert.equal(row.ownerHeartbeatAt, null)
      assert.equal(row.ownerLeaseExpiresAt, null)
      assert.equal(row.ownerActive, false)
      assert.equal(row.seenThroughSeq, 4)
    } finally {
      upgraded.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})

test("claim steals ownership with monotonic epochs and only saves changed positions", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = claimReadingPosition(db, { sessionId: "main", ownerId: "owner-a", position: fields(3, 0.4), now: at(0) })
    assert.equal(first.kind, "saved")
    assert.equal(first.position.revision, 1)
    assert.equal(first.position.updatedAt, at(0).toISOString())
    assert.equal(first.position.ownerId, "owner-a")
    assert.equal(first.position.ownerEpoch, 1)
    assert.equal(first.position.ownerSince, at(0).toISOString())
    assert.equal(first.position.ownerHeartbeatAt, at(0).toISOString())
    assert.equal(first.position.ownerLeaseExpiresAt, leaseAt(0))
    assert.equal(first.position.ownerActive, true)
    const same = claimReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      position: fields(3, 0.4),
      now: at(1_000),
    })
    assert.equal(same.kind, "ownership")
    assert.equal(same.position.revision, 1)
    assert.equal(same.position.updatedAt, at(0).toISOString())
    assert.equal(same.position.ownerEpoch, 1)
    assert.equal(same.position.ownerSince, at(0).toISOString())
    assert.equal(same.position.ownerLeaseExpiresAt, leaseAt(1_000))
    assert.equal(same.position.ownerActive, true)
    const other = claimReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      position: fields(3, 0.4),
      now: at(2_000),
    })
    assert.equal(other.kind, "ownership")
    assert.equal(other.position.revision, 1)
    assert.equal(other.position.updatedAt, at(0).toISOString())
    assert.equal(other.position.ownerId, "owner-b")
    assert.equal(other.position.ownerEpoch, 2)
    assert.equal(other.position.ownerSince, at(2_000).toISOString())
    assert.equal(other.position.ownerLeaseExpiresAt, leaseAt(2_000))
    const third = claimReadingPosition(db, { sessionId: "main", ownerId: "owner-a", now: at(3_000) })
    assert.equal(third.kind, "ownership")
    assert.equal(third.position.ownerEpoch, 3)
    assert.equal(third.position.revision, 1)
    assert.equal(third.position.updatedAt, at(0).toISOString())
    assert.deepEqual(readReadingPosition(db, "main", at(3_000)), third.position)
  } finally {
    db.close()
  }
})

test("acquire refuses another active owner and grants after expiry with epoch increment", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = acquireReadingPosition(db, { sessionId: "main", ownerId: "owner-a", now: at(0) })
    assert.equal(first.kind, "ownership")
    assert.equal(first.position.revision, 0)
    assert.equal(first.position.updatedAt, null)
    assert.equal(first.position.ownerEpoch, 1)
    assert.equal(first.position.ownerActive, true)
    const denied = acquireReadingPosition(db, { sessionId: "main", ownerId: "owner-b", now: at(1_000) })
    assert.equal(denied.kind, "denied")
    assert.equal(denied.kind === "denied" ? denied.reason : "", "owner-active")
    assert.equal(denied.position.ownerId, "owner-a")
    assert.equal(denied.position.ownerEpoch, 1)
    const renewed = acquireReadingPosition(db, { sessionId: "main", ownerId: "owner-a", now: at(2_000) })
    assert.equal(renewed.kind, "ownership")
    assert.equal(renewed.position.ownerEpoch, 1)
    assert.equal(renewed.position.ownerSince, at(0).toISOString())
    assert.equal(renewed.position.ownerLeaseExpiresAt, leaseAt(2_000))
    const saved = acquireReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      position: fields(7, 0.6),
      now: at(3_000),
    })
    assert.equal(saved.kind, "saved")
    assert.equal(saved.position.revision, 1)
    assert.equal(saved.position.updatedAt, at(3_000).toISOString())
    assert.equal(saved.position.ownerEpoch, 1)
    const expired = acquireReadingPosition(db, { sessionId: "main", ownerId: "owner-b", now: at(15_001) })
    assert.equal(expired.kind, "ownership")
    assert.equal(expired.position.revision, 1)
    assert.equal(expired.position.updatedAt, at(3_000).toISOString())
    assert.equal(expired.position.ownerId, "owner-b")
    assert.equal(expired.position.ownerEpoch, 2)
    assert.equal(expired.position.ownerSince, at(15_001).toISOString())
    assert.equal(expired.position.ownerActive, true)
    assert.deepEqual(readReadingPosition(db, "main", at(15_001)), expired.position)
  } finally {
    db.close()
  }
})

test("renew refreshes leases, saves changed positions, detects conflicts and expiry", () => {
  const db = openMemoryDb(":memory:")
  try {
    claimReadingPosition(db, { sessionId: "main", ownerId: "owner-a", position: fields(1, 0.1), now: at(0) })
    const renewed = renewReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      ownerEpoch: 1,
      position: fields(1, 0.1),
      now: at(1_000),
    })
    assert.equal(renewed.kind, "unchanged")
    assert.equal(renewed.position.revision, 1)
    assert.equal(renewed.position.updatedAt, at(0).toISOString())
    assert.equal(renewed.position.ownerHeartbeatAt, at(1_000).toISOString())
    assert.equal(renewed.position.ownerLeaseExpiresAt, leaseAt(1_000))
    assert.equal(renewed.position.ownerActive, true)
    const saved = renewReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      ownerEpoch: 1,
      position: fields(2, 0.2, "dev-b", "tab-b"),
      now: at(2_000),
    })
    assert.equal(saved.kind, "saved")
    assert.equal(saved.position.revision, 2)
    assert.equal(saved.position.updatedAt, at(2_000).toISOString())
    assert.deepEqual(saved.position.origin, { deviceId: "dev-b", tabId: "tab-b" })
    assert.equal(saved.position.ownerEpoch, 1)
    assert.equal(saved.position.ownerSince, at(0).toISOString())
    const conflict = renewReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      ownerEpoch: 1,
      position: fields(3, 0.3),
      expectedRevision: 1,
      now: at(3_000),
    })
    assert.equal(conflict.kind, "conflict")
    assert.equal(conflict.kind === "conflict" ? conflict.reason : "", "revision")
    assert.equal(conflict.position.revision, 2)
    assert.equal(conflict.position.anchor?.seq, 2)
    const stale = renewReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: 0, now: at(3_000) })
    assert.equal(stale.kind, "denied")
    assert.equal(stale.kind === "denied" ? stale.reason : "", "stale-owner")
    const expired = renewReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: 1, now: at(14_001) })
    assert.equal(expired.kind, "denied")
    assert.equal(expired.kind === "denied" ? expired.reason : "", "expired")
    assert.equal(expired.position.revision, 2)
    assert.equal(expired.position.ownerId, "owner-a")
    assert.equal(expired.position.ownerActive, false)
  } finally {
    db.close()
  }
})

test("owned writes reject stale epochs without overwriting and conflict before saving", () => {
  const db = openMemoryDb(":memory:")
  try {
    claimReadingPosition(db, { sessionId: "main", ownerId: "owner-a", position: fields(1, 0.1), now: at(0) })
    const steal = claimReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      position: fields(2, 0.2),
      now: at(1_000),
    })
    assert.equal(steal.kind, "saved")
    assert.equal(steal.position.revision, 2)
    assert.equal(steal.position.ownerId, "owner-b")
    assert.equal(steal.position.ownerEpoch, 2)
    const stale = writeOwnedReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      ownerEpoch: 1,
      ...fields(3, 0.3),
      now: at(2_000),
    })
    assert.equal(stale.kind, "denied")
    assert.equal(stale.kind === "denied" ? stale.reason : "", "stale-owner")
    assert.equal(stale.position.ownerId, "owner-b")
    assert.equal(stale.position.anchor?.seq, 2)
    const unchanged = writeOwnedReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      ownerEpoch: 2,
      ...fields(2, 0.2),
      origin: { deviceId: "dev-c", tabId: "tab-c" },
      now: at(3_000),
    })
    assert.equal(unchanged.kind, "unchanged")
    assert.equal(unchanged.position.revision, 2)
    assert.equal(unchanged.position.updatedAt, at(1_000).toISOString())
    assert.deepEqual(unchanged.position.origin, { deviceId: "dev-a", tabId: "tab-a" })
    assert.equal(unchanged.position.ownerLeaseExpiresAt, leaseAt(3_000))
    const conflict = writeOwnedReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      ownerEpoch: 2,
      ...fields(3, 0.3),
      expectedRevision: 1,
      now: at(4_000),
    })
    assert.equal(conflict.kind, "conflict")
    assert.equal(conflict.kind === "conflict" ? conflict.reason : "", "revision")
    const saved = writeOwnedReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      ownerEpoch: 2,
      ...fields(3, 0.3),
      expectedRevision: 2,
      now: at(5_000),
    })
    assert.equal(saved.kind, "saved")
    assert.equal(saved.position.revision, 3)
    assert.equal(saved.position.ownerId, "owner-b")
    assert.equal(saved.position.ownerEpoch, 2)
    assert.equal(saved.position.ownerSince, at(1_000).toISOString())
    const expired = writeOwnedReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      ownerEpoch: 2,
      ...fields(4, 0.4),
      now: at(17_001),
    })
    assert.equal(expired.kind, "denied")
    assert.equal(expired.kind === "denied" ? expired.reason : "", "expired")
    assert.equal(expired.position.revision, 3)
    assert.equal(readReadingPosition(db, "main", at(17_001))?.anchor?.seq, 3)
  } finally {
    db.close()
  }
})

test("release clears ownership while keeping epoch and position revision", () => {
  const db = openMemoryDb(":memory:")
  try {
    claimReadingPosition(db, { sessionId: "main", ownerId: "owner-a", position: fields(1, 0.1), now: at(0) })
    const wrong = releaseReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: 2, now: at(1_000) })
    assert.equal(wrong.kind, "denied")
    assert.equal(wrong.kind === "denied" ? wrong.reason : "", "stale-owner")
    const released = releaseReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: 1, now: at(1_000) })
    assert.equal(released.kind, "ownership")
    assert.equal(released.position.ownerId, "")
    assert.equal(released.position.ownerEpoch, 1)
    assert.equal(released.position.ownerSince, null)
    assert.equal(released.position.ownerHeartbeatAt, null)
    assert.equal(released.position.ownerLeaseExpiresAt, null)
    assert.equal(released.position.ownerActive, false)
    assert.equal(released.position.revision, 1)
    assert.equal(released.position.updatedAt, at(0).toISOString())
    const again = releaseReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: 1, now: at(2_000) })
    assert.equal(again.kind, "denied")
    assert.equal(again.kind === "denied" ? again.reason : "", "stale-owner")
    const missing = releaseReadingPosition(db, { sessionId: "other", ownerId: "owner-a", ownerEpoch: 1 })
    assert.equal(missing.kind, "denied")
    assert.equal(missing.position.revision, 0)
    const second = claimReadingPosition(db, { sessionId: "main", ownerId: "owner-b", position: fields(2, 0.2), now: at(3_000) })
    assert.equal(second.kind, "saved")
    assert.equal(second.position.ownerEpoch, 2)
    const expiredRelease = releaseReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      ownerEpoch: 2,
      now: at(15_001),
    })
    assert.equal(expiredRelease.kind, "ownership")
    assert.equal(expiredRelease.position.ownerEpoch, 2)
    assert.equal(expiredRelease.position.ownerId, "")
    assert.equal(expiredRelease.position.revision, 2)
    assert.equal(expiredRelease.position.updatedAt, at(3_000).toISOString())
  } finally {
    db.close()
  }
})

test("legacy writes derive ownership only when saving a changed position", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(1, 0.1, "dev-a", "tab-a"),
      now: at(0),
    })
    assert.equal(first.kind, "saved")
    assert.equal(first.position.ownerId, "dev-a:tab-a")
    assert.equal(first.position.ownerEpoch, 1)
    assert.equal(first.position.ownerSince, at(0).toISOString())
    const same = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(1, 0.1, "dev-b", "tab-b"),
      now: at(1_000),
    })
    assert.equal(same.kind, "unchanged")
    assert.equal(same.position.ownerId, "dev-a:tab-a")
    assert.equal(same.position.ownerEpoch, 1)
    assert.equal(same.position.origin.deviceId, "dev-a")
    assert.equal(same.position.ownerHeartbeatAt, at(0).toISOString())
    assert.equal(same.position.ownerLeaseExpiresAt, leaseAt(0))
    const kept = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(2, 0.2, "dev-a", "tab-a"),
      now: at(2_000),
    })
    assert.equal(kept.kind, "saved")
    assert.equal(kept.position.revision, 2)
    assert.equal(kept.position.ownerEpoch, 1)
    assert.equal(kept.position.ownerLeaseExpiresAt, leaseAt(2_000))
    const stolen = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(3, 0.3, "dev-b", "tab-b"),
      now: at(3_000),
    })
    assert.equal(stolen.kind, "saved")
    assert.equal(stolen.position.revision, 3)
    assert.equal(stolen.position.ownerId, "dev-b:tab-b")
    assert.equal(stolen.position.ownerEpoch, 2)
    assert.equal(stolen.position.ownerSince, at(3_000).toISOString())
    const conflict = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(4, 0.4),
      expectedRevision: 2,
      now: at(4_000),
    })
    assert.equal(conflict.kind, "conflict")
    assert.equal(conflict.kind === "conflict" ? conflict.reason : "", "revision")
    assert.equal(conflict.position.revision, 3)
  } finally {
    db.close()
  }
})

test("ownership operations reject malformed owners, epochs and positions", () => {
  assert.equal(READING_POSITION_LEASE_MS, 12_000)
  assert.equal(READING_POSITION_OWNER_MAX_LENGTH, 160)
  const db = openMemoryDb(":memory:")
  try {
    const badOwners: unknown[] = ["", "   ", "x".repeat(161), null, 7]
    for (const ownerId of badOwners) {
      assert.throws(() => claimReadingPosition(db, { sessionId: "main", ownerId: ownerId as string }), Error)
    }
    assert.throws(
      () => claimReadingPosition(db, { sessionId: "main", ownerId: "owner-a", position: { ...fields(1), atBottom: "no" as never } }),
      Error,
    )
    assert.throws(
      () => renewReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: -1 }),
      Error,
    )
    assert.throws(
      () => releaseReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: 1.5 }),
      Error,
    )
    assert.throws(
      () =>
        writeOwnedReadingPosition(db, {
          sessionId: "main",
          ownerId: "owner-a",
          ownerEpoch: 1,
          ...fields(1),
          expectedRevision: -1,
        }),
      Error,
    )
    assert.equal(readReadingPosition(db, "main"), null)
  } finally {
    db.close()
  }
})

test("claim acquire renew and release preserve or update seenThroughSeq", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = claimReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      position: { ...fields(2, 0.2), seenThroughSeq: 5 },
      now: at(0),
    })
    assert.equal(first.kind, "saved")
    assert.equal(first.position.revision, 1)
    assert.equal(first.position.seenThroughSeq, 5)
    const held = claimReadingPosition(db, { sessionId: "main", ownerId: "owner-a", now: at(1_000) })
    assert.equal(held.kind, "ownership")
    assert.equal(held.position.revision, 1)
    assert.equal(held.position.seenThroughSeq, 5)
    const acquired = acquireReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      position: { ...fields(2, 0.2), seenThroughSeq: 6 },
      now: at(2_000),
    })
    assert.equal(acquired.kind, "saved")
    assert.equal(acquired.position.revision, 2)
    assert.equal(acquired.position.seenThroughSeq, 6)
    assert.equal(acquired.position.ownerEpoch, 1)
    const denied = acquireReadingPosition(db, { sessionId: "main", ownerId: "owner-b", now: at(3_000) })
    assert.equal(denied.kind, "denied")
    assert.equal(denied.position.seenThroughSeq, 6)
    const released = releaseReadingPosition(db, { sessionId: "main", ownerId: "owner-a", ownerEpoch: 1, now: at(4_000) })
    assert.equal(released.kind, "ownership")
    assert.equal(released.position.seenThroughSeq, 6)
    assert.equal(released.position.revision, 2)
    const expired = acquireReadingPosition(db, { sessionId: "main", ownerId: "owner-b", now: at(20_000) })
    assert.equal(expired.kind, "ownership")
    assert.equal(expired.position.seenThroughSeq, 6)
    assert.equal(expired.position.revision, 2)
    const claimedAgain = claimReadingPosition(db, { sessionId: "main", ownerId: "owner-b", now: at(21_000) })
    assert.equal(claimedAgain.kind, "ownership")
    assert.equal(claimedAgain.position.seenThroughSeq, 6)
    assert.equal(claimedAgain.position.revision, 2)
    const renewed = renewReadingPosition(db, { sessionId: "main", ownerId: "owner-b", ownerEpoch: 2, now: at(22_000) })
    assert.equal(renewed.kind, "unchanged")
    assert.equal(renewed.position.seenThroughSeq, 6)
    assert.equal(renewed.position.revision, 2)
    const advanced = renewReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      ownerEpoch: 2,
      position: { ...fields(3, 0.3), seenThroughSeq: 8 },
      now: at(23_000),
    })
    assert.equal(advanced.kind, "saved")
    assert.equal(advanced.position.revision, 3)
    assert.equal(advanced.position.seenThroughSeq, 8)
    const conflict = renewReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-b",
      ownerEpoch: 2,
      position: { ...fields(4, 0.4), seenThroughSeq: 9 },
      expectedRevision: 2,
      now: at(24_000),
    })
    assert.equal(conflict.kind, "conflict")
    assert.equal(conflict.position.revision, 3)
    assert.equal(conflict.position.seenThroughSeq, 8)
    assert.deepEqual(readReadingPosition(db, "main", at(24_000)), advanced.position)
  } finally {
    db.close()
  }
})

test("owned and legacy writes update seenThroughSeq and derive it when omitted", () => {
  const db = openMemoryDb(":memory:")
  try {
    claimReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      position: { ...fields(1, 0.1), seenThroughSeq: 2 },
      now: at(0),
    })
    const unchanged = writeOwnedReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      ownerEpoch: 1,
      ...fields(1, 0.1),
      seenThroughSeq: 2,
      now: at(1_000),
    })
    assert.equal(unchanged.kind, "unchanged")
    assert.equal(unchanged.position.revision, 1)
    assert.equal(unchanged.position.seenThroughSeq, 2)
    const changed = writeOwnedReadingPosition(db, {
      sessionId: "main",
      ownerId: "owner-a",
      ownerEpoch: 1,
      ...fields(1, 0.1),
      seenThroughSeq: 4,
      now: at(2_000),
    })
    assert.equal(changed.kind, "saved")
    assert.equal(changed.position.revision, 2)
    assert.equal(changed.position.seenThroughSeq, 4)
    const legacy = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(2, 0.2, "dev-z", "tab-z"),
      seenThroughSeq: 6,
      now: at(3_000),
    })
    assert.equal(legacy.kind, "saved")
    assert.equal(legacy.position.revision, 3)
    assert.equal(legacy.position.seenThroughSeq, 6)
    const derived = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(3, 0.3, "dev-z", "tab-z"),
      now: at(4_000),
    })
    assert.equal(derived.kind, "saved")
    assert.equal(derived.position.revision, 4)
    assert.equal(derived.position.seenThroughSeq, 3)
    const explicitNull = writeReadingPosition(db, {
      sessionId: "main",
      ...fields(4, 0.4, "dev-z", "tab-z"),
      seenThroughSeq: null,
      now: at(5_000),
    })
    assert.equal(explicitNull.kind, "saved")
    assert.equal(explicitNull.position.revision, 5)
    assert.equal(explicitNull.position.seenThroughSeq, null)
    assert.equal(readReadingPosition(db, "main", at(5_000))?.seenThroughSeq, null)
  } finally {
    db.close()
  }
})

test("ownership position validation rejects malformed seenThroughSeq", () => {
  const db = openMemoryDb(":memory:")
  try {
    const bad: unknown[] = [-1, 2.5, "3", Number.NaN, Number.POSITIVE_INFINITY, true]
    for (const seenThroughSeq of bad) {
      assert.throws(
        () =>
          claimReadingPosition(db, {
            sessionId: "main",
            ownerId: "owner-a",
            position: { ...fields(1), seenThroughSeq: seenThroughSeq as number },
          }),
        Error,
      )
      assert.throws(
        () =>
          writeOwnedReadingPosition(db, {
            sessionId: "main",
            ownerId: "owner-a",
            ownerEpoch: 1,
            ...fields(1),
            seenThroughSeq: seenThroughSeq as number,
          }),
        Error,
      )
    }
    assert.equal(readReadingPosition(db, "main"), null)
  } finally {
    db.close()
  }
})
