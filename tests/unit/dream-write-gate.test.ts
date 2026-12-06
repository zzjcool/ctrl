import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { migrate, openMemoryDb } from "../../src/memory/db.ts"
import {
  DREAM_INSTRUCTIONS,
  DREAM_MAX_DRAFTS_PER_RUN,
  DREAM_MIN_IMPORTANCE,
  listDreamRuns,
  runDream,
  type DreamLlm,
} from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { listMemories } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-gate-"))
  dirs.push(home)
  return home
}

function clock(): () => Date {
  let at = Date.parse("2026-11-20T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

const CONVERSATION: LogEvent[] = [
  { seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "我们继续做记忆系统" } },
  { seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "assistant_message", data: { text: "好，先看 dream 的写入量" } },
]

function replying(reply: string): DreamLlm {
  return {
    async complete() {
      return { text: reply }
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

function drafts(count: number): Array<{ text: string; importance: number }> {
  return Array.from({ length: count }, (_, index) => ({
    text: `第 ${index} 条候选记忆，讲一件不重复的事`,
    importance: (index + 1) / count,
  }))
}

test("one dream writes at most DREAM_MAX_DRAFTS_PER_RUN memories and picks the most important ones", async () => {
  const opened = await harness()
  const candidates = drafts(10)
  try {
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(JSON.stringify({ memories: candidates })),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    const written = listMemories(opened.db).map((memory) => memory.text).sort()
    assert.equal(written.length, DREAM_MAX_DRAFTS_PER_RUN, "the cap holds")
    assert.deepEqual(
      written,
      [candidates[9]?.text, candidates[8]?.text, candidates[7]?.text].sort(),
      "the three most important drafts are the ones kept",
    )
  } finally {
    opened.db.close()
  }
})

test("a draft under the importance floor is dropped and a draft without one is kept", async () => {
  const opened = await harness()
  try {
    const reply = JSON.stringify({
      memories: [
        { text: "分数太低的候选记忆不该落盘", importance: 0.2 },
        { text: "分数够高的候选记忆可以落盘", importance: 0.9 },
        { text: "模型没给分数的候选记忆保留下来" },
      ],
    })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(reply),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    const texts = listMemories(opened.db).map((memory) => memory.text)
    assert.deepEqual(texts.sort(), ["分数够高的候选记忆可以落盘", "模型没给分数的候选记忆保留下来"].sort())
    const run = listDreamRuns(opened.db)[0]
    assert.equal(run?.candidates, 3, "the run counts every draft the model returned")
    assert.equal(run?.filtered, 1, "the run counts the draft the floor dropped")
    assert.equal(run?.written, 2)
    assert.ok(DREAM_MIN_IMPORTANCE > 0.2 && DREAM_MIN_IMPORTANCE <= 0.9)
  } finally {
    opened.db.close()
  }
})

test("a payload with no memories writes nothing and records no error", async () => {
  for (const reply of ['{"memories":[]}', "{}"]) {
    const opened = await harness()
    try {
      const result = await runDream({
        db: opened.db,
        agentHome: opened.agentHome,
        events: CONVERSATION,
        llm: replying(reply),
        now: opened.now,
      })
      assert.equal(result.error, undefined, `${reply} is not an error: ${result.error}`)
      assert.equal(result.added, 0)
      assert.equal(result.merged, 0)
      assert.equal(listMemories(opened.db).length, 0, `${reply} writes nothing`)
      const run = listDreamRuns(opened.db)[0]
      assert.equal(run?.candidates, 0, `${reply} records the empty candidate set`)
      assert.equal(run?.written, 0)
      assert.equal(run?.error, undefined)
    } finally {
      opened.db.close()
    }
  }
})

test("a run records how many drafts it dropped, so a quiet dream is explainable", async () => {
  const opened = await harness()
  const candidates = drafts(10)
  try {
    await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(JSON.stringify({ memories: candidates })),
      now: opened.now,
    })
    const run = listDreamRuns(opened.db)[0]
    const underFloor = candidates.filter((draft) => draft.importance < DREAM_MIN_IMPORTANCE).length
    assert.equal(run?.candidates, 10)
    assert.equal(run?.written, DREAM_MAX_DRAFTS_PER_RUN)
    assert.equal(run?.filtered, underFloor)
    assert.equal(run?.truncated, candidates.length - underFloor - DREAM_MAX_DRAFTS_PER_RUN)
  } finally {
    opened.db.close()
  }
})

test("an old dream_runs table gains the counters without losing the rows it already holds", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("DROP TABLE IF EXISTS dream_runs")
    db.exec(
      "CREATE TABLE dream_runs (id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, from_seq INTEGER, to_seq INTEGER, " +
        "added INTEGER, merged INTEGER, superseded INTEGER, lessons INTEGER, summary_id TEXT, error TEXT)",
    )
    db.prepare(
      "INSERT INTO dream_runs(id, started_at, ended_at, from_seq, to_seq, added, merged, superseded, lessons) " +
        "VALUES (?, ?, ?, 0, 1, 2, 0, 0, 0)",
    ).run("legacy-run", "2026-11-20T07:00:00.000Z", "2026-11-20T07:00:01.000Z")
    migrate(db)
    const columns = (db.prepare("PRAGMA table_info(dream_runs)").all() as Array<Record<string, unknown>>).map((row) =>
      String(row.name ?? ""),
    )
    assert.deepEqual(
      columns.filter((name) => ["candidates", "filtered", "truncated", "written"].includes(name)).sort(),
      ["candidates", "filtered", "truncated", "written"],
    )
    assert.equal(listDreamRuns(db)[0]?.added, 2, "the legacy row is still readable")
  } finally {
    db.close()
  }
})

test("the dream prompt tells the model that an empty batch is the normal answer", () => {
  assert.match(DREAM_INSTRUCTIONS, /most batches carry no new insight/i)
  assert.match(DREAM_INSTRUCTIONS, /"memories":\[\]/)
  assert.equal(/focus/i.test(DREAM_INSTRUCTIONS), false, "no half-promise of a focus slot is left behind")
})
