import assert from "node:assert/strict"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { rmTreeSync } from "../support/scratch.ts"

const require = createRequire(import.meta.url)
const fs: typeof import("node:fs") = require("node:fs")

let wholeReads = 0
let rangeReads = 0
let rangeBytes = 0
const readRaw = fs.readFileSync
const readBytes = fs.readSync
fs.readFileSync = ((...args: Parameters<typeof readRaw>) => {
  wholeReads += 1
  return readRaw(...args)
}) as typeof fs.readFileSync
fs.readSync = ((fd, buffer, offset, length, position) => {
  rangeReads += 1
  rangeBytes += length
  return readBytes(fd, buffer, offset, length, position)
}) as typeof fs.readSync
syncBuiltinESMExports()

const log = await import("../../src/engine/log.ts")
const { appendRecord, physicalLineCount, readRecords, readRecordsWithStats } = log

const dirs: string[] = []

after(() => {
  for (const dir of dirs) rmTreeSync(dir)
})

function tempLog(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "ctrl-log-incremental-"))
  dirs.push(dir)
  return path.join(dir, "events.jsonl")
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function manualLineCount(file: string): number {
  return readRaw(file, "utf8").split("\n").filter((entry) => entry.trim() !== "").length
}

function reset(): void {
  wholeReads = 0
  rangeReads = 0
  rangeBytes = 0
}

test("a cold read parses every line", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }) + line({ id: "b" }))
  reset()
  const stats = readRecordsWithStats(file)
  assert.deepEqual(stats.records, [{ id: "a" }, { id: "b" }])
  assert.equal(stats.skipped, 0)
  assert.equal(stats.repaired, false)
  assert.equal(stats.bytes, fs.statSync(file).size)
  assert.equal(wholeReads, 1, "the first read reads the whole file")
})

test("an append reads only the appended bytes", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }) + line({ id: "b" }))
  const before = readRecordsWithStats(file).records
  const bytesBefore = fs.statSync(file).size
  fs.appendFileSync(file, line({ id: "c" }))
  const appended = fs.statSync(file).size - bytesBefore

  reset()
  const stats = readRecordsWithStats(file)
  assert.equal(wholeReads, 0, "an append never re-reads the whole file")
  assert.equal(rangeReads, 1, "the append reads one range")
  assert.equal(rangeBytes, appended, "the range is exactly the new bytes")
  assert.deepEqual(stats.records.map((record: any) => record.id), ["a", "b", "c"])
  assert.equal(stats.skipped, 0)
  assert.equal(stats.records[0], before[0], "the records in front of the append are reused, not parsed again")
})

test("repeated appends keep reading only the new bytes", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "r0" }))
  readRecordsWithStats(file)
  for (let index = 1; index <= 5; index++) {
    fs.appendFileSync(file, line({ id: `r${index}` }))
    reset()
    const stats = readRecordsWithStats(file)
    assert.equal(wholeReads, 0, "append never falls back to a whole read")
    assert.equal(rangeBytes, Buffer.byteLength(line({ id: `r${index}` })))
    assert.equal(stats.records.length, index + 1)
  }
  assert.equal(physicalLineCount(file), 6)
})

test("an unchanged file is answered from the cache with no read at all", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }) + line({ id: "b" }))
  const first = readRecordsWithStats(file)
  reset()
  const second = readRecordsWithStats(file)
  assert.deepEqual(second, first)
  assert.equal(wholeReads, 0)
  assert.equal(rangeReads, 0)
  assert.notEqual(second.records, first.records, "each call hands out its own array")
})

test("a caller that mutates the result cannot poison the cache", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }) + line({ id: "b" }))
  const handedOut = readRecordsWithStats(file).records
  handedOut.reverse()
  handedOut.push({ id: "injected" })
  assert.deepEqual(readRecords(file), [{ id: "a" }, { id: "b" }])
  assert.deepEqual(readRecords(file), [{ id: "a" }, { id: "b" }])
})

test("two logs with the same file name stay separate in the cache", () => {
  const first = tempLog()
  const second = tempLog()
  assert.equal(path.basename(first), path.basename(second))
  fs.writeFileSync(first, line({ id: "first" }))
  fs.writeFileSync(second, line({ id: "second" }) + line({ id: "second-2" }))
  assert.deepEqual(readRecords(first), [{ id: "first" }])
  assert.deepEqual(readRecords(second), [{ id: "second" }, { id: "second-2" }])
  fs.appendFileSync(first, line({ id: "first-2" }))
  assert.deepEqual(readRecords(first), [{ id: "first" }, { id: "first-2" }])
  assert.deepEqual(readRecords(second), [{ id: "second" }, { id: "second-2" }])
  assert.equal(physicalLineCount(first), 2)
  assert.equal(physicalLineCount(second), 2)
})

