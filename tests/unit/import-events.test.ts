import assert from "node:assert/strict"
import { appendFile, chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { memoryDbPath } from "../../src/memory/db.ts"
import {
  createMemoryIndex,
  importEventsStats,
  resetImportEventsStats,
  type MemoryIndex,
} from "../../src/memory/index.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

beforeEach(() => {
  resetImportEventsStats()
})

async function tempAgent(): Promise<{ home: string; eventsFile: string }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-import-events-"))
  dirs.push(home)
  return { home, eventsFile: path.join(home, "sessions", "main", "events.jsonl") }
}

function eventLine(seq: number, text: string): string {
  return `${JSON.stringify({
    id: `evt-${seq}`,
    seq,
    ts: `2026-11-20T07:5${seq % 10}:00.000Z`,
    type: "user_message",
    data: { text },
  })}\n`
}

async function writeLog(file: string, body: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, body, "utf8")
}

function open(home: string, eventsFile: string): MemoryIndex {
  return createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
}

function mirrored(index: MemoryIndex): number {
  return index.stats().events
}

test("the first import mirrors every event of the log", async () => {
  const { home, eventsFile } = await tempAgent()
  await writeLog(eventsFile, `${eventLine(0, "第一条")}${eventLine(1, "第二条")}${eventLine(2, "第三条")}`)
  const index = open(home, eventsFile)
  try {
    const result = index.importEvents()
    assert.ok(result)
    assert.equal(result.added, 3)
    assert.equal(result.lastSeq, 2)
    assert.equal(mirrored(index), 3)
    assert.equal(importEventsStats.rebuilt, 1)
    assert.equal(importEventsStats.incremental, 0)
    assert.equal(importEventsStats.skipped, 0)
  } finally {
    index.close()
  }
})

test("an untouched log is skipped without a rescan and without changing the mirror", async () => {
  const { home, eventsFile } = await tempAgent()
  await writeLog(eventsFile, `${eventLine(0, "第一条")}${eventLine(1, "第二条")}${eventLine(2, "第三条")}`)
  const index = open(home, eventsFile)
  try {
    index.importEvents()
    const before = mirrored(index)
    const again = index.importEvents()
    assert.ok(again)
    assert.equal(again.added, 0)
    assert.equal(again.updated, 0)
    assert.equal(again.unchanged, 3)
    assert.equal(importEventsStats.skipped, 1)
    assert.equal(importEventsStats.incremental, 0)
    assert.equal(importEventsStats.rebuilt, 1)
    assert.equal(mirrored(index), before)

    await chmod(eventsFile, 0o000)
    const blocked = index.importEvents()
    await chmod(eventsFile, 0o644)
    assert.ok(blocked)
    assert.equal(importEventsStats.skipped, 2)
    assert.equal(blocked.lastSeq, 2)
    assert.equal(index.available, true)
    assert.equal(mirrored(index), before)
  } finally {
    index.close()
  }
})

test("an appended event is visible on the very next import", async () => {
  const { home, eventsFile } = await tempAgent()
  await writeLog(eventsFile, `${eventLine(0, "第一条")}${eventLine(1, "第二条")}${eventLine(2, "第三条")}`)
  const index = open(home, eventsFile)
  try {
    index.importEvents()
    assert.equal(mirrored(index), 3)

    await appendFile(eventsFile, eventLine(3, "第四条：新追加的"), "utf8")
    const result = index.importEvents()
    assert.ok(result)
    assert.equal(result.added, 1)
    assert.equal(result.lastSeq, 3)
    assert.equal(mirrored(index), 4)
    assert.equal(importEventsStats.incremental, 1)
    assert.equal(importEventsStats.skipped, 0)
    assert.deepEqual(
      index.search("新追加的").map((hit) => hit.seq),
      [3],
    )
    assert.deepEqual(
      index.search("第一条").map((hit) => hit.seq),
      [0],
      "the incremental path keeps the events it did not read again",
    )
  } finally {
    index.close()
  }
})

test("a truncated log is rebuilt from the start and the mirror matches the file", async () => {
  const { home, eventsFile } = await tempAgent()
  await writeLog(eventsFile, `${eventLine(0, "第一条")}${eventLine(1, "第二条")}${eventLine(2, "第三条")}`)
  const index = open(home, eventsFile)
  try {
    index.importEvents()
    assert.equal(mirrored(index), 3)

    await writeLog(eventsFile, eventLine(0, "只剩一条"))
    const result = index.importEvents()
    assert.ok(result)
    assert.equal(importEventsStats.rebuilt, 2)
    assert.equal(importEventsStats.incremental, 0)
    assert.equal(mirrored(index), 1)
    assert.deepEqual(
      index.search("只剩一条").map((hit) => hit.seq),
      [0],
    )
    assert.deepEqual(
      index.search("第二条"),
      [],
      "rows that left the file leave the mirror too",
    )
  } finally {
    index.close()
  }
})

test("a half written tail waits for its newline before it is imported", async () => {
  const { home, eventsFile } = await tempAgent()
  const whole = eventLine(0, "完整的一条")
  const torn = eventLine(1, "补全的一条").trimEnd()
  await writeLog(eventsFile, `${whole}${torn.slice(0, 24)}`)
  const index = open(home, eventsFile)
  try {
    const first = index.importEvents()
    assert.ok(first)
    assert.equal(first.added, 1)
    assert.equal(first.skipped, 1)
    assert.equal(mirrored(index), 1)

    await appendFile(eventsFile, `${torn.slice(24)}\n`, "utf8")
    const healed = index.importEvents()
    assert.ok(healed)
    assert.equal(healed.added, 1)
    assert.equal(mirrored(index), 2)
    assert.deepEqual(
      index.search("补全的一条").map((hit) => hit.seq),
      [1],
    )
  } finally {
    index.close()
  }
})

test("a skipped import opens no write transaction, so a busy database stays usable", async () => {
  const { home, eventsFile } = await tempAgent()
  await writeLog(eventsFile, `${eventLine(0, "第一条")}${eventLine(1, "第二条")}`)
  const index = open(home, eventsFile)
  const other = new DatabaseSync(memoryDbPath(home))
  try {
    index.importEvents()
    const before = mirrored(index)

    other.exec("BEGIN IMMEDIATE")
    const started = Date.now()
    const skipped = index.importEvents()
    const elapsed = Date.now() - started
    other.exec("ROLLBACK")

    assert.ok(skipped)
    assert.equal(importEventsStats.skipped, 1)
    assert.ok(elapsed < 1000, "a skip never waits for the write lock")
    assert.equal(mirrored(index), before)
    assert.equal(index.available, true)
    assert.equal(index.error, undefined)
  } finally {
    index.close()
    other.close()
  }
})
