import assert from "node:assert/strict"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  DREAM_MAX_EVENTS,
  DREAM_POISON_FAIL_LIMIT,
  META_DREAM_FAIL_COUNT,
  META_DREAM_RETRY_AFTER,
  dreamBackoffMs,
  dreamBatch,
  dreamFailureState,
  lastDreamSeq,
  listDreamRuns,
  parseDreamPayload,
  readProfile,
  runDream,
  writeProfile,
  type DreamLlm,
  type DreamResult,
} from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { addMemory, getMemory, listMemories } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

interface Rig {
  db: DatabaseSync
  home: string
  warns: string[]
  now: () => Date
  advance: (ms: number) => void
  close: () => void
}

async function rig(): Promise<Rig> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-poison-"))
  dirs.push(home)
  let at = Date.parse("2026-11-24T13:00:00.000Z")
  const db = openMemoryDb(":memory:")
  const warns: string[] = []
  return {
    db,
    home,
    warns,
    now: () => new Date((at += 1_000)),
    advance: (ms: number) => {
      at += ms
    },
    close: () => db.close(),
  }
}

function prose(seq: number, text = `event ${seq}`): LogEvent {
  return { seq, ts: "2026-11-24T13:00:00.000Z", type: "user_message", data: { text } }
}

function marker(seq: number, type = "assistant_pending"): LogEvent {
  return { seq, ts: "2026-11-24T13:00:00.000Z", type, data: { turn: seq } }
}

interface Counter {
  calls: number
  dreamCalls: number
  prompts: string[]
}

function counter(): Counter {
  return { calls: 0, dreamCalls: 0, prompts: [] }
}

function throwingLlm(tally: Counter, message = "HTTP 502 upstream"): DreamLlm {
  return {
    async complete(request) {
      tally.calls += 1
      if (request.messages.some((item) => item.role === "system")) tally.dreamCalls += 1
      tally.prompts.push(request.messages.map((item) => item.content).join("\n\n"))
      throw new Error(message)
    },
  }
}

function replyingLlm(tally: Counter, reply: string): DreamLlm {
  return {
    async complete(request) {
      tally.calls += 1
      if (request.messages.some((item) => item.role === "system")) tally.dreamCalls += 1
      tally.prompts.push(request.messages.map((item) => item.content).join("\n\n"))
      return { text: reply }
    },
  }
}

async function dream(r: Rig, events: LogEvent[], llm: DreamLlm, force = false): Promise<DreamResult> {
  return await runDream({
    db: r.db,
    agentHome: r.home,
    events,
    llm,
    now: r.now,
    warn: (message) => r.warns.push(message),
    ...(force ? { force: true } : {}),
  })
}

test("a poison batch backs off, halves its batch, then dead-letters instead of burning forever", async () => {
  const r = await rig()
  const events = Array.from({ length: DREAM_MAX_EVENTS }, (_, seq) => prose(seq))
  const tally = counter()
  const attempts: DreamResult[] = []
  try {
    for (let index = 0; index < DREAM_POISON_FAIL_LIMIT; index += 1) {
      attempts.push(await dream(r, events, throwingLlm(tally)))
      r.advance(dreamBackoffMs(index + 1) + 1)
    }

    assert.equal(tally.calls, DREAM_POISON_FAIL_LIMIT, "one model call per attempt, no hidden retry loop")
    assert.deepEqual(
      attempts.map((item) => item.batchEvents),
      [40, 40, 20, 10, 4],
      "from the second failure on, each attempt halves the batch",
    )
    assert.deepEqual(
      attempts.slice(0, 4).map((item) => item.failures),
      [1, 2, 3, 4],
      "the failure count is persisted, not kept in memory",
    )
    assert.deepEqual(
      attempts.slice(0, 4).map((item) => item.retryAfter !== undefined),
      [true, true, true, true],
      "every soft failure leaves a retry_after behind",
    )
    assert.equal(attempts[4]?.poisonSkipped, true, "the fifth consecutive failure dead-letters the range")
    assert.match(String(attempts[4]?.error), /dead-letter: skipped poison range seq 0\.\.39/)

    assert.equal(lastDreamSeq(r.db), 39, "the poison range is behind the watermark now")
    const state = dreamFailureState(r.db)
    assert.equal(state.count, 0, "the counters are cleared after a dead-letter")
    assert.equal(state.scale, 100)
    assert.equal(r.db.prepare("SELECT value FROM meta WHERE key = ?").get(META_DREAM_RETRY_AFTER), undefined)
    assert.ok(
      r.warns.some((message) => message.includes("dead-letter")),
      `a dead-letter must warn: ${JSON.stringify(r.warns)}`,
    )
    const runs = listDreamRuns(r.db)
    assert.equal(runs.length, DREAM_POISON_FAIL_LIMIT, "every attempt is a run")
    assert.match(String(runs[0]?.error), /dead-letter/)
  } finally {
    r.close()
  }
})

