import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"

process.env.CTRL_EVENTS_INCREMENTAL = "0"

const {
  __setEventsIncrementalForTests,
  closeStore,
  createSession,
  eventsIncrementalEnabled,
  openSession,
} = await import("../../src/engine/log.ts")
const {
  __resetSlowOpForTests,
  __setSlowThresholdForTests,
  flushSlowOps,
  setSlowOpEnabled,
  setSlowOpSink,
} = await import("../../src/shared/slow-op.ts")
import type { Session } from "../../src/engine/log.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import { rmTree } from "../support/scratch.ts"

const LOG_ID = "main"
const dirs: string[] = []
const captured: string[] = []

after(async () => {
  closeStore()
  for (const dir of dirs) await rmTree(dir)
})

function parseMeta(line: string | undefined): Record<string, string> {
  const meta: Record<string, string> = {}
  if (line === undefined) return meta
  const at = line.indexOf("ms ")
  if (at < 0) return meta
  for (const part of line.slice(at + 3).split(" ")) {
    const split = part.indexOf("=")
    if (split > 0) meta[part.slice(0, split)] = part.slice(split + 1)
  }
  return meta
}

function capture<T>(fn: () => T): { result: T; meta: Record<string, string>; reads: number } {
  __resetSlowOpForTests()
  captured.length = 0
  setSlowOpSink((line) => captured.push(line))
  __setSlowThresholdForTests(0)
  setSlowOpEnabled(true)
  try {
    const result = fn()
    flushSlowOps()
    const lines = captured.filter(
      (line) => line.startsWith("slow: events.read ") || line.startsWith("slow: events.read.incr "),
    )
    return { result, meta: parseMeta(lines.at(-1)), reads: lines.length }
  } finally {
    __resetSlowOpForTests()
  }
}

function bulky(label: string): string {
  return `${label} ${"z".repeat(1200)}`
}

async function seeded(): Promise<{ home: string; session: Session }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-events-off-"))
  dirs.push(home)
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  for (let index = 0; index < 320; index++) session.appendUserMessage(bulky(`seed-${index}`))
  return { home, session }
}

function cold(home: string): SessionEvent[] {
  closeStore()
  return openSession(LOG_ID, { home }).events()
}

test("the CTRL_EVENTS_INCREMENTAL=0 switch is read at load so the first read is a whole-table read", async () => {
  assert.equal(eventsIncrementalEnabled(), false)
  const { session } = await seeded()
  const first = capture(() => session.events())
  assert.equal(first.reads, 1)
  assert.equal(first.meta.cache, "miss")
  assert.equal(first.meta.afterSeq, "none")
  assert.equal(first.meta.rows, "321")
})

test("the switch off re-reads every row after an append while returning the same events", async () => {
  const { home, session } = await seeded()
  const warm = capture(() => session.events()).result
  session.appendUserMessage(bulky("after-the-warmup"))
  const forced = capture(() => session.events())
  assert.equal(forced.meta.cache, "miss", "no incremental statement is built while the switch is off")
  assert.equal(forced.meta.afterSeq, "none")
  assert.equal(forced.meta.rows, String(warm.length + 1), "every row is selected again")
  assert.equal(forced.result.length, warm.length + 1)
  assert.notEqual(forced.result[0], warm[0], "the rows are parsed again instead of being reused")

  __setEventsIncrementalForTests(true)
  try {
    session.appendUserMessage(bulky("after-the-switch"))
    const grown = capture(() => session.events())
    assert.equal(grown.meta.cache, "grow")
    assert.equal(grown.meta.rows, "1", "the same session reads a single row once the switch is on")
    assert.equal(grown.result[0], forced.result[0], "the earlier rows are reused")
    assert.deepStrictEqual(grown.result.slice(0, forced.result.length), forced.result)
    assert.deepStrictEqual(grown.result, cold(home))
  } finally {
    __setEventsIncrementalForTests(false)
  }
})
