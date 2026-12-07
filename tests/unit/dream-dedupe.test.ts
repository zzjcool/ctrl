import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  DREAM_DUPLICATE_SIMILARITY,
  dreamDedupeEntry,
  dreamDedupeIndex,
  planDreamDuplicate,
  type DreamDedupeEntry,
} from "../../src/memory/dream-dedupe.ts"
import { listDreamRuns, runDream, type DreamLlm } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { addMemory, getMemory, listMemories } from "../../src/memory/memories.ts"
import { memoryTokens, tokenSimilarity } from "../../src/memory/signature.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-dedupe-"))
  dirs.push(home)
  return home
}

function clock(): () => Date {
  let at = Date.parse("2026-12-07T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

const CONVERSATION: LogEvent[] = [
  { seq: 0, ts: "2026-12-07T07:50:00.000Z", type: "user_message", data: { text: "继续做记忆去重" } },
  { seq: 1, ts: "2026-12-07T07:51:00.000Z", type: "assistant_message", data: { text: "好，先在副本上演一遍" } },
]

function replying(text: string): DreamLlm {
  return {
    async complete() {
      return { text }
    },
  }
}

function memoryReply(text: string): string {
  return JSON.stringify({ memories: [{ text, kind: "lesson" }] })
}

const POOL = [
  "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet",
  "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango",
  "uniform", "victor", "whiskey", "xray", "yankee", "zulu", "amber", "basil", "cedar", "daisy",
  "elm", "fern", "ginger", "hazel", "iris", "jasmine", "kelp", "larch", "maple", "nutmeg",
]

function words(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${POOL[index % POOL.length]}`)
}

function sentence(parts: string[][]): string {
  return parts.flat().join(" ")
}

function similarPair(shared: number, own: number): { old: string; next: string } {
  const common = words("core", shared)
  return {
    old: sentence([common, words("first", own)]),
    next: sentence([common, words("second", own)]),
  }
}

interface Harness {
  db: DatabaseSync
  agentHome: string
  now: () => Date
}

async function harness(): Promise<Harness> {
  return { db: openMemoryDb(":memory:"), agentHome: await tempHome(), now: clock() }
}

function similarityOf(left: string, right: string): number {
  return tokenSimilarity(memoryTokens(left), memoryTokens(right))
}

test("a draft that restates a live lesson is not written and is counted as skipped", async () => {
  const opened = await harness()
  try {
    const pair = similarPair(15, 4)
    const score = similarityOf(pair.old, pair.next)
    assert.equal(score >= DREAM_DUPLICATE_SIMILARITY && score < 0.7, true, `the fixture sits at ${score}`)
    const seeded = addMemory(opened.db, { text: pair.old, kind: "lesson", now: opened.now() })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply(pair.next)),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 0, "the duplicate draft never lands")
    assert.equal(result.skippedDuplicate, 1, "the skip is reported")
    assert.equal(result.supersededDuplicate, 0, "nothing was superseded")
    assert.deepEqual(listMemories(opened.db).map((memory) => memory.text), [pair.old])
    assert.equal(getMemory(opened.db, seeded.memory.id)?.supersededBy, undefined, "the kept row stays live")
  } finally {
    opened.db.close()
  }
})

test("a draft that says more than the live lesson replaces it instead of being dropped", async () => {
  const opened = await harness()
  try {
    const shared = words("core", 20)
    const old = sentence([shared])
    const next = sentence([shared, words("extra", 12)])
    const score = similarityOf(old, next)
    assert.equal(score >= DREAM_DUPLICATE_SIMILARITY && score < 0.7, true, `the fixture sits at ${score}`)
    assert.equal(next.length > old.length * 1.5, true, "the new draft is the longer version")
    const seeded = addMemory(opened.db, { text: old, kind: "lesson", now: opened.now() })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply(next)),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 1, "the fuller draft still lands")
    assert.equal(result.skippedDuplicate, 0, "a fuller draft is never swallowed as a duplicate")
    assert.equal(result.supersededDuplicate, 1, "the thin row is replaced, not deleted")
    const live = listMemories(opened.db)
    assert.deepEqual(live.map((memory) => memory.text), [next])
    assert.notEqual(getMemory(opened.db, seeded.memory.id)?.supersededBy, undefined, "the old row points at the new one")
    const edge = opened.db
      .prepare("SELECT kind FROM memory_edges WHERE from_id = ? AND to_id = ?")
      .get(live[0]?.id ?? "", seeded.memory.id) as { kind?: string } | undefined
    assert.equal(edge?.kind, "refines", "the replacement leaves a refines edge")
  } finally {
    opened.db.close()
  }
})

test("a draft below the threshold is written as usual", async () => {
  const opened = await harness()
  try {
    const old = sentence([words("core", 8)])
    const next = sentence([words("unrelated", 8)])
    const score = similarityOf(old, next)
    assert.equal(score < DREAM_DUPLICATE_SIMILARITY, true, `the fixture sits at ${score}`)
    addMemory(opened.db, { text: old, kind: "lesson", now: opened.now() })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply(next)),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 1, "an unrelated lesson is written")
    assert.equal(result.skippedDuplicate, 0)
    assert.equal(listMemories(opened.db).length, 2)
  } finally {
    opened.db.close()
  }
})

test("the run row keeps both duplicate counters where the panel can read them", async () => {
  const opened = await harness()
  try {
    const pair = similarPair(15, 4)
    addMemory(opened.db, { text: pair.old, kind: "lesson", now: opened.now() })
    await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply(pair.next)),
      now: opened.now,
    })
    const raw = opened.db
      .prepare("SELECT skipped_duplicate, superseded_duplicate FROM dream_runs")
      .get() as { skipped_duplicate?: number; superseded_duplicate?: number } | undefined
    assert.equal(raw?.skipped_duplicate, 1, "the column is written")
    assert.equal(raw?.superseded_duplicate, 0)
    const run = listDreamRuns(opened.db)[0]
    assert.equal(run?.skippedDuplicate, 1, "listDreamRuns surfaces it")
    assert.equal(run?.supersededDuplicate, 0)
  } finally {
    opened.db.close()
  }
})

test("two facts that only half overlap are both kept", async () => {
  const opened = await harness()
  try {
    const pair = similarPair(17, 7)
    const score = similarityOf(pair.old, pair.next)
    assert.equal(score < DREAM_DUPLICATE_SIMILARITY && score > 0.5, true, `the fixture sits at ${score}`)
    addMemory(opened.db, { text: pair.old, kind: "lesson", now: opened.now() })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply(pair.next)),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 1, "neither fact is swallowed")
    assert.equal(result.skippedDuplicate, 0)
    assert.equal(result.supersededDuplicate, 0)
    assert.deepEqual(listMemories(opened.db).map((memory) => memory.text).sort(), [pair.old, pair.next].sort())
  } finally {
    opened.db.close()
  }
})

test("judging one draft against eight thousand live lessons stays under twenty milliseconds", () => {
  const entries: DreamDedupeEntry[] = []
  const pool = Array.from({ length: 60 }, (_, index) => `记忆系统${POOL[index % POOL.length]}约定${index}`)
  for (let index = 0; index < 8000; index += 1) {
    const picked = Array.from({ length: 12 }, (_, offset) => pool[(index + offset * 7) % pool.length])
    entries.push(dreamDedupeEntry(`mem-${index}`, "lesson", picked.join("；"), false))
  }
  const index = dreamDedupeIndex(entries)
  const draft = { kind: "lesson", text: `${entries[0]?.text ?? ""}；补一句新的细节` }
  for (let warmup = 0; warmup < 3; warmup += 1) planDreamDuplicate(index, draft)
  const started = performance.now()
  const verdict = planDreamDuplicate(index, draft)
  const elapsed = performance.now() - started
  assert.equal(entries.length, 8000)
  assert.equal(verdict.action, "skip", `the draft repeats a live lesson at ${String(verdict.score)}`)
  assert.equal(elapsed < 20, true, `one draft took ${elapsed.toFixed(2)}ms against ${entries.length} lessons`)
})
