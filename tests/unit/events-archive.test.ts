import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { closeStore, createSession, openSession, resolvePaths, storeFile } from "../../src/engine/log.ts"
import { createMemoryIndex, type MemoryIndex } from "../../src/memory/index.ts"
import { memoryDbPath } from "../../src/memory/db.ts"
import {
  EVENTS_ARCHIVE_DIR,
  archiveFileName,
  eventsArchiveDir,
  listEventsArchives,
  memoryArchiveWatermark,
  planArchiveCut,
  readEventsArchive,
  resolveEventsArchivePolicy,
  searchArchivedEvents,
} from "../../src/memory/events-archive.ts"
import {
  applyEventsArchive,
  planEventsArchive,
  restoreEvents,
  searchWithArchives,
} from "../../src/memory/events-archive-store.ts"
import { parseArchiveArgs } from "../../src/tools/archive-events.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const LOG_ID = "main"
const dirs: string[] = []

process.on("exit", () => {
  closeStore()
})

function tempHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-events-archive-"))
  dirs.push(home)
  return home
}

function cleanup(): void {
  closeStore()
  for (const dir of dirs.splice(0)) rmTreeSync(dir)
}

function storeFileOf(home: string): string {
  return storeFile(resolvePaths(home))
}

function seed(rows: number): { home: string; total: number } {
  const home = tempHome()
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  for (let index = 0; index < rows; index += 1) session.appendUserMessage(`note alpha-${index} ${"y".repeat(40)}`)
  return { home, total: countEvents(storeFileOf(home)) }
}

function indexed(home: string): MemoryIndex {
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "sessions", LOG_ID, "events.jsonl") })
  index.importEvents()
  return index
}

function countRows(file: string, table: string, where = ""): number {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const suffix = where === "" ? "" : ` WHERE ${where}`
    return Number(db.prepare(`SELECT count(*) AS n FROM ${table}${suffix}`).get()?.n ?? -1)
  } catch {
    return -1
  } finally {
    db.close()
  }
}

function countEvents(file: string): number {
  return countRows(file, "events", "seq >= 0")
}

function ftsBytes(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return Number(db.prepare("SELECT sum(pgsize) AS n FROM dbstat WHERE name = 'events_fts_data'").get()?.n ?? -1)
  } finally {
    db.close()
  }
}

function readWatermark(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return memoryArchiveWatermark(db)
  } finally {
    db.close()
  }
}

function sql(file: string, statement: string): void {
  const db = new DatabaseSync(file)
  try {
    db.exec(statement)
  } finally {
    db.close()
  }
}

function textOf(event: { dataJson: string }): string {
  const parsed: unknown = JSON.parse(event.dataJson)
  const text = (parsed as { text?: unknown }).text
  return typeof text === "string" ? text : ""
}

test("the policy keeps the newest rows, then 90 days, and takes the stricter of the two", () => {
  const now = new Date("2026-06-01T00:00:00.000Z")
  const fresh = Array.from({ length: 12 }, (_, index) => ({ seq: index, ts: "2026-05-31T00:00:00.000Z" }))
  const byCount = planArchiveCut(fresh, resolveEventsArchivePolicy({ keepRows: 5, keepDays: 90, now }))
  assert.equal(byCount.seqTo, 6)
  assert.equal(byCount.rows, 7)
  assert.equal(byCount.byCount, 7)
  assert.equal(byCount.byAge, 0)
  assert.match(byCount.reason, /newest 5/)

  const old = Array.from({ length: 12 }, (_, index) => ({ seq: index, ts: "2026-01-01T00:00:00.000Z" }))
  const byAge = planArchiveCut(old, resolveEventsArchivePolicy({ keepRows: 50, keepDays: 90, now }))
  assert.equal(byAge.byAge, 12)
  assert.equal(byAge.rows, 12, "all twelve rows are older than the window and none is held back by the row cap")
  assert.equal(byAge.seqTo, 11)

  const both = planArchiveCut(old, resolveEventsArchivePolicy({ keepRows: 5, keepDays: 90, now }))
  assert.equal(both.rows, 12, "the stricter bound wins, never the looser one")
  assert.match(both.reason, /older than 90 days and 7 rows beyond the newest 5/)

  const none = planArchiveCut(fresh, resolveEventsArchivePolicy({ keepRows: 100, keepDays: 90, now }))
  assert.equal(none.seqTo, -1)
  assert.equal(none.rows, 0)
  assert.match(none.reason, /keeps every row/)

  assert.deepEqual(planArchiveCut([], resolveEventsArchivePolicy({})), {
    seqFrom: 0,
    seqTo: -1,
    rows: 0,
    byAge: 0,
    byCount: 0,
    reason: "nothing to archive",
  })
})