test("a failed batch is skipped until retry_after and the model is not called", async () => {
  const r = await rig()
  const events = [prose(0), prose(1)]
  const tally = counter()
  try {
    const failed = await dream(r, events, throwingLlm(tally))
    assert.equal(failed.failures, 1)
    assert.equal(tally.calls, 1)
    const state = dreamFailureState(r.db)
    assert.equal(state.count, 1)
    assert.equal(state.fromSeq, 0, "the failing range is remembered")
    assert.ok(state.retryAfter !== undefined)
    assert.equal(dreamBackoffMs(1), 5 * 60_000, "the first backoff is five minutes")
    assert.equal(dreamBackoffMs(2), 30 * 60_000)
    assert.equal(dreamBackoffMs(3), 2 * 60 * 60_000)
    assert.equal(dreamBackoffMs(9), 2 * 60 * 60_000, "the backoff is capped, never unbounded")

    r.advance(60_000)
    const skipped = await dream(r, events, replyingLlm(tally, "{}"))
    assert.equal(skipped.skipped, true)
    assert.equal(skipped.failures, 1)
    assert.equal(skipped.retryAfter, state.retryAfter)
    assert.equal(tally.calls, 1, "no model call while the backoff is running")
    assert.equal(lastDreamSeq(r.db), -1, "the watermark did not move")

    const forced = await dream(r, events, replyingLlm(tally, "{}"), true)
    assert.equal(forced.skipped, undefined)
    assert.equal(tally.dreamCalls, 2, "force: true is the manual escape hatch")
    assert.equal(lastDreamSeq(r.db), 1)
    assert.equal(dreamFailureState(r.db).count, 0, "a success clears the failure state")
    assert.equal(r.db.prepare("SELECT value FROM meta WHERE key = ?").get(META_DREAM_FAIL_COUNT), undefined)
  } finally {
    r.close()
  }
})

test("a database that cannot record the failure still stops the loop in this process", async () => {
  const r = await rig()
  const events = [prose(0)]
  const tally = counter()
  try {
    r.db.exec("PRAGMA query_only = ON")
    for (let index = 0; index < DREAM_POISON_FAIL_LIMIT; index += 1) {
      const failed = await dream(r, events, throwingLlm(tally))
      assert.equal(String(failed.error).length > 0, true, "each attempt is a recorded failure")
    }
    assert.equal(tally.dreamCalls, DREAM_POISON_FAIL_LIMIT)
    const callsBefore = tally.dreamCalls
    const gated = await dream(r, events, replyingLlm(tally, "{}"))
    assert.equal(gated.skipped, true, "an unwritable meta table must not mean an endless retry")
    assert.equal(tally.dreamCalls, callsBefore, "no sixth call once the in-process limit is reached")
    assert.equal(gated.failures, DREAM_POISON_FAIL_LIMIT)
  } finally {
    r.db.exec("PRAGMA query_only = OFF")
    r.close()
  }
})

test("a marker-only tail never reaches the model but still moves the watermark", async () => {
  const r = await rig()
  const events = [marker(0), marker(1, "memory_recall"), marker(2)]
  const tally = counter()
  try {
    const result = await dream(r, events, replyingLlm(tally, "{}"))
    assert.equal(tally.calls, 0, "zero prose means zero token spend")
    assert.equal(result.skipped, true)
    assert.equal(result.batchEvents, 0)
    assert.equal(result.toSeq, 2)
    assert.equal(lastDreamSeq(r.db), 2, "the cursor still walks over the markers")
  } finally {
    r.close()
  }
})

