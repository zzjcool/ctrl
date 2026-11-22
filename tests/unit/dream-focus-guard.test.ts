import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import { runDream, type DreamLlm } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { getFocus, listFocus, upsertFocus } from "../../src/memory/focus.ts"
import { listMemories } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const EVENTS: LogEvent[] = [
  { seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "继续做记忆系统，先收 focus 的尾巴" } },
  { seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "assistant_message", data: { text: "好，先补验收标准再说" } },
]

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

test("dream cannot change the state of a focus item that already exists", async () => {
  const r = await rig()
  try {
    const existing = upsertFocus(r.db, { text: "已验收的任务", state: "review", source: "agent" })
    const before = getFocus(r.db, existing.id)
    const result = await dreamWith(r, { focus: [{ id: existing.id, state: "open" }] })

    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.focus, 0, "an existing id is not written")
    const after = getFocus(r.db, existing.id)
    assert.equal(after?.state, "review", "the state the agent reached must survive the dream")
    assert.equal(after?.updatedAt, before?.updatedAt, "not even the timestamp moves")
    assert.ok(
      r.warns.some((message) => message.includes(existing.id) && /already exists/.test(message)),
      `expected a warning naming ${existing.id}, got ${JSON.stringify(r.warns)}`,
    )
  } finally {
    r.db.close()
  }
})

test("a new focus item without accept is refused and warned about", async () => {
  const r = await rig()
  try {
    const result = await dreamWith(r, { focus: [{ text: "没有验收标准的新条目" }] })

    assert.equal(result.error, undefined, "one bad focus item must not fail the run")
    assert.equal(result.focus, 0)
    assert.equal(listFocus(r.db, { includeDone: true }).length, 0, "nothing was inserted")
    assert.equal(r.warns.length, 1, `unexpected warnings: ${JSON.stringify(r.warns)}`)
    assert.match(r.warns[0] ?? "", /没有验收标准的新条目/)
    assert.match(r.warns[0] ?? "", /requires accept/)
  } finally {
    r.db.close()
  }
})

test("a new focus item with accept is created as open", async () => {
  const r = await rig()
  try {
    const result = await dreamWith(r, { focus: [{ text: "新条目", accept: "跑通 dream 测试" }] })

    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.focus, 1)
    assert.equal(r.warns.length, 0, `unexpected warnings: ${JSON.stringify(r.warns)}`)
    const items = listFocus(r.db)
    assert.equal(items.length, 1)
    assert.equal(items[0]?.text, "新条目")
    assert.equal(items[0]?.state, "open")
    assert.equal(items[0]?.accept, "跑通 dream 测试")
    assert.equal(items[0]?.source, "dream")
  } finally {
    r.db.close()
  }
})

test("a new focus item cannot be created in doing, review, done or dropped", async () => {
  for (const state of ["doing", "review", "done", "dropped"]) {
    const r = await rig()
    try {
      const result = await dreamWith(r, {
        focus: [{ text: `自称 ${state} 的条目`, accept: "有验收标准", state }],
      })

      assert.equal(result.error, undefined, `unexpected error for ${state}: ${result.error}`)
      assert.equal(result.focus, 1, `${state} is still created, just not in that state`)
      const stored = listFocus(r.db, { includeDone: true })
      assert.equal(stored.length, 1)
      assert.equal(stored[0]?.state, "open", `a dream cannot create ${state}`)
      assert.ok(
        r.warns.some((message) => /created as open/.test(message) && message.includes(state)),
        `expected a warning about ${state}, got ${JSON.stringify(r.warns)}`,
      )
    } finally {
      r.db.close()
    }
  }
})

test("one refused focus item does not cost the memories written in the same run", async () => {
  const r = await rig()
  try {
    const existing = upsertFocus(r.db, { text: "正在做的旧条目", state: "doing", evidence: ["有日志"], source: "agent" })
    const result = await dreamWith(r, {
      memories: [{ text: "dream 只新建 focus，不改已有条目的状态", kind: "decision" }],
      focus: [
        { id: existing.id, state: "open" },
        { text: "缺验收的新条目" },
        { text: "合规的新条目", accept: "测试通过" },
      ],
    })

    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 1, "the memory of the same run still lands")
    assert.equal(result.focus, 1, "only the compliant item is written")
    const memories = listMemories(r.db)
    assert.equal(memories.length, 1)
    assert.equal(memories[0]?.text, "dream 只新建 focus，不改已有条目的状态")
    assert.equal(getFocus(r.db, existing.id)?.state, "doing")
    const focus = listFocus(r.db)
    assert.equal(focus.some((item) => item.text === "缺验收的新条目"), false)
    assert.equal(focus.some((item) => item.text === "合规的新条目"), true)
    assert.equal(r.warns.length, 2, `unexpected warnings: ${JSON.stringify(r.warns)}`)
  } finally {
    r.db.close()
  }
})