test("an append terminates a torn line instead of gluing onto it", () => {
  const file = tempLog()
  const good = line({ id: "good" })
  fs.writeFileSync(file, `${good}{"id":"torn","data":`)
  assert.deepEqual(readRecords(file), [{ id: "good" }])

  appendRecord(file, { id: "new" })
  const stats = readRecordsWithStats(file)
  assert.deepEqual(stats.records, [{ id: "good" }, { id: "new" }], "the new record survives")
  assert.equal(stats.skipped, 1, "the torn line is kept and counted, not deleted")
  assert.equal(stats.repaired, false)
  assert.equal(readRaw(file, "utf8"), `${good}{"id":"torn","data":\n${line({ id: "new" })}`)
  assert.equal(physicalLineCount(file), 3)

  appendRecord(file, { id: "second" })
  assert.equal(readRaw(file, "utf8").includes("\n\n"), false, "a terminated file gets no extra newline")
  assert.deepEqual(readRecords(file), [{ id: "good" }, { id: "new" }, { id: "second" }])
})

test("an unterminated last line is left for the next read", () => {
  const file = tempLog()
  const head = line({ id: "a" })
  fs.writeFileSync(file, `${head}{"id":"b","num":`)
  const first = readRecordsWithStats(file)
  assert.deepEqual(first.records, [{ id: "a" }])
  assert.equal(first.skipped, 0)
  assert.equal(first.repaired, false)
  assert.equal(readRaw(file, "utf8"), `${head}{"id":"b","num":`, "the half written line is never rewritten")
  assert.equal(physicalLineCount(file), 1)

  fs.appendFileSync(file, "2}\n")
  const second = readRecordsWithStats(file)
  assert.deepEqual(second.records, [{ id: "a" }, { id: "b", num: 2 }])
  assert.equal(second.skipped, 0)
  assert.equal(physicalLineCount(file), 2)
})

test("a cold read leaves a half written tail and the junk before it alone", () => {
  const file = tempLog()
  const body = `${line({ id: "a" })}not json\n{"id":"b"`
  fs.writeFileSync(file, body)
  const stats = readRecordsWithStats(file)
  assert.deepEqual(stats.records, [{ id: "a" }])
  assert.equal(stats.skipped, 1)
  assert.equal(stats.repaired, false)
  assert.equal(readRaw(file, "utf8"), body, "nothing is rewritten while a line is half written")
})

test("a half written tail protects the corrupt lines before it", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }))
  readRecordsWithStats(file)

  fs.appendFileSync(file, `not json\n{"id":"b"`)
  const open = readRecordsWithStats(file)
  assert.deepEqual(open.records, [{ id: "a" }])
  assert.equal(open.skipped, 1, "the corrupt line stays in the file and is counted")
  assert.equal(open.repaired, false)
  assert.equal(readRaw(file, "utf8"), `${line({ id: "a" })}not json\n{"id":"b"`)
  assert.equal(physicalLineCount(file), 2)

  fs.appendFileSync(file, `,"ok":true}\n`)
  const closed = readRecordsWithStats(file)
  assert.deepEqual(closed.records, [{ id: "a" }, { id: "b", ok: true }])
  assert.equal(closed.skipped, 1)
  assert.equal(closed.repaired, false)
  assert.equal(physicalLineCount(file), 3)
})

test("a truncated file drops the records that are gone", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }) + line({ id: "b" }) + line({ id: "c" }))
  assert.equal(readRecordsWithStats(file).records.length, 3)

  fs.writeFileSync(file, line({ id: "z" }))
  const shrunk = readRecordsWithStats(file)
  assert.deepEqual(shrunk.records, [{ id: "z" }])
  assert.equal(shrunk.skipped, 0)
  assert.equal(shrunk.bytes, fs.statSync(file).size)

  fs.writeFileSync(file, "")
  const empty = readRecordsWithStats(file)
  assert.deepEqual(empty.records, [])
  assert.equal(empty.bytes, 0)
  assert.equal(physicalLineCount(file), 0)
})

test("an in-place rewrite with the same size is re-read", () => {
  const file = tempLog()
  const before = JSON.stringify({ id: "aa" })
  const after = JSON.stringify({ id: "bb" })
  assert.equal(before.length, after.length)

  fs.writeFileSync(file, `${before}\n`)
  assert.deepEqual(readRecordsWithStats(file).records, [{ id: "aa" }])

  fs.writeFileSync(file, `${after}\n`)
  fs.utimesSync(file, new Date(1_600_000_000), new Date(1_600_000_000))
  const rewritten = readRecordsWithStats(file)
  assert.deepEqual(rewritten.records, [{ id: "bb" }])
  assert.equal(rewritten.repaired, false)
})