test("dreamBatch counts only events with prose but keeps the cursor over the markers", () => {
  const mixed = [marker(0), prose(1), marker(2), marker(3), prose(4), marker(5)]
  const batch = dreamBatch(mixed, -1)
  assert.deepEqual(batch.events.map((event) => event.seq), [1, 4])
  assert.equal(batch.toSeq, 5, "the trailing markers are behind the cursor")
  assert.equal(batch.chars, Array.from("event 1").length + Array.from("event 4").length)

  const many = Array.from({ length: 60 }, (_, seq) => prose(seq))
  const capped = dreamBatch(many, -1, { maxEvents: 2 })
  assert.equal(capped.events.length, 2)
  assert.equal(capped.toSeq, 1)

  const shrunk = dreamBatch(many, -1, { scale: 50 })
  assert.equal(shrunk.events.length, DREAM_MAX_EVENTS / 2)
  assert.equal(dreamBatch(many, -1, { scale: 1 }).events.length, 1, "the floor is one event")

  const markersOnly = dreamBatch([marker(7), marker(8)], 6)
  assert.equal(markersOnly.events.length, 0)
  assert.equal(markersOnly.toSeq, 8)
  assert.equal(dreamBatch([], 4).toSeq, 4, "no events, no movement")
})

test("the dream prompt carries the current profile so the model rewrites incrementally", async () => {
  const r = await rig()
  const tally = counter()
  writeProfile(r.home, "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent")
  try {
    const result = await dream(r, [prose(0)], replyingLlm(tally, "{}"))
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.match(tally.prompts[0] ?? "", /Current profile \(profile\.md\):/)
    assert.match(tally.prompts[0] ?? "", /只说中文/)
    assert.match(tally.prompts[0] ?? "", /在做一个叫 ctrl 的 agent/)
    assert.doesNotMatch(tally.prompts[0] ?? "", /Current focus/)
  } finally {
    r.close()
  }
})

test("a profile rewrite that halves a real profile is refused and the file is untouched", async () => {
  const r = await rig()
  const original = `# 用户\n${Array.from({ length: 20 }, (_, index) => `- 长期偏好 ${index}: 写清楚一点，不要含糊`).join("\n")}`
  assert.ok(Array.from(original).length >= 200, "the fixture must be big enough for the guard")
  writeProfile(r.home, original)
  try {
    assert.throws(() => writeProfile(r.home, "- 只剩一行"), /refused/)
    assert.equal(readProfile(r.home)?.trim(), original.trim(), "a refused write leaves the profile alone")
    assert.equal(writeProfile(r.home, "- 只剩一行", new Date(), { allowShrink: true }).unchanged, undefined)

    const tally = counter()
    writeProfile(r.home, original)
    const rewritten = await dream(r, [prose(0)], replyingLlm(tally, JSON.stringify({ profileRewrite: "# 空" })))
    assert.equal(rewritten.error, undefined, `the dream itself still lands: ${rewritten.error}`)
    assert.equal(rewritten.profileRewritten, false)
    assert.equal(readProfile(r.home)?.trim(), original.trim())
    assert.ok(
      r.warns.some((message) => message.includes("profile rewrite skipped")),
      `a refused rewrite must warn: ${JSON.stringify(r.warns)}`,
    )
  } finally {
    r.close()
  }
})

test("an identical profile rewrite writes no file and no history entry", async () => {
  const r = await rig()
  writeProfile(r.home, "# 用户\n- 只说中文")
  const tally = counter()
  try {
    const result = await dream(r, [prose(0)], replyingLlm(tally, JSON.stringify({ profileRewrite: "# 用户\n- 只说中文" })))
    assert.equal(result.profileRewritten, false)
    const history = await readdir(path.join(r.home, "profile.history")).catch(() => [] as string[])
    assert.equal(history.length, 0, "nothing was replaced, so nothing was archived")
  } finally {
    r.close()
  }
})

test("a failed commit leaves profile.md exactly as it was", async () => {
  const r = await rig()
  writeProfile(r.home, "# keep me")
  r.db.exec("PRAGMA query_only = ON")
  const result = await dream(r, [prose(0)], replyingLlm(counter(), JSON.stringify({ profileRewrite: "# clobbered" })))
  r.db.exec("PRAGMA query_only = OFF")
  try {
    assert.match(String(result.error), /dream write failed/)
    assert.equal(result.profileRewritten, false)
    assert.equal(readProfile(r.home)?.trim(), "# keep me", "the disk is only written after COMMIT")
    assert.equal(lastDreamSeq(r.db), -1)
  } finally {
    r.close()
  }
})

