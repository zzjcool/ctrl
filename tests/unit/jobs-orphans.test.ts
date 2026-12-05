import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { archiveJobDirs, readJobArchiveManifest, restoreJobDirs } from "../../src/jobs/archive.ts"
import { classifyJobDir, jobIdStartMs } from "../../src/jobs/orphan-ledger.ts"
import { syncJobRecord } from "../../src/jobs/records.ts"
import { jobsDir } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { ORPHAN_MIN_AGE_MS, removeOrphanJobDirs, scanOrphanJobDirs } from "../../src/server/jobs-orphans.ts"

const DAY_MS = 24 * 60 * 60 * 1000

const LEDGER_START = "2026-01-01T00:00:00.000Z"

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
      startedAt: LEDGER_START,
      elapsedMs: 0,
      updatedAt: LEDGER_START,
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

function archiveFileOf(home: string, name: string | null): string {
  assert.equal(typeof name, "string", "the archive has a name")
  return path.join(home, "jobs-archive", String(name))
}

test("the scan separates pre-ledger history from directories the table should know", () => {
  const home = makeHome()
  makeJobDir(home, "20260101T000000Z-keepdb", "0123456789", 30 * DAY_MS)
  makeJobDir(home, "20251201T000000Z-histor", "abcd", 25 * DAY_MS)
  makeJobDir(home, "20260102T000000Z-orphan", "cdef", 20 * DAY_MS)
  makeJobDir(home, "20260103T000000Z-fresh1", "ghijkl", 60 * 60_000)
  mkdirSync(path.join(jobsDir(home), "not-a-job"), { recursive: true })
  writeFileSync(path.join(jobsDir(home), "20260104T000000Z-afile"), "x")

  const scan = scanOrphanJobDirs(home)
  assert.equal(scan.total, 4, "only job shaped directories are jobs")
  assert.equal(scan.totalBytes, 10 + 4 + 4 + 6)
  assert.equal(scan.ledgerStart, LEDGER_START)
  assert.equal(scan.preLedger, 1)
  assert.equal(scan.preLedgerBytes, 4)
  assert.deepEqual(scan.preLedgerDirs.map((entry) => entry.id), ["20251201T000000Z-histor"])
  assert.equal(scan.unrecorded, 2)
  assert.equal(scan.unrecordedBytes, 4 + 6)
  assert.equal(scan.orphan, 2, "orphan now means unrecorded only")
  assert.equal(scan.orphanBytes, 4 + 6)
  assert.deepEqual(
    scan.orphans.map((entry) => entry.id),
    ["20260103T000000Z-fresh1", "20260102T000000Z-orphan"],
    "the newest unrecorded dir comes first",
  )
  assert.equal(scan.orphans[0]?.bytes, 6)
  assert.ok((scan.orphans[0]?.mtimeMs ?? 0) > (scan.orphans[1]?.mtimeMs ?? 0))
})

