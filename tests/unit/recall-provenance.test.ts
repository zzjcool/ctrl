import assert from "node:assert/strict"
import { test } from "node:test"
import { RECALL_BLOCK_MAX_CHARS, RECALL_HEADER, renderMemories } from "../../src/engine/sdk-agent.ts"
import type { MemoryHit } from "../../src/engine/types.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, type MemoryRow } from "../../src/memory/memories.ts"
import { renderMemoryHit } from "../../src/memory/tools.ts"
import { DAY_MS, memoryLine, recallLine } from "../../src/memory/provenance.ts"

function hit(over: { id?: string; text?: string; origin?: MemoryHit["origin"] }): MemoryHit {
  return {
    entry: { id: over.id ?? "mem-1", seq: 0, ts: "", kind: "fact", text: over.text ?? "the console listens on port 7333", tags: [], salience: 0 },
    score: 1,
    ...(over.origin !== undefined ? { origin: over.origin } : {}),
  }
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS - 60_000).toISOString()
}

function lineOf(block: string): string {
  return block.split("\n").find((line) => line.startsWith("- [")) ?? ""
}

test("a recalled memory names its source seq, its age and whether it was ever verified", () => {
  const block = renderMemories([
    hit({ origin: { sourceTo: 42, createdAt: daysAgo(10), confidence: 0.3 } }),
  ])
  assert.equal(lineOf(block), "- [fact; mem-1; unverified; seq42; 10d] the console listens on port 7333")
})

test("a memory with no provenance keeps the old line instead of printing empty fields", () => {
  assert.equal(lineOf(renderMemories([hit({})])), "- [fact; mem-1] the console listens on port 7333")
})

test("a zero seq is left out and a confident memory is not called unverified", () => {
  const block = renderMemories([hit({ origin: { sourceTo: 0, sourceFrom: 0, confidence: 0.8, createdAt: daysAgo(3) } })])
  assert.equal(lineOf(block), "- [fact; mem-1; 3d] the console listens on port 7333")
})

test("the age counts from createdAt, and falls back to updatedAt when that is all there is", () => {
  const created = renderMemories([hit({ origin: { createdAt: daysAgo(7), updatedAt: daysAgo(1) } })])
  assert.match(lineOf(created), /; 7d\]/u, "createdAt wins over a recent update")
  const updated = renderMemories([hit({ origin: { updatedAt: daysAgo(7) } })])
  assert.match(lineOf(updated), /; 7d\]/u)
})

test("only sourceFrom still names a seq instead of dropping the field", () => {
  assert.match(lineOf(renderMemories([hit({ origin: { sourceFrom: 12 } })])), /; seq12\]/u)
})

test("the budget still fits exactly with the longer provenance prefix in every line", () => {
  const hits = Array.from({ length: 20 }, (_, index) =>
    hit({ id: `mem-${index}`, text: "很长的记忆内容".repeat(40), origin: { sourceTo: 900 + index, createdAt: daysAgo(30), confidence: 0.2 } }),
  )
  const block = renderMemories(hits)
  assert.ok(block.length <= RECALL_BLOCK_MAX_CHARS, `block too long: ${block.length}`)
  assert.match(block, new RegExp(`^${RECALL_HEADER}\n`, "u"))
  const kept = block.split("\n").filter((line) => line.startsWith("- [")).length
  const withheld = Number(/…\((\d+) more withheld/u.exec(block)?.[1] ?? "0")
  assert.equal(withheld, hits.length - kept, "the withheld count must not lie")
  assert.ok(block.includes("unverified"), "the provenance survives the clipping")
})

test("a memory hit from search_context carries the same seq, age and verdict", () => {
  const row: MemoryRow = {
    id: "mem-9",
    kind: "fact",
    text: "五条规则钉住了端口分配",
    tags: [],
    importance: 0.5,
    confidence: 0.3,
    createdAt: daysAgo(4),
    updatedAt: daysAgo(1),
    accessCount: 0,
    pinned: false,
    sourceFrom: 5,
    sourceTo: 9,
  }
  const line = renderMemoryHit(row)
  assert.match(line, /memory mem-9 unverified seq9 4d\] 五条规则钉住了端口分配/u)
  assert.match(
    renderMemoryHit({ ...row, confidence: 0.8, sourceTo: undefined, sourceFrom: undefined }),
    /memory mem-9 4d\]/u,
    "a verified memory with no source seq shows only its age",
  )
})

test("a recalled row from the database arrives at the renderer with its provenance intact", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = new Date(Date.now() - 6 * DAY_MS - 60_000)
    addMemory(db, {
      text: "the console port is 7333",
      kind: "fact",
      confidence: 0.3,
      sourceSeqs: [3, 7],
      now: created,
    })
    const memory = createSqliteAgentMemory({ db, defaultLimit: 5 })
    const hits = memory.recall({ text: "console port" })
    assert.equal(hits.length, 1, "the memory must come back")
    assert.equal(hits[0]?.origin?.sourceTo, 7, "the row carries its source range to the hit")
    assert.equal(hits[0]?.origin?.confidence, 0.3)
    assert.equal(lineOf(renderMemories(hits)), "- [fact; " + String(hits[0]?.entry.id) + "; unverified; seq7; 6d] the console port is 7333")
  } finally {
    db.close()
  }
})

test("a memory written today carries no 0d noise in either renderer", () => {
  const today = new Date(Date.now() - 60_000).toISOString()
  const row: MemoryRow = {
    id: "mem-1",
    kind: "fact",
    text: "the console listens on port 7333",
    tags: [],
    importance: 0.5,
    confidence: 0.8,
    createdAt: today,
    updatedAt: today,
    accessCount: 0,
    pinned: false,
  }
  assert.equal(memoryLine(row), "memory mem-1")
  const hit: MemoryHit = {
    entry: { id: "mem-1", seq: 0, ts: "", kind: "fact", text: row.text, tags: [], salience: 0 },
    score: 1,
    origin: { createdAt: today, updatedAt: today, confidence: 0.8 },
  }
  assert.equal(recallLine(hit), "- [fact; mem-1] the console listens on port 7333")
})

test("both renderers build the same facts in the same order from one place", () => {
  const row: MemoryRow = {
    id: "mem-9",
    kind: "fact",
    text: "五条规则钉住了端口分配",
    tags: [],
    importance: 0.5,
    confidence: 0.3,
    createdAt: daysAgo(4),
    updatedAt: daysAgo(1),
    accessCount: 0,
    pinned: false,
    sourceFrom: 5,
    sourceTo: 9,
  }
  assert.equal(memoryLine(row), "memory mem-9 unverified seq9 4d")
  const hit: MemoryHit = {
    entry: { id: "mem-9", seq: 9, ts: "", kind: "fact", text: row.text, tags: [], salience: 0 },
    score: 1,
    origin: { confidence: 0.3, sourceFrom: 5, sourceTo: 9, createdAt: row.createdAt, updatedAt: row.updatedAt },
  }
  assert.equal(recallLine(hit), "- [fact; mem-9; unverified; seq9; 4d] 五条规则钉住了端口分配")
})