test("parseDreamPayload rejects an object whose keys it does not recognise", () => {
  const empty = parseDreamPayload("{}")
  assert.ok(empty, "an empty object means nothing to keep")
  assert.deepEqual(empty.memories, [])
  assert.deepEqual(empty.focus, [])
  assert.equal(empty.profileRewrite, undefined)

  assert.equal(parseDreamPayload('{"memory":[{"text":"x"}]}'), undefined)
  assert.equal(parseDreamPayload('{"memories":[{"text":"x"}],"prose":"hi"}')?.memories.length, 1)
  assert.equal(parseDreamPayload('{"memories":"not an array"}'), undefined)
  assert.equal(parseDreamPayload('{"memories":{"text":"x"}}'), undefined)
  assert.equal(parseDreamPayload('{"notes":"我只说两句话"}'), undefined)
  assert.equal(parseDreamPayload('{"profileRewrite":"# p"}')?.profileRewrite, "# p")
})

test("supersedes only accepts ids that were shown to the model", async () => {
  const r = await rig()
  const shown = addMemory(r.db, { text: "窗口压缩放在每轮开始前，用中文写", kind: "fact" })
  const hidden = addMemory(r.db, { text: "unrelated note about postgres tuning", kind: "fact" })
  const events = [prose(0, "窗口压缩这次要改成每轮开始前")]
  try {
    const hallucinated = await dream(
      r,
      events,
      replyingLlm(
        counter(),
        JSON.stringify({
          memories: [{ text: "窗口压缩被重写了", supersedes: [shown.memory.id, hidden.memory.id, "mem-hallucinated"] }],
        }),
      ),
    )
    assert.equal(hallucinated.error, undefined, `unexpected error: ${hallucinated.error}`)
    assert.equal(hallucinated.superseded, 1, "only the id that was in the prompt comes down")
    assert.equal(getMemory(r.db, shown.memory.id)?.supersededBy !== undefined, true)
    assert.equal(getMemory(r.db, hidden.memory.id)?.supersededBy, undefined, "an id outside the prompt is refused")
    assert.ok(
      r.warns.filter((message) => message.includes("ignored supersedes")).length === 2,
      `both refused ids must warn: ${JSON.stringify(r.warns)}`,
    )
    assert.deepEqual(listMemories(r.db).map((row) => row.text).sort(), [
      "unrelated note about postgres tuning",
      "窗口压缩被重写了",
    ].sort())
  } finally {
    r.close()
  }
})

test("a retro write that fails half way leaves no lesson and no inflated counter", async () => {
  const r = await rig()
  const replies = [
    JSON.stringify({ memories: [{ text: "主流程的一条记忆" }] }),
    JSON.stringify({
      lessons: [
        { text: "第一课：交活前跑测试", scope: "code", confidence: 0.7 },
        { text: "第二课：并行派发后立刻收割", scope: "delegate", confidence: 0.6 },
      ],
    }),
  ]
  const tally = counter()
  const llm: DreamLlm = {
    async complete(request) {
      tally.calls += 1
      if (request.messages.some((item) => item.role === "system")) tally.dreamCalls += 1
      tally.prompts.push(request.messages.map((item) => item.content).join("\n\n"))
      return { text: replies[Math.min(tally.calls - 1, replies.length - 1)] ?? "{}" }
    },
  }
  try {
    r.db.exec(
      "CREATE TRIGGER test_retro_boom BEFORE INSERT ON memories WHEN NEW.text = '第二课：并行派发后立刻收割' " +
        "BEGIN SELECT RAISE(ABORT, 'boom'); END",
    )
    const result = await dream(r, [prose(0)], llm)
    assert.equal(result.error, undefined, `the main dream is not undone by a retro failure: ${result.error}`)
    assert.equal(result.lessons, 0, "a rolled back retro reports no lessons")
    assert.equal(listMemories(r.db, { kind: "lesson" }).length, 0, "the first lesson was rolled back with the second")
    assert.equal(listMemories(r.db).length, 1, "the dream memory itself stays")
    assert.equal(listDreamRuns(r.db)[0]?.lessons, 0)
    assert.ok(
      r.warns.some((message) => message.includes("dream retro failed")),
      `the failure must be visible: ${JSON.stringify(r.warns)}`,
    )
  } finally {
    r.close()
  }
})
