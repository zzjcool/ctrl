import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession, type Session } from "../../src/engine/durable.ts"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { buildHistoryWithStats } from "../../src/engine/sdk-agent.ts"
import { readCompactionPointer, resolvePaths } from "../../src/engine/log.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function newHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-context-window-"))
  dirs.push(dir)
  return dir
}

async function seeded(count: number): Promise<{ home: string; session: Session }> {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  for (let index = 0; index < count; index += 1) session.appendUserMessage(`m${index}`)
  return { home, session }
}

function seqs(events: readonly SessionEvent[]): number[] {
  return events.map((event) => event.seq)
}

test("without a compaction the context is the whole log", async () => {
  const { session } = await seeded(6)
  const context = session.contextEvents()
  assert.equal(context.boundary, 0)
  assert.deepEqual(seqs(context.events), seqs(session.events()))
})

test("a compaction bounds the context to its window and keeps the compaction event", async () => {
  const { session } = await seeded(10)
  const before = session.events()
  const firstKept = before[6]!.seq
  session.appendCompaction({ summary: "SUMMARY", firstKeptSeq: firstKept })
  const context = session.contextEvents()
  assert.equal(context.boundary, firstKept)
  assert.ok(context.events.length < session.events().length, "the context is smaller than the log")
  for (const event of context.events) assert.ok(event.seq >= firstKept, "no event precedes the boundary")
  const compaction = context.events.filter((event) => event.type === "compaction")
  assert.equal(compaction.length, 1, "the compaction event stays so the summary is rendered")
})

test("the session row answers size questions without reading the log", async () => {
  const { session } = await seeded(5)
  const events = session.events()
  assert.equal(session.eventCount(), events.length)
  assert.equal(session.lastSeq(), events.at(-1)?.seq)
  assert.equal(session.lastEventTs(), events.at(-1)?.ts)
})

test("a fresh session object reads the window without replaying the log", async () => {
  const { home, session } = await seeded(10)
  const firstKept = session.events()[6]!.seq
  session.appendCompaction({ summary: "SUMMARY", firstKeptSeq: firstKept })
  const reopened = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const context = reopened.contextEvents()
  assert.equal(context.boundary, firstKept)
  assert.equal(context.read, "window")
  assert.deepEqual(seqs(context.events), seqs(session.contextEvents().events))
})

test("a second read only fetches the rows appended since the first", async () => {
  const { session } = await seeded(10)
  const firstKept = session.events()[6]!.seq
  session.appendCompaction({ summary: "SUMMARY", firstKeptSeq: firstKept })
  const first = session.contextEvents()
  session.appendUserMessage("after")
  const second = session.contextEvents()
  assert.equal(second.read, "incr")
  assert.equal(second.events.length, first.events.length + 1)
  assert.equal(second.events.at(-1)?.type, "user_message")
})

test("the waiting marker never reaches the context", async () => {
  const { session } = await seeded(4)
  const firstKept = session.events()[1]!.seq
  session.appendCompaction({ summary: "SUMMARY", firstKeptSeq: firstKept })
  session.appendAssistantPending({ model: "fake-model", step: 1 })
  const context = session.contextEvents()
  assert.equal(context.events.some((event) => event.type === "assistant_pending"), false)
  assert.equal(session.events().some((event) => event.type === "assistant_pending"), true, "the log keeps it")
})

test("the window alone renders the same history as the whole log", async () => {
  const { session } = await seeded(8)
  const firstKept = session.events()[4]!.seq
  session.appendCompaction({ summary: "SUMMARY", firstKeptSeq: firstKept })
  session.appendAssistantMessage({ text: "answer" })
  const full = buildHistoryWithStats(session.events())
  const windowed = buildHistoryWithStats(session.contextEvents().events)
  assert.deepEqual(
    windowed.history.map((item) => item.message.role),
    full.history.map((item) => item.message.role),
  )
  assert.equal(windowed.history.length, full.history.length)
  assert.equal(windowed.droppedToolResults, full.droppedToolResults)
})

test("a write from another connection grows the cache instead of replaying the log", async () => {
  const { home, session } = await seeded(5)
  assert.equal(session.eventsRead().read, "full", "the first read fills the cache")
  const before = session.eventsRead()
  assert.equal(before.read, "hit", "an untouched cache answers from memory")
  const db = new DatabaseSync(path.join(home, "store.sqlite"))
  db.prepare("INSERT INTO events(session_id, seq, id, ts, type, data_json) VALUES (?, ?, ?, ?, ?, ?)").run(
    "main",
    before.events.length + 1,
    "foreign-6",
    "2026-12-01T00:00:00.000Z",
    "user_message",
    JSON.stringify({ text: "foreign", promptTail: { stripped: 0, bytesRemoved: 0, ids: [] } }),
  )
  db.close()
  const read = session.eventsRead()
  assert.equal(read.read, "incr", "a foreign commit must not force a whole replay")
  assert.equal(read.events.length, before.events.length + 1, "the new row is picked up")
  assert.equal(read.events.at(-1)?.type, "user_message")
})

test("a log written before the pointer existed is read as a window and the pointer is recorded", async () => {
  const { home, session } = await seeded(10)
  const firstKept = session.events()[6]!.seq
  session.appendCompaction({ summary: "SUMMARY", firstKeptSeq: firstKept })
  const db = new DatabaseSync(path.join(home, "store.sqlite"))
  db.prepare("DELETE FROM store_state WHERE key = ?").run("compaction_boundary")
  db.close()
  const reopened = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const context = reopened.contextEvents()
  assert.equal(context.boundary, firstKept)
  assert.equal(context.read, "window", "the boundary is derived from the log, not from a full replay")
  const recorded = readCompactionPointer(resolvePaths(home))
  assert.equal(recorded?.firstKeptSeq, firstKept, "the derived boundary is stored for the next read")
})

test("a tool result whose call fell outside the window is dropped, not sent to the model", () => {
  const event = (seq: number, type: string, data: unknown): SessionEvent =>
    ({ id: `e${seq}`, seq, ts: "2026-12-01T00:00:00.000Z", type, data }) as unknown as SessionEvent
  const windowed = [
    event(4, "tool_result", { callId: "gone-1", name: "read", ok: true, output: "its call is out of the window" }),
    event(5, "assistant_message", { text: "", toolCalls: [{ callId: "kept-1", name: "read", args: {} }] }),
    event(6, "tool_result", { callId: "kept-1", name: "read", ok: true, output: "paired" }),
    event(7, "compaction", { summary: "SUMMARY", firstKeptSeq: 4 }),
  ]
  const built = buildHistoryWithStats(windowed)
  assert.equal(built.droppedToolResults, 1, "the orphan is removed even though its call was never in the input")
  const survivors = built.history.filter((item) => item.message.role === "toolResult")
  assert.deepEqual(
    survivors.map((item) => (item.message as { toolCallId: string }).toolCallId),
    ["kept-1"],
  )
})
