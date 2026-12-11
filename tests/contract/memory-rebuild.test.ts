import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import type { Session, SessionEvent } from "../../src/engine/durable.ts"
import { rememberWrite } from "../../src/engine/remember-write.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, countMemories, getMemory, type MemoryRow } from "../../src/memory/memories.ts"
import { recallGrep } from "../../src/memory/recall.ts"
import { rebuildMemories } from "../../src/memory/rebuild.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-memory-rebuild-"))
  dirs.push(home)
  return home
}

function openLog(home: string): Session {
  return createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
}

async function deleteDb(file: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) await rm(`${file}${suffix}`, { force: true })
  assert.equal(existsSync(file), false, "the cache file is gone before the rebuild starts")
}

function writeEvent(events: readonly SessionEvent[]): SessionEvent | undefined {
  return events.find((event) => event.type === "memory_write")
}

function writeSeq(events: readonly SessionEvent[]): number {
  const event = writeEvent(events)
  assert.ok(event !== undefined, "the log holds the memory_write event")
  return event.seq
}

function row(db: ReturnType<typeof openMemoryDb>, id: string): MemoryRow {
  const found = getMemory(db, id)
  assert.ok(found !== undefined, `memory ${id} exists after the rebuild`)
  return found
}

test("a deleted memory.db is rebuilt from the log", async () => {
  const home = await newHome()
  const session = openLog(home)
  const file = memoryDbPath(home)
  const db = openMemoryDb(file)
  const text = "the rebuild brings back the decision the cache forgot"
  const second = "the rebuild keeps the second memory in the same log"
  let id = ""
  let secondId = ""
  let userSeq = 0
  let secondUserSeq = 0
  try {
    const memory = createSqliteAgentMemory({ db })
    userSeq = session.appendUserMessage("remember the rebuild story").seq
    session.appendAssistantMessage({ text: "on it" })
    const remember = rememberWrite({ memory, session, turnSeq: userSeq, written: [] })
    id = remember({ kind: "decision", text }).id
    assert.equal(row(db, id).sourceFrom, userSeq, "the live store points at the turn")

    secondUserSeq = session.appendUserMessage("and remember the other one").seq
    session.appendAssistantMessage({ text: "done" })
    const rememberAgain = rememberWrite({ memory, session, turnSeq: secondUserSeq, written: [] })
    secondId = rememberAgain({ kind: "fact", text: second }).id
    session.appendCompaction({ summary: "a summary that keeps both turns", firstKeptSeq: userSeq })
  } finally {
    db.close()
  }
  const events = session.events()
  const to = writeSeq(events)
  const ts = writeEvent(events)?.ts as string

  await deleteDb(file)

  const rebuilt = openMemoryDb(file)
  try {
    const report = rebuildMemories(rebuilt, events)
    assert.equal(report.events, events.length)
    assert.equal(report.writes, 2, "the log holds two memory_write events")
    assert.equal(report.created, 2)
    assert.equal(report.absorbed, 0)
    assert.equal(report.skipped, 0)
    assert.equal(report.firstKeptSeq, userSeq, "the compaction watermark is read from the log")
    assert.equal(report.memories, 2, "the rebuilt cache holds both memories")
    assert.equal(report.edges, 0, "the log carries no edges")
    assert.equal(report.indexed, 2, "the FTS index holds both rows")
    assert.deepEqual(report.degraded, { sourcesCompacted: 0, sourcesMissing: 0 })

    const memory = row(rebuilt, id)
    assert.equal(memory.id, id, "the memory keeps the id the log named")
    assert.equal(memory.kind, "decision", "the memory keeps its kind")
    assert.equal(memory.text, text, "the memory keeps its text")
    assert.equal(memory.state, "raw", "a rebuilt memory starts out active")
    assert.equal(memory.createdAt, ts, "the memory is dated by the event that wrote it")
    assert.equal(memory.sourceFrom, userSeq, "the source start is the turn that asked for it")
    assert.equal(memory.sourceTo, to, "the source end is the memory_write event")
    assert.deepEqual(memory.tags, [], "tags are not in the log")
    assert.equal(memory.importance, 0.5, "importance falls back to the default")

    const other = row(rebuilt, secondId)
    assert.equal(other.kind, "fact", "the second memory keeps its own kind")
    assert.equal(other.text, second)
    assert.equal(other.sourceFrom, secondUserSeq, "each memory points at its own turn")

    const hits = recallGrep(rebuilt, { states: ["raw", "live"], pattern: "brings back decision" })
    assert.equal(hits.mode, "fts", "recall answers from the rebuilt FTS index")
    assert.deepEqual(hits.rows.map((hit) => hit.id), [id], "recall finds the rebuilt memory")

    const both = recallGrep(rebuilt, { states: ["raw", "live"], pattern: "rebuild" })
    assert.equal(both.rows.length, 2, "the rebuilt index answers for both memories")
  } finally {
    rebuilt.close()
  }
})