test("a row with no usable timestamp is never archived on age alone", () => {
  const points = [
    { seq: 0, ts: "" },
    { seq: 1, ts: "not a date" },
  ]
  const cut = planArchiveCut(
    points,
    resolveEventsArchivePolicy({ keepRows: 10, keepDays: 1, now: new Date("2030-01-01T00:00:00.000Z") }),
  )
  assert.equal(cut.byAge, 0)
  assert.equal(cut.seqTo, -1)
})

test("archiving moves the prefix out of both databases and keeps every field in a verified file", () => {
  const { home, total } = seed(12)
  const memoryFile = memoryDbPath(home)
  indexed(home).close()
  const chunksBefore = countRows(memoryFile, "event_chunks")
  const ftsBefore = countRows(memoryFile, "events_fts")
  assert.ok(chunksBefore > 0 && ftsBefore === chunksBefore)

  const report = applyEventsArchive({ agentHome: home, policy: { keepRows: 5 } })
  assert.equal(report.ok, true, report.error)
  assert.equal(report.dryRun, false)
  assert.equal(report.events, total - 5)
  assert.equal(report.cut.seqTo, total - 6)
  assert.ok(report.bytes > 0)
  assert.match(report.checksum, /^[0-9a-f]{64}$/)

  const archive = readEventsArchive(home, archiveFileName(report.cut.seqFrom, report.cut.seqTo))
  assert.equal(archive.events.length, total - 5)
  assert.deepEqual(
    archive.events.map((event) => event.seq),
    Array.from({ length: total - 5 }, (_, index) => index),
  )
  assert.ok(archive.events.every((event) => event.id !== "" && event.ts !== "" && event.sessionId === LOG_ID))
  const alpha = archive.events.filter((event) => textOf(event).startsWith("note alpha-0"))
  assert.equal(alpha.length, 1)
  assert.equal(archive.manifest.rows, total - 5)
  assert.equal(archive.manifest.chunks, archive.chunks.length)
  assert.match(archive.manifest.restore, /--restore/)
  assert.equal(archive.manifest.policy.reason.includes("newest 5"), true)
  assert.equal(archive.manifest.bytes > 0, true)
  assert.equal(statSync(path.join(home, archive.manifest.archivePath)).size, archive.manifest.fileBytes)

  assert.equal(countEvents(storeFileOf(home)), 5)
  assert.equal(countEvents(memoryFile), 5)
  assert.equal(countRows(memoryFile, "event_chunks"), chunksBefore - report.chunks)
  assert.equal(countRows(memoryFile, "events_fts"), ftsBefore - report.chunks)
  assert.equal(readWatermark(memoryFile), total - 6)
  cleanup()
})

test("archiving merges the dropped index pages instead of leaving them inside the trigram index", () => {
  const home = tempHome()
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  for (let index = 0; index < 400; index += 1) session.appendUserMessage(`note alpha-${index} ${"y".repeat(400)}`)
  indexed(home).close()
  const memoryFile = memoryDbPath(home)
  const before = ftsBytes(memoryFile)
  const report = applyEventsArchive({ agentHome: home, policy: { keepRows: 5 } })
  assert.equal(report.ok, true, report.error)
  assert.ok(report.ftRows > 0)
  const after = ftsBytes(memoryFile)
  assert.ok(before > 0 && after > 0)
  assert.ok(after * 4 < before, `the dropped chunks must not linger in the index: ${before} -> ${after}`)
  cleanup()
})

