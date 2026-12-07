import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  DREAM_BUDGET_IMPORTANCE_FLOOR,
  DREAM_MAX_FACTS_PER_DAY,
  DREAM_MAX_LESSONS_PER_DAY,
  dreamDayBounds,
  openDreamBudget,
} from "../../src/memory/dream-budget.ts"
import { listDreamRuns, runDream, type DreamLlm } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { addMemory, listMemories } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-budget-"))
  dirs.push(home)
  return home
}

function clock(): () => Date {
  let at = Date.parse("2026-12-07T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

const CONVERSATION: LogEvent[] = [
  { seq: 0, ts: "2026-12-07T07:50:00.000Z", type: "user_message", data: { text: "继续做记忆配额" } },
  { seq: 1, ts: "2026-12-07T07:51:00.000Z", type: "assistant_message", data: { text: "好，先看每天的写入量" } },
]

function replying(text: string): DreamLlm {
  return {
    async complete() {
      return { text }
    },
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

function seed(db: DatabaseSync, kind: string, count: number, now: Date, prefix: string): void {
  for (let index = 0; index < count; index += 1) {
    addMemory(db, { text: `${prefix} ${kind} seed number ${index} about greenhouse irrigation`, kind, now })
  }
}

function lessonReply(text: string, confidence: number): string {
  return JSON.stringify({ lessons: [{ text, scope: "memory", confidence }] })
}

test("a full day of lessons stops the next lesson before it is written", async () => {
  const opened = await harness()
  try {
    const day = dreamDayBounds(opened.now())
    seed(opened.db, "lesson", DREAM_MAX_LESSONS_PER_DAY, new Date(day.start), "breakfast")
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(lessonReply("quota lesson about submarine ballast tanks", 0.6)),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.lessons, 0, "the lesson over the daily quota never lands")
    assert.equal(result.skippedBudget, 1, "the quota skip is counted")
    const lessons = listMemories(opened.db, { limit: 500 }).filter((memory) => memory.kind === "lesson")
    assert.equal(lessons.length, DREAM_MAX_LESSONS_PER_DAY, "the day keeps exactly its quota")
    assert.equal(
      lessons.some((memory) => memory.text.includes("submarine")),
      false,
      "the skipped lesson is nowhere in the store",
    )
    const runs = listDreamRuns(opened.db, { limit: 1 })
    assert.equal(runs[0]?.skippedBudget, 1, "the run row carries the quota skip")
  } finally {
    opened.db.close()
  }
})

test("a lesson above the importance floor lands even when the quota is spent", async () => {
  const opened = await harness()
  try {
    const day = dreamDayBounds(opened.now())
    seed(opened.db, "lesson", DREAM_MAX_LESSONS_PER_DAY, new Date(day.start), "marble")
    const floor = DREAM_BUDGET_IMPORTANCE_FLOOR
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(lessonReply("the warehouse crane must be locked out before service", floor)),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.lessons, 1, "an important lesson bypasses the daily quota")
    assert.equal(result.skippedBudget, 0, "nothing was charged to the quota")
    assert.equal(
      listMemories(opened.db).some((memory) => memory.text.includes("warehouse crane")),
      true,
      "the important lesson is stored",
    )
  } finally {
    opened.db.close()
  }
})

test("the fact quota stops facts on the same day and leaves other kinds free", async () => {
  const opened = await harness()
  try {
    const day = dreamDayBounds(opened.now())
    seed(opened.db, "fact", DREAM_MAX_FACTS_PER_DAY, new Date(day.start), "alpine")
    const budget = openDreamBudget(opened.db, opened.now())
    assert.equal(budget.used("fact"), DREAM_MAX_FACTS_PER_DAY, "the seeded facts fill the day")
    assert.equal(budget.allow("fact", 0.6), false, "one more fact is refused")
    assert.equal(budget.allow("lesson", 0.6), true, "another kind still has room")
    const reply = JSON.stringify({ memories: [{ text: "a fresh fact about glacier meltwater", kind: "fact" }] })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(reply),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 0, "the over-quota fact never lands")
    assert.equal(result.skippedBudget, 1, "the fact skip is counted")
  } finally {
    opened.db.close()
  }
})

test("the quota resets at the next UTC day", async () => {
  const opened = await harness()
  try {
    const day = dreamDayBounds(new Date("2026-12-06T12:00:00.000Z"))
    seed(opened.db, "lesson", DREAM_MAX_LESSONS_PER_DAY, new Date(day.start), "yesterday")
    const yesterday = openDreamBudget(opened.db, new Date("2026-12-06T12:00:00.000Z"))
    assert.equal(yesterday.used("lesson"), DREAM_MAX_LESSONS_PER_DAY, "that day is spent")
    const budget = openDreamBudget(opened.db, opened.now())
    assert.equal(budget.used("lesson"), 0, "yesterday is not today")
    assert.equal(budget.allow("lesson", 0.6), true, "the new day starts with its full quota")
  } finally {
    opened.db.close()
  }
})