test("the scan caps the lists without shrinking the totals", () => {
  const home = makeHome()
  makeJobDir(home, "20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  makeJobDir(home, "20260103T000000Z-fresh1", "cdefgh", 60 * 60_000)
  makeJobDir(home, "20251201T000000Z-old001", "ij", 20 * DAY_MS)
  makeJobDir(home, "20251202T000000Z-old002", "kl", 20 * DAY_MS)
  const one = scanOrphanJobDirs(home, 1)
  assert.equal(one.orphans.length, 1)
  assert.equal(one.orphans[0]?.id, "20260103T000000Z-fresh1")
  assert.equal(one.preLedgerDirs.length, 1)
  assert.equal(one.orphan, 2)
  assert.equal(one.orphanBytes, 10)
  assert.equal(one.preLedger, 2)
  assert.equal(one.preLedgerBytes, 4)
  assert.equal(scanOrphanJobDirs(home, 0).orphans.length, 2, "a silly limit falls back to the default")
  assert.equal(scanOrphanJobDirs(home).preLedgerDirs.length, 2)
})

test("a name that carries no timestamp counts as history, never as junk", () => {
  assert.equal(jobIdStartMs("20261129T153301Z-2ff1fe"), Date.UTC(2026, 10, 29, 15, 33, 1))
  assert.equal(jobIdStartMs("no-stamp-here"), undefined)
  assert.equal(classifyJobDir("no-stamp-here", Date.UTC(2026, 0, 1)), "preLedger")
  assert.equal(classifyJobDir("20251201T000000Z-old001", Date.UTC(2026, 0, 1)), "preLedger")
  assert.equal(classifyJobDir("20260102T000000Z-orphan", Date.UTC(2026, 0, 1)), "unrecorded")
  assert.equal(classifyJobDir("20260102T000000Z-orphan", null), "preLedger", "an empty ledger never condemns a dir")
})

test("removal takes the named, old, unrecorded directories and leaves the rest standing", () => {
  const home = makeHome()
  const kept = makeJobDir(home, "20260101T000000Z-keepdb", "0123456789", 30 * DAY_MS)
  const orphan = makeJobDir(home, "20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  makeJobDir(home, "20260103T000000Z-orphan2", "ef", 40 * DAY_MS)

  const result = removeOrphanJobDirs(home, ["20260101T000000Z-keepdb", "20260102T000000Z-orphan"])
  assert.deepEqual(result.removed, ["20260102T000000Z-orphan"])
  assert.deepEqual(result.skipped, ["20260101T000000Z-keepdb: still in the jobs table"])
  assert.equal(existsSync(orphan), false, "the unrecorded dir is gone")
  assert.equal(existsSync(kept), true, "a job the database still knows is never removed")
  assert.equal(
    existsSync(path.join(jobsDir(home), "20260103T000000Z-orphan2")),
    true,
    "an id nobody named is never removed",
  )
})

test("removal refuses the pre-ledger history and points at the archive", () => {
  const home = makeHome()
  const history = makeJobDir(home, "20251201T000000Z-histor", "abcd", 30 * DAY_MS)
  const result = removeOrphanJobDirs(home, ["20251201T000000Z-histor"])
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.skipped, ["20251201T000000Z-histor: pre-ledger history, archive it instead"])
  assert.equal(existsSync(history), true)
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

test("archiving packs a pre-ledger job whole, verifies it, then removes the directory", async () => {
  const home = makeHome()
  const dir = makeJobDir(home, "20251201T000000Z-histor", "historical log", 30 * DAY_MS)
  mkdirSync(path.join(dir, "pi"), { recursive: true })
  const session = path.join(dir, "pi", "session.jsonl")
  writeFileSync(session, "{}\n")
  setAge(session, 30 * DAY_MS)
  setAge(path.join(dir, "pi"), 30 * DAY_MS)
  setAge(dir, 30 * DAY_MS)

  const result = await archiveJobDirs(home, ["20251201T000000Z-histor"])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.archived, ["20251201T000000Z-histor"])
  assert.match(String(result.archive), /^\d{8}T\d{6}Z-\d+\.tar\.gz$/)
  assert.equal(result.bytes, 17)
  assert.equal(result.entries, 4, "the dir itself, out.log, the pi dir and the session inside it")
  assert.equal(existsSync(dir), false, "the directory only left after the archive verified")
  const file = archiveFileOf(home, result.archive)
  assert.equal(existsSync(file), true)
  const listing = execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
  assert.match(listing, /20251201T000000Z-histor\/out\.log/)
  assert.match(listing, /20251201T000000Z-histor\/pi\/session\.jsonl/)
  const manifest = readJobArchiveManifest(home, String(result.archive))
  assert.equal(manifest.archive, result.archive)
  assert.equal(manifest.version, 1)
  assert.equal(manifest.ledgerStart, LEDGER_START)
  assert.equal(manifest.bytes, 17)
  assert.match(manifest.restore, /tar -xzf .* -C .*jobs <id>/)
  assert.equal(manifest.entries.length, 1)
  const entry = manifest.entries[0]
  assert.equal(entry?.id, "20251201T000000Z-histor")
  assert.equal(entry?.path, dir)
  assert.equal(entry?.bytes, 17)
  assert.equal(entry?.entries, 4)
  assert.equal(entry?.verified, true)
  assert.ok((entry?.mtimeMs ?? 0) > 0)
})

test("an archive can be put back where it came from, and only once", async () => {
  const home = makeHome()
  const dir = makeJobDir(home, "20251201T000000Z-histor", "historical log", 30 * DAY_MS)
  const archived = await archiveJobDirs(home, ["20251201T000000Z-histor"])
  const name = String(archived.archive)

  const restored = await restoreJobDirs(home, name)
  assert.deepEqual(restored.skipped, [])
  assert.deepEqual(restored.restored, ["20251201T000000Z-histor"])
  assert.equal(readFileSync(path.join(dir, "out.log"), "utf8"), "historical log")

  const again = await restoreJobDirs(home, name)
  assert.deepEqual(again.restored, [])
  assert.deepEqual(again.skipped, ["20251201T000000Z-histor: already on disk"])

  rmSync(dir, { recursive: true, force: true })
  const unknown = await restoreJobDirs(home, name, ["20251202T000000Z-other1"])
  assert.deepEqual(unknown.restored, [])
  assert.deepEqual(unknown.skipped, [`20251202T000000Z-other1: not in ${name}`])
  await assert.rejects(() => restoreJobDirs(home, "../escape.tar.gz"), /not a job archive name/)
  await assert.rejects(() => restoreJobDirs(home, "20260101T000000Z-9.tar.gz"), /no job archive at/)
})

test("archiving only takes pre-ledger history, never a recorded or a fresh job", async () => {
  const home = makeHome()
  const kept = makeJobDir(home, "20260101T000000Z-keepdb", "0123456789", 30 * DAY_MS)
  const unrecorded = makeJobDir(home, "20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  const fresh = makeJobDir(home, "20260103T000000Z-fresh1", "cdefgh", 60 * 60_000)

  const result = await archiveJobDirs(home, [
    "20260101T000000Z-keepdb",
    "20260102T000000Z-orphan",
    "20260103T000000Z-fresh1",
  ])
  assert.deepEqual(result.archived, [])
  assert.equal(result.archive, null, "nothing qualified, so nothing was packed")
  const reasons = new Map(result.skipped.map((entry) => [entry.split(":")[0], entry]))
  assert.match(String(reasons.get("20260101T000000Z-keepdb")), /still in the jobs table/)
  assert.match(String(reasons.get("20260102T000000Z-orphan")), /review it by hand/)
  assert.match(String(reasons.get("20260103T000000Z-fresh1")), /less than 7 days/)
  assert.equal(existsSync(kept), true)
  assert.equal(existsSync(unrecorded), true)
  assert.equal(existsSync(fresh), true)
  assert.equal(existsSync(path.join(home, "jobs-archive")), false, "no empty archive dir is left behind")
})

test("an archive that does not list every entry never deletes the directory", async () => {
  const home = makeHome()
  const dir = makeJobDir(home, "20251202T000000Z-odd001", "log", 30 * DAY_MS)
  const stub = mkdtempSync(path.join(tmpdir(), "ctrl-orphans-tar-"))
  scratch.push(stub)
  const script = path.join(stub, "tar")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'case "$1" in',
      '  -czf) : > "$2" ;;',
      '  -tzf) printf "%s\\n" "20251202T000000Z-odd001/" ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)
  const saved = process.env.PATH

  process.env.PATH = `${stub}:${saved ?? ""}`
  try {
    const result = await archiveJobDirs(home, ["20251202T000000Z-odd001"])
    assert.deepEqual(result.archived, [])
    assert.equal(result.archive, null, "an archive that does not verify is thrown away")
    assert.match(String(result.skipped[0]), /archive did not verify \(1 of 2 entries\)/)
  } finally {
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
  }
  assert.equal(existsSync(dir), true)
  assert.deepEqual(readdirSync(path.join(home, "jobs-archive")), [], "no half verified archive is left behind")
})

test("when tar cannot run at all nothing is deleted", async () => {
  const home = makeHome()
  const dir = makeJobDir(home, "20251203T000000Z-notar1", "log", 30 * DAY_MS)
  const saved = process.env.PATH
  process.env.PATH = "/nonexistent-ctrl-test"
  try {
    const result = await archiveJobDirs(home, ["20251203T000000Z-notar1"])
    assert.deepEqual(result.archived, [])
    assert.equal(result.archive, null)
    assert.match(String(result.skipped[0]), /archiving failed/)
  } finally {
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
  }
  assert.equal(existsSync(dir), true)
})