test("a dry run reports the same numbers and writes nothing", () => {
  const { home, total } = seed(9)
  indexed(home).close()
  const planned = planEventsArchive({ agentHome: home, policy: { keepRows: 4 } })
  assert.equal(planned.report.dryRun, true)
  assert.equal(planned.report.events, total - 4)
  assert.equal(planned.report.storeRows, total - 4)
  assert.equal(planned.report.memoryRows, total - 4)
  assert.equal(planned.report.ftRows, planned.report.chunks)
  assert.ok(planned.report.fileBytes > 0)
  assert.equal(existsSync(eventsArchiveDir(home)), false)
  assert.equal(countEvents(memoryDbPath(home)), total)
  assert.equal(readWatermark(memoryDbPath(home)), -1)
  cleanup()
})

test("a failed write leaves both tables exactly where they were", () => {
  const { home, total } = seed(8)
  indexed(home).close()
  writeFileSync(eventsArchiveDir(home), "not a directory")
  const report = applyEventsArchive({ agentHome: home, policy: { keepRows: 2 } })
  assert.equal(report.ok, false)
  assert.notEqual(report.error, "")
  assert.equal(countEvents(memoryDbPath(home)), total)
  assert.equal(countEvents(storeFileOf(home)), total)
  assert.equal(readWatermark(memoryDbPath(home)), -1)
  cleanup()
})

test("search_context still reaches what the archive holds", () => {
  const { home } = seed(12)
  indexed(home).close()
  const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 3 } })
  assert.equal(applied.ok, true, applied.error)

  const archive = readEventsArchive(home, archiveFileName(applied.cut.seqFrom, applied.cut.seqTo))
  const alphaZero = archive.events.find((event) => textOf(event).startsWith("note alpha-0"))
  assert.ok(alphaZero !== undefined)

  const index = indexed(home)
  try {
    assert.deepEqual(index.search("alpha-0"), [], "the hot tier no longer holds the archived row")
    const merged = searchWithArchives(index, "alpha-0")
    assert.equal(merged.length, 1)
    assert.equal(merged[0]?.seq, alphaZero.seq)
    assert.equal(merged[0]?.type, "user_message")
    assert.match(merged[0]?.body ?? "", /alpha-0/)
    assert.deepEqual(searchArchivedEvents(home, "alpha-0").map((hit) => hit.seq), [alphaZero.seq])
    assert.deepEqual(searchArchivedEvents(home, "alpha-11"), [], "the newest rows never leave the hot tier")
    assert.equal(searchWithArchives(index, "alpha-11")[0]?.seq, applied.cut.seqTo + 3)
    assert.equal(searchWithArchives(index, "alpha-0", { beforeSeq: 0 }).length, 0, "a paging cursor keeps it out")
  } finally {
    index.close()
  }
  cleanup()
})

test("a fresh process re-imports nothing that was archived", () => {
  const { home, total } = seed(10)
  indexed(home).close()
  const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 4 } })
  assert.equal(applied.ok, true, applied.error)
  const kept = total - applied.events
  assert.equal(countEvents(memoryDbPath(home)), kept)

  indexed(home).close()
  assert.equal(countEvents(memoryDbPath(home)), kept, "the import walks the whole log and still honours the cut")
  assert.equal(countRows(memoryDbPath(home), "events_fts"), kept)
  assert.equal(readWatermark(memoryDbPath(home)), applied.cut.seqTo)
  cleanup()
})

test("a store rebuild does not resurrect archived rows", () => {
  const { home } = seed(10)
  indexed(home).close()
  const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 4 } })
  assert.equal(applied.ok, true, applied.error)
  sql(storeFileOf(home), "DELETE FROM store_state WHERE key = 'manifest'")
  closeStore()
  const reopened = openSession(LOG_ID, { home })
  assert.deepEqual(
    reopened.events().map((event) => event.seq),
    [applied.cut.seqTo + 1, applied.cut.seqTo + 2, applied.cut.seqTo + 3, applied.cut.seqTo + 4],
  )
  assert.equal(countEvents(storeFileOf(home)), 4)
  cleanup()
})

