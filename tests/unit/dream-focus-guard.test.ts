import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import { lastDreamSeq, runDream, type DreamLlm } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { getFocus, listFocus, upsertFocus, type FocusItem } from "../../src/memory/focus.ts"
import { listMemories } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const EVENTS: LogEvent[] = [
  { seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "继续做记忆系统，先收 focus 的尾巴" } },
  { seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "assistant_message", data: { text: "好，先补验收标准再说" } },
]

const IGNORED = "dream: ignored"

function replyLlm(reply: string): DreamLlm {
  return {
    async complete() {
      return { text: reply }
    },
  }
}

function clock(): () => Date {
  let at = Date.parse("2026-11-20T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

interface Rig {
  db: DatabaseSync
  home: string
  warns: string[]
  now: () => Date
}

async function rig(): Promise<Rig> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-guard-"))
  dirs.push(home)
  return { db: openMemoryDb(":memory:"), home, warns: [], now: clock() }
}

async function dreamWith(r: Rig, payload: unknown) {
  return runDream({
    db: r.db,
    agentHome: r.home,
    events: EVENTS,
    llm: replyLlm(JSON.stringify(payload)),
    now: r.now,
    warn: (message) => r.warns.push(message),
  })
}

function snapshot(db: DatabaseSync): unknown[] {
  return db
    .prepare("SELECT id, text, state, updated_at, source, seq, evidence, accept, why, reason FROM focus ORDER BY id")
    .all()
}

function seed(r: Rig): FocusItem[] {
  return [
    upsertFocus(r.db, { text: "还没开工的任务", state: "open", accept: "跑通测试", source: "agent", seq: 1 }),
    upsertFocus(r.db, { text: "已开工的任务", state: "doing", evidence: ["跑过一遍"], source: "agent", seq: 1 }),
    upsertFocus(r.db, { text: "早做完的任务", state: "done", evidence: ["跑过两遍"], source: "agent" }),
  ]
}

function assertUnchanged(r: Rig, before: unknown[], items: FocusItem[]): void {
  assert.deepEqual(snapshot(r.db), before, "the focus table is bit for bit what it was before the dream")
  for (const item of items) {
    const now = getFocus(r.db, item.id)
    assert.equal(now?.state, item.state, `${item.id} keeps its state`)
    assert.equal(now?.text, item.text, `${item.id} keeps its text`)
    assert.equal(now?.updatedAt, item.updatedAt, `${item.id} keeps its timestamp`)
  }
}

test("a dream that returns focus entries writes none of them and touches no row", async () => {
  const r = await rig()
  try {
    const items = seed(r)
    const before = snapshot(r.db)
    const result = await dreamWith(r, {
      memories: [{ text: "dream 不再写 focus", kind: "decision" }],
      focus: [
        { id: items[0]?.id, state: "doing", evidence: ["模型想让我开工"] },
        { id: items[1]?.id, text: "模型想改写这条文本", state: "review" },
        { id: "foc-never-existed", text: "冒充旧 id 的新条目", accept: "有验收标准" },
        { text: "全新条目", accept: "有验收标准" },
        { text: "带状态的新条目", accept: "有验收标准", state: "doing" },
      ],
    })

    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 1, "the memories of the same run still land")
    assert.equal(listFocus(r.db, { includeDone: true }).length, items.length, "no row was created, none removed")
    assertUnchanged(r, before, items)
    assert.equal(getFocus(r.db, "foc-never-existed"), undefined, "an unknown id is not an invitation to insert")
    assert.deepEqual(r.warns, [`${IGNORED} 5 focus entr(ies) — dream no longer writes focus`])
  } finally {
    r.db.close()
  }
})

test("a dream with an empty or missing focus field is a normal run with no focus log", async () => {
  for (const payload of [{ memories: [{ text: "只有记忆" }], focus: [] }, { memories: [{ text: "只有记忆" }] }, {}]) {
    const r = await rig()
    try {
      const items = seed(r)
      const before = snapshot(r.db)
      const result = await dreamWith(r, payload)

      assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
      assertUnchanged(r, before, items)
      assert.equal(
        r.warns.some((message) => message.includes(IGNORED)),
        false,
        `nothing to ignore, nothing to log: ${JSON.stringify(r.warns)}`,
      )
    } finally {
      r.db.close()
    }
  }
})

test("a malformed focus field never fails the dream and never reaches the table", async () => {
  const malformed: unknown[] = [
    "not an array",
    42,
    { text: "an object, not a list" },
    [1, "two", null, true, [], {}, { text: 7 }, { id: 9 }, { accept: "no text, no id" }],
  ]
  for (const focus of malformed) {
    const r = await rig()
    try {
      const items = seed(r)
      const before = snapshot(r.db)
      const result = await dreamWith(r, { memories: [{ text: `畸形 focus: ${JSON.stringify(focus)}` }], focus })

      assert.equal(result.error, undefined, `unexpected error for ${JSON.stringify(focus)}: ${result.error}`)
      assert.equal(result.added, 1, "the rest of the dream still lands")
      assert.equal(listMemories(r.db).length, 1)
      assertUnchanged(r, before, items)
      assert.deepEqual(r.warns, [], `a dropped draft is not worth a warning: ${JSON.stringify(r.warns)}`)
    } finally {
      r.db.close()
    }
  }
})

test("a dream that only returns focus finishes normally and still moves the watermark", async () => {
  const r = await rig()
  try {
    const items = seed(r)
    const before = snapshot(r.db)
    const result = await dreamWith(r, { focus: [{ text: "只有 focus 的回复", accept: "有验收标准" }] })

    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 0)
    assertUnchanged(r, before, items)
    assert.equal(lastDreamSeq(r.db), 1, "the batch was read, so it is done")
    assert.deepEqual(r.warns, [`${IGNORED} 1 focus entr(ies) — dream no longer writes focus`])
  } finally {
    r.db.close()
  }
})