test("a file replaced through a rename is re-read from scratch", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }))
  assert.deepEqual(readRecordsWithStats(file).records, [{ id: "a" }])

  const replacement = `${file}.swap`
  fs.writeFileSync(replacement, line({ id: "x" }) + line({ id: "y" }))
  fs.renameSync(replacement, file)
  assert.deepEqual(readRecordsWithStats(file).records, [{ id: "x" }, { id: "y" }])
})

test("bad lines before a good line are skipped and a bad tail is repaired", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }))
  readRecordsWithStats(file)

  fs.appendFileSync(file, `not json\n${line({ id: "b" })}`)
  const middle = readRecordsWithStats(file)
  assert.deepEqual(middle.records, [{ id: "a" }, { id: "b" }])
  assert.equal(middle.skipped, 1)
  assert.equal(middle.repaired, false)
  assert.equal(physicalLineCount(file), 3)

  fs.appendFileSync(file, "junk\n")
  const tail = readRecordsWithStats(file)
  assert.deepEqual(tail.records, [{ id: "a" }, { id: "b" }])
  assert.equal(tail.skipped, 1)
  assert.equal(tail.repaired, true, "a corrupt trailing line is repaired away")
  assert.equal(readRaw(file, "utf8"), `${line({ id: "a" })}not json\n${line({ id: "b" })}`)
  assert.equal(physicalLineCount(file), 3)

  const settled = readRecordsWithStats(file)
  assert.equal(settled.repaired, false, "the repair is reported once")
  assert.equal(settled.skipped, 1)
  assert.deepEqual(settled.records, [{ id: "a" }, { id: "b" }])
})

test("skipped grows with every corrupt line that stays in the file", () => {
  const file = tempLog()
  fs.writeFileSync(file, line({ id: "a" }))
  readRecordsWithStats(file)
  for (let index = 0; index < 3; index++) {
    fs.appendFileSync(file, `broken ${index}\n${line({ id: `b${index}` })}`)
    const stats = readRecordsWithStats(file)
    assert.equal(stats.skipped, index + 1)
    assert.equal(stats.repaired, false)
    assert.equal(stats.records.length, index + 2)
  }
  assert.equal(physicalLineCount(file), manualLineCount(file))
})

test("physicalLineCount matches the lines on disk after appends", () => {
  const file = tempLog()
  fs.writeFileSync(file, "")
  assert.equal(physicalLineCount(file), 0)
  for (let index = 0; index < 5; index++) {
    fs.appendFileSync(file, line({ id: `r${index}` }))
    assert.equal(physicalLineCount(file), index + 1)
    assert.equal(physicalLineCount(file), manualLineCount(file))
  }
  fs.appendFileSync(file, `{"id":"torn"`)
  assert.equal(physicalLineCount(file), 5, "an unterminated fragment is not a line yet")
  fs.appendFileSync(file, `,"ok":true}\n`)
  assert.equal(physicalLineCount(file), 6)
  assert.equal(physicalLineCount(file), manualLineCount(file))
})

test("empty, single line and unterminated logs are read without throwing", () => {
  const empty = tempLog()
  fs.writeFileSync(empty, "")
  assert.deepEqual(readRecordsWithStats(empty), { records: [], repaired: false, skipped: 0, bytes: 0 })
  assert.equal(physicalLineCount(empty), 0)

  const single = tempLog()
  fs.writeFileSync(single, line({ id: "only" }))
  assert.deepEqual(readRecordsWithStats(single).records, [{ id: "only" }])

  const unterminated = tempLog()
  fs.writeFileSync(unterminated, JSON.stringify({ id: "no newline" }))
  const stats = readRecordsWithStats(unterminated)
  assert.deepEqual(stats.records, [{ id: "no newline" }])
  assert.equal(stats.skipped, 0)
  assert.equal(physicalLineCount(unterminated), 1)

  const blank = tempLog()
  fs.writeFileSync(blank, "\n \n\n")
  assert.deepEqual(readRecordsWithStats(blank).records, [])
  assert.equal(physicalLineCount(blank), 0)
})

test("a missing file reads as empty and survives being created later", () => {
  const file = path.join(fs.mkdtempSync(path.join(tmpdir(), "ctrl-log-incremental-")), "events.jsonl")
  dirs.push(path.dirname(file))
  assert.deepEqual(readRecordsWithStats(file), { records: [], repaired: false, skipped: 0, bytes: 0 })
  assert.equal(physicalLineCount(file), 0)
  fs.writeFileSync(file, line({ id: "late" }))
  assert.deepEqual(readRecordsWithStats(file).records, [{ id: "late" }])
})