test("restore puts every archived row back into both tiers", () => {
  const { home, total } = seed(12)
  indexed(home).close()
  const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 5 } })
  assert.equal(applied.ok, true, applied.error)
  const name = archiveFileName(applied.cut.seqFrom, applied.cut.seqTo)

  const restored = restoreEvents(home, name)
  assert.equal(restored.ok, true, restored.error)
  assert.equal(restored.events, applied.events)
  assert.equal(restored.watermark, applied.cut.seqFrom - 1)
  assert.equal(countEvents(storeFileOf(home)), total)
  assert.equal(countEvents(memoryDbPath(home)), total)
  assert.equal(countRows(memoryDbPath(home), "event_chunks"), countRows(memoryDbPath(home), "events_fts"))
  const index = indexed(home)
  try {
    assert.equal(index.search("alpha-0").length, 1, "the restored row is searchable again")
  } finally {
    index.close()
  }

  closeStore()
  const events = openSession(LOG_ID, { home }).events()
  assert.equal(events.length, total)
  assert.equal(events.some((event) => String((event.data as { text?: unknown }).text ?? "").startsWith("note alpha-0")), true)
  cleanup()
})

test("a tampered archive is refused instead of half-applied", () => {
  const { home } = seed(8)
  indexed(home).close()
  const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 3 } })
  assert.equal(applied.ok, true, applied.error)
  const kept = countEvents(memoryDbPath(home))
  const name = archiveFileName(applied.cut.seqFrom, applied.cut.seqTo)
  const file = path.join(eventsArchiveDir(home), name)
  writeFileSync(file, gzipSync(Buffer.from(`${gunzipSync(readFileSync(file)).toString("utf8")}{"kind":"event"}\n`)))

  assert.throws(() => readEventsArchive(home, name), /checksum mismatch/)
  const restored = restoreEvents(home, name)
  assert.equal(restored.ok, false)
  assert.match(restored.error, /checksum mismatch/)
  assert.equal(countEvents(memoryDbPath(home)), kept, "a bad archive never touches the hot tier")
  assert.equal(countEvents(storeFileOf(home)), kept)
  cleanup()
})

test("archives are listed newest first with a manifest each", () => {
  const { home } = seed(8)
  indexed(home).close()
  const first = applyEventsArchive({ agentHome: home, policy: { keepRows: 5 } })
  const second = applyEventsArchive({ agentHome: home, policy: { keepRows: 2 } })
  assert.equal(first.ok && second.ok, true)
  assert.notEqual(second.archivePath, first.archivePath)
  const listed = listEventsArchives(home)
  assert.equal(listed.length, 2)
  assert.deepEqual(listed.map((entry) => entry.archivePath), [second.archivePath, first.archivePath])
  for (const entry of listed) {
    assert.ok(statSync(path.join(home, entry.archivePath)).size > 0)
    assert.ok(existsSync(path.join(home, entry.manifestPath)))
  }
  cleanup()
})

test("the archiver only runs when asked, never from a tick or a boot path", () => {
  const offenders: string[] = []
  const allowed = new Set([path.join("src", "tools", "archive-events.ts"), path.join("src", "memory", "events-archive-store.ts")])
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.name.endsWith(".ts")) continue
      const rel = path.relative(repoRoot, full)
      if (allowed.has(rel)) continue
      if (readFileSync(full, "utf8").includes("applyEventsArchive(")) offenders.push(rel)
    }
  }
  walk(path.join(repoRoot, "src"))
  assert.deepEqual(offenders, [], "only the manual tool may move rows out of the tables")
})

test("the command line defaults to a dry run and can point at one agent", () => {
  assert.equal(parseArchiveArgs(["--agent", "scout"]).apply, false)
  assert.match(parseArchiveArgs(["--agent", "scout"]).home, /\.ctrl\/agents\/scout$/)
  assert.equal(parseArchiveArgs(["--agent", "scout", "--apply"]).apply, true)
  const tuned = parseArchiveArgs(["--home", "/tmp/x", "--keep-rows", "40", "--keep-days", "7"])
  assert.equal(tuned.keepRows, 40)
  assert.equal(tuned.keepDays, 7)
  assert.equal(parseArchiveArgs(["--keep-rows", "abc"]).keepRows, 20_000)
  assert.equal(parseArchiveArgs(["--restore", "0000000000-0000000009.jsonl.gz"]).restore, "0000000000-0000000009.jsonl.gz")
  assert.equal(parseArchiveArgs(["--list"]).list, true)
})

test("the archive directory sits inside the agent home", () => {
  assert.equal(eventsArchiveDir("/tmp/agent"), path.join("/tmp/agent", EVENTS_ARCHIVE_DIR))
  assert.equal(archiveFileName(0, 9), "0000000000-0000000009.jsonl.gz")
})
