import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { rmTreeSync } from "../support/scratch.ts"

const require = createRequire(import.meta.url)
const fs: typeof import("node:fs") = require("node:fs")

let scans = 0
let stats = 0
let writes = 0
const patched: Record<string, unknown> = fs
const readdir = fs.readdirSync
const stat = fs.statSync
const write = fs.writeFileSync
patched.readdirSync = ((...args: Parameters<typeof readdir>) => {
  scans += 1
  return readdir(...args)
}) as typeof fs.readdirSync
patched.statSync = ((...args: Parameters<typeof stat>) => {
  stats += 1
  return stat(...args)
}) as typeof fs.statSync
patched.writeFileSync = ((...args: Parameters<typeof write>) => {
  const file = String(args[0])
  if (file.endsWith("meta.json")) writes += 1
  return write(...args)
}) as typeof fs.writeFileSync

const log = await import("../../src/engine/log.ts")
const { closeStore, createSession, listSessions, openSession, resolvePaths } = log

const dirs: string[] = []

after(() => {
  closeStore()
  patched.readdirSync = readdir
  patched.statSync = stat
  patched.writeFileSync = write
  for (const dir of dirs) rmTreeSync(dir)
})

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "ctrl-log-hot-"))
  dirs.push(dir)
  return dir
}

function reset(): void {
  scans = 0
  stats = 0
  writes = 0
}

function appendCost(sessions: number): { scans: number; stats: number } {
  const home = tempHome()
  for (let index = 0; index < sessions; index += 1) {
    createSession({ sessionId: `s${index}`, home, cwd: "/w", model: "m/one" })
  }
  const session = openSession("s0", { home })
  session.appendUserMessage("warm up")
  reset()
  for (let index = 0; index < 20; index += 1) session.appendUserMessage(`cheap ${index}`)
  return { scans, stats }
}

test("an append never rescans the sessions directory, and its cost does not grow with the session count", () => {
  const small = appendCost(4)
  const large = appendCost(40)
  assert.equal(small.scans, 0, "no directory scan per append")
  assert.equal(large.scans, 0)
  assert.ok(small.stats <= 200, `a constant number of stats per append, got ${small.stats}`)
  assert.ok(
    large.stats <= small.stats + 60,
    `10x the sessions must not multiply the append cost (${small.stats} -> ${large.stats})`,
  )
})

test("meta.json is written on a dirty throttle instead of on every append", () => {
  const home = tempHome()
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "m/one" })
  session.meta()
  reset()
  for (let index = 0; index < 25; index += 1) session.appendUserMessage(`burst ${index}`)
  assert.ok(writes <= 2, `25 appends inside one window write meta.json at most twice, got ${writes}`)
  const meta = session.meta()
  const stored = JSON.parse(readFile(resolvePaths(home).metaFile("main")))
  assert.equal(stored.eventCount, meta.eventCount, "an explicit meta() flushes the truth")
  assert.equal(stored.eventCount, session.events().length)
  assert.equal(stored.lastSeq, session.events().at(-1)?.seq)
  assert.equal(meta.model, "m/one")
})

test("listSessions reads, it never rewrites the old sessions' meta.json", () => {
  const home = tempHome()
  for (let index = 0; index < 4; index += 1) {
    const session = createSession({ sessionId: `s${index}`, home, cwd: "/w", model: "m/one" })
    session.appendUserMessage(`hello ${index}`)
    session.meta()
  }
  reset()
  const listed = listSessions({ home })
  assert.equal(listed.length, 4)
  assert.equal(writes, 0, "listing must not touch a single meta.json")
  assert.deepEqual(
    listed.map((meta) => meta.sessionId).sort(),
    ["s0", "s1", "s2", "s3"],
  )
  const target = listed.find((meta) => meta.sessionId === "s2")
  assert.equal(target?.lastSeq, 1, "the incremental counter is the last seq")
  assert.equal(target?.eventCount, 2, "session_created plus one message")
  assert.equal(target?.cwd, "/w")
})

test("the incremental counters survive a reopen of the same log", () => {
  const home = tempHome()
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "m/one" })
  session.appendUserMessage("one")
  session.appendUserMessage("two")
  closeStore()
  const reopened = openSession("main", { home })
  const meta = reopened.meta()
  assert.equal(meta.eventCount, 3)
  assert.equal(meta.lastSeq, 2)
  reopened.appendUserMessage("three")
  assert.equal(reopened.meta().eventCount, 4)
  assert.equal(reopened.meta().lastSeq, 3)
})

function readFile(file: string): string {
  return fs.readFileSync(file, "utf8")
}