test("rebuilding twice does not duplicate or lose a memory", async () => {
  const home = await newHome()
  const session = openLog(home)
  const file = memoryDbPath(home)
  const db = openMemoryDb(file)
  const text = "the second rebuild reads the same log and lands on the same row"
  let id = ""
  try {
    const memory = createSqliteAgentMemory({ db })
    const userSeq = session.appendUserMessage("write it down twice").seq
    const remember = rememberWrite({ memory, session, turnSeq: userSeq, written: [] })
    id = remember({ kind: "fact", text }).id
  } finally {
    db.close()
  }
  const events = session.events()

  await deleteDb(file)

  const rebuilt = openMemoryDb(file)
  try {
    const first = rebuildMemories(rebuilt, events)
    const kept = row(rebuilt, id)
    const stray = addMemory(rebuilt, { text: "a row the log never mentioned" })
    assert.equal(countMemories(rebuilt, []), 2, "the stray row is in the cache")

    const second = rebuildMemories(rebuilt, events)
    assert.equal(second.created, first.created, "the same log creates the same rows again")
    assert.equal(second.absorbed, 0)
    assert.equal(countMemories(rebuilt, []), 1, "the log decides what survives, the stray row does not")
    assert.equal(getMemory(rebuilt, stray.memory.id), undefined, "no row survives without a memory_write")
    assert.deepEqual(row(rebuilt, id), kept, "the rebuilt row is byte for byte the same")
    assert.equal(second.indexed, 1, "the index is rebuilt, not appended to")

    const hits = recallGrep(rebuilt, { states: ["raw", "live"], pattern: "same log and lands" })
    assert.deepEqual(hits.rows.map((hit) => hit.id), [id], "recall still finds exactly one row")
  } finally {
    rebuilt.close()
  }
})

test("a source seq that compaction trimmed away degrades instead of breaking the rebuild", async () => {
  const home = await newHome()
  const session = openLog(home)
  const file = memoryDbPath(home)
  const db = openMemoryDb(file)
  const text = "a memory that cites a turn the compaction window no longer keeps"
  let id = ""
  let userSeq = 0
  try {
    const memory = createSqliteAgentMemory({ db })
    userSeq = session.appendUserMessage("the turn before the compaction").seq
    session.appendCompaction({ summary: "a summary of everything before this point", firstKeptSeq: userSeq + 1 })
    const remember = rememberWrite({ memory, session, turnSeq: userSeq, written: [] })
    id = remember({ kind: "event", text }).id
  } finally {
    db.close()
  }
  const events = session.events()
  const to = writeSeq(events)

  await deleteDb(file)

  const rebuilt = openMemoryDb(file)
  try {
    const report = rebuildMemories(rebuilt, events)
    assert.equal(report.created, 1)
    assert.equal(report.degraded.sourcesCompacted, 1, "the rebuild records the trimmed source")
    assert.equal(report.degraded.sourcesMissing, 0)
    const compacted = row(rebuilt, id)
    assert.equal(compacted.sourceFrom, userSeq, "provenance is kept even when the seq left the window")
    assert.equal(compacted.sourceTo, to)

    const truncated = events.filter((event) => event.seq !== userSeq)
    const second = rebuildMemories(rebuilt, truncated)
    assert.equal(second.created, 1, "a log that lost the citing turn still rebuilds")
    assert.equal(second.degraded.sourcesMissing, 1, "the rebuild records the lost source")
    const collapsed = row(rebuilt, id)
    assert.equal(collapsed.text, text, "the memory itself survives")
    assert.equal(collapsed.kind, "event")
    assert.equal(collapsed.sourceFrom, to, "a missing source collapses onto the write's own seq")
    assert.equal(collapsed.sourceTo, to)
  } finally {
    rebuilt.close()
  }
})
