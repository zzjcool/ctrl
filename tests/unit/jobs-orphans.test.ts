import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { syncJobRecord } from "../../src/jobs/records.ts"
import { jobsDir } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { ORPHAN_MIN_AGE_MS, removeOrphanJobDirs, scanOrphanJobDirs } from "../../src/server/jobs-orphans.ts"

const DAY_MS = 24 * 60 * 60 * 1000

const scratch: string[] = []

after(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeHome(withDb = true): string {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-orphans-"))
  scratch.push(home)
  if (withDb) writeJobRow(home, "20260101T000000Z-keepdb")
  mkdirSync(jobsDir(home), { recursive: true })
  return home
}

function writeJobRow(home: string, id: string): void {
  const db = openMemoryDb(memoryDbPath(home))
  try {
    syncJobRecord(db, {
      id,
      state: "exited",
      task: "orphan fixtures",
      cwd: "/w",
      model: "m",
      startedAt: "2026-01-01T00:00:00.000Z",
      elapsedMs: 0,
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
  } finally {
    db.close()
  }
}

function setAge(target: string, ageMs: number): void {
  const at = new Date(Date.now() - ageMs)
  utimesSync(target, at, at)
}

function makeJobDir(home: string, id: string, payload: string, ageMs: number): string {
  const dir = path.join(jobsDir(home), id)
  mkdirSync(dir, { recursive: true })
  const log = path.join(dir, "out.log")
  writeFileSync(log, payload)
  setAge(log, ageMs)
  setAge(dir, ageMs)
  return dir
}

test("the scan counts every job directory and reports the ones the jobs table does not know", () => {
  const home = makeHome()
  makeJobDir(home, "20260101T000000Z-keepdb", "0123456789", 30 * DAY_MS)
  makeJobDir(home, "20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  makeJobDir(home, "20260103T000000Z-fresh1", "cdefgh", 60 * 60_000)
  mkdirSync(path.join(jobsDir(home), "not-a-job"), { recursive: true })
  writeFileSync(path.join(jobsDir(home), "20260104T000000Z-afile"), "x")

  const scan = scanOrphanJobDirs(home)
  assert.equal(scan.total, 3, "only job shaped directories are jobs")
  assert.equal(scan.orphan, 2)
  assert.equal(scan.totalBytes, 10 + 4 + 6)
  assert.equal(scan.orphanBytes, 4 + 6)
  assert.deepEqual(
    scan.orphans.map((entry) => entry.id),
    ["20260103T000000Z-fresh1", "20260102T000000Z-orphan"],
    "the newest orphan comes first",
  )
  assert.equal(scan.orphans[0]?.bytes, 6)
  assert.ok((scan.orphans[0]?.mtimeMs ?? 0) > (scan.orphans[1]?.mtimeMs ?? 0))
})

test("the scan caps the list without shrinking the totals", () => {
  const home = makeHome()
  makeJobDir(home, "20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  makeJobDir(home, "20260103T000000Z-fresh1", "cdefgh", 60 * 60_000)
  const one = scanOrphanJobDirs(home, 1)
  assert.equal(one.orphans.length, 1)
  assert.equal(one.orphans[0]?.id, "20260103T000000Z-fresh1")
  assert.equal(one.orphan, 2)
  assert.equal(one.orphanBytes, 10)
  assert.equal(scanOrphanJobDirs(home, 0).orphans.length, 2, "a silly limit falls back to the default")
  assert.equal(scanOrphanJobDirs(home).orphans.length, 2)
})

test("removal takes the named, old, unknown directories and leaves the rest standing", () => {
  const home = makeHome()
  const kept = makeJobDir(home, "20260101T000000Z-keepdb", "0123456789", 30 * DAY_MS)
  const orphan = makeJobDir(home, "20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  makeJobDir(home, "20260103T000000Z-orphan2", "ef", 40 * DAY_MS)

  const result = removeOrphanJobDirs(home, ["20260101T000000Z-keepdb", "20260102T000000Z-orphan"])
  assert.deepEqual(result.removed, ["20260102T000000Z-orphan"])
  assert.deepEqual(result.skipped, ["20260101T000000Z-keepdb: still in the jobs table"])
  assert.equal(existsSync(orphan), false, "the orphan is gone")
  assert.equal(existsSync(kept), true, "a job the database still knows is never removed")
  assert.equal(
    existsSync(path.join(jobsDir(home), "20260103T000000Z-orphan2")),
    true,
    "an id nobody named is never removed",
  )
})

test("removal refuses traversal, absolute paths, links, fresh directories and unknown names", () => {
  const home = makeHome()
  const outside = mkdtempSync(path.join(tmpdir(), "ctrl-orphans-target-"))
  scratch.push(outside)
  const target = path.join(outside, "payload")
  mkdirSync(target, { recursive: true })
  writeFileSync(path.join(target, "out.log"), "outside")
  const linked = path.join(jobsDir(home), "20260105T000000Z-linked")
  symlinkSync(target, linked)
  const fresh = makeJobDir(home, "20260106T000000Z-fresh1", "cdef", 60_000)
  const staleDir = makeJobDir(home, "20260107T000000Z-stale1", "ghij", 30 * DAY_MS)
  writeFileSync(path.join(staleDir, "out.log"), "ghij")
  setAge(path.join(staleDir, "out.log"), 60_000)

  const result = removeOrphanJobDirs(home, [
    "../escape",
    "/etc",
    "..",
    "20260101T000000Z-keepdb/../../escape",
    "",
    "not-a-job",
    "20260108T000000Z-missing",
    "20260105T000000Z-linked",
    "20260106T000000Z-fresh1",
    "20260107T000000Z-stale1",
  ])
  assert.deepEqual(result.removed, [])
  const reasons = new Map(result.skipped.map((entry) => [entry.split(":")[0], entry]))
  assert.match(String(reasons.get("../escape")), /path traversal/)
  assert.match(String(reasons.get("/etc")), /absolute path/)
  assert.match(String(reasons.get("..")), /path traversal/)
  assert.match(String(reasons.get("20260101T000000Z-keepdb/../../escape")), /path traversal/)
  assert.match(String(reasons.get("")), /empty id/)
  assert.match(String(reasons.get("not-a-job")), /not a job id/)
  assert.match(String(reasons.get("20260108T000000Z-missing")), /missing/)
  assert.match(String(reasons.get("20260105T000000Z-linked")), /symlink/)
  assert.match(String(reasons.get("20260106T000000Z-fresh1")), new RegExp(`less than 7 days`, "i"))
  assert.match(String(reasons.get("20260107T000000Z-stale1")), new RegExp(`less than 7 days`, "i"))
  assert.equal(existsSync(fresh), true)
  assert.equal(existsSync(staleDir), true, "a log written a minute ago keeps the directory alive")
  assert.equal(existsSync(path.join(target, "out.log")), true, "the link target is untouched")
  assert.equal(existsSync(linked), true)
})

test("removal refuses itself when the jobs table cannot be read", () => {
  const home = makeHome(false)
  const dir = makeJobDir(home, "20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  assert.throws(() => scanOrphanJobDirs(home), /no memory database/)
  const result = removeOrphanJobDirs(home, ["20260102T000000Z-orphan"])
  assert.deepEqual(result.removed, [])
  assert.match(String(result.skipped[0]), /20260102T000000Z-orphan: job database unavailable/)
  assert.equal(existsSync(dir), true, "an unreadable database is never a reason to delete")
})

test("an old directory is the smallest age the sweep will ever touch", () => {
  const home = makeHome()
  const edge = makeJobDir(home, "20260109T000000Z-edge01", "x", ORPHAN_MIN_AGE_MS + 60_000)
  const result = removeOrphanJobDirs(home, ["20260109T000000Z-edge01"])
  assert.deepEqual(result.removed, ["20260109T000000Z-edge01"])
  assert.equal(existsSync(edge), false)
})
