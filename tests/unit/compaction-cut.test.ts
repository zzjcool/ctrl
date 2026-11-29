import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse, SessionEvent, ToolSpec } from "../../src/engine/durable.ts"
import { createSession, runAgent, type Session } from "../../src/engine/durable.ts"
import {
  COMPACTION_SUMMARY_HEADER,
  COMPACTION_SUMMARY_MAX_CHARS,
  COMPACTION_SUMMARY_TRUNCATION_MARK,
  buildHistory,
  buildHistoryWithStats,
  capCompactionSummary,
  latestCompactionSummary,
  resolveCompactionBoundary,
} from "../../src/engine/sdk-agent.ts"
import { windowStart } from "../../src/memory/window.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function zero() {
  return { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
}

function reply(text: string, calls: Array<{ callId: string; name: string; args: Record<string, unknown> }> = []): LlmResponse {
  return { text, toolCalls: calls, usage: zero(), finishReason: calls.length > 0 ? "tool_calls" : "stop" }
}

function isSummarization(request: LlmCompleteRequest): boolean {
  const system = request.messages.find((message) => message.role === "system")
  const text = typeof system?.content === "string" ? system.content : ""
  return text.startsWith("You are a context summarization assistant")
}

async function newSession(): Promise<Session> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-compaction-cut-"))
  dirs.push(home)
  return createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
}

const heavy = { promptTokens: 500_000, completionTokens: 10, totalTokens: 500_010 }

interface Scripted {
  llm: { model: string; complete: (req: LlmCompleteRequest) => Promise<LlmResponse> }
  requests: LlmCompleteRequest[]
}

function scriptedLlm(respond: (request: LlmCompleteRequest) => LlmResponse | Error): Scripted {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(request) {
        requests.push(request)
        const next = respond(request)
        if (next instanceof Error) throw next
        return next
      },
    },
  }
}

const noopTools: ToolSpec[] = [
  {
    name: "noop",
    description: "does nothing",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { ok: true, output: "ok" }
    },
  },
]

function seedTurns(session: Session): void {
  for (let index = 0; index < 4; index += 1) {
    session.appendUserMessage(`question ${index} ${"x".repeat(2_000)}`)
    session.appendAssistantMessage({ text: `answer ${index} ${"y".repeat(2_000)}` })
  }
}

test("a compaction cut that lands on this turn's own message is still persisted", async () => {
  const session = await newSession()
  seedTurns(session)
  let modelTurns = 0
  const scripted = scriptedLlm((request) => {
    if (isSummarization(request)) return reply("THE SUMMARY")
    modelTurns += 1
    if (modelTurns === 1) return reply("calling noop", [{ callId: "c1", name: "noop", args: {} }])
    return { ...reply("after compaction"), usage: heavy }
  })
  const records: Array<{ summary: string; firstKeptSeq: number; fromSeq: number; toSeq: number }> = []
  const lastReplayedSeq = session.events().at(-1)?.seq ?? 0
  const result = await runAgent({
    sessionId: "main",
    input: `the current turn is huge ${"z".repeat(200_000)}`,
    session,
    llm: scripted.llm,
    tools: noopTools,
    cwd: "/w",
    onCompaction: (record) => {
      records.push(record)
    },
  })

  assert.equal(result.compacted, true, "the run must report a compaction it actually persisted")
  assert.equal(records.length, 1, "onCompaction must fire once")
  const compaction = session.events().find((event) => event.type === "compaction")
  assert.ok(compaction !== undefined, "the compaction must reach the session log")
  const record = records[0]
  assert.ok(record !== undefined)
  assert.ok(
    record.firstKeptSeq > lastReplayedSeq,
    `the cut must sit on a message written this turn, not on the replay (${record.firstKeptSeq} vs ${lastReplayedSeq})`,
  )
  const logged = compaction.data as { summary: string; firstKeptSeq: number }
  assert.equal(logged.firstKeptSeq, record.firstKeptSeq)
  assert.match(logged.summary, /THE SUMMARY/)
})

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-24T00:00:00.000Z", type, data } as SessionEvent
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

test("a cut below the window start is refused instead of being written as a compaction", () => {
  const seqByEntry = new Map<string, number>([
    ["e1", 4],
    ["e2", 9],
  ])
  const branch = [
    { id: "e1", parentId: null, type: "message" },
    { id: "e2", parentId: "e1", type: "message" },
    { id: "e3", parentId: "e2", type: "message" },
  ]
  assert.equal(
    resolveCompactionBoundary({ firstKeptEntryId: "e1", seqByEntry, branch, windowStart: 4, turnSeq: 9 }),
    undefined,
    "a cut at or before the window start persists nothing",
  )
  assert.equal(
    resolveCompactionBoundary({ firstKeptEntryId: "missing", seqByEntry, branch, windowStart: 4, turnSeq: 4 }),
    undefined,
    "a stale turn boundary below the window start persists nothing",
  )
  assert.equal(
    resolveCompactionBoundary({ firstKeptEntryId: "missing", seqByEntry, branch, windowStart: 4 }),
    undefined,
    "no mappable boundary persists nothing",
  )
  assert.deepEqual(
    resolveCompactionBoundary({ firstKeptEntryId: "e2", seqByEntry, branch, windowStart: 4 }),
    { firstKeptSeq: 9, via: "entry" },
  )
  assert.deepEqual(
    resolveCompactionBoundary({ firstKeptEntryId: "e3", seqByEntry, branch, windowStart: 4 }),
    { firstKeptSeq: 9, via: "ancestor" },
    "an unmapped cut walks back to the nearest mapped message instead of dropping the summary",
  )
  assert.deepEqual(
    resolveCompactionBoundary({ firstKeptEntryId: undefined, seqByEntry, branch, windowStart: 4, turnSeq: 7 }),
    { firstKeptSeq: 7, via: "turn" },
    "a cut after every known message falls back to this turn's first message",
  )
  assert.deepEqual(
    resolveCompactionBoundary({ firstKeptEntryId: "missing", seqByEntry, branch, windowStart: 4, turnSeq: Infinity }),
    undefined,
    "a non-finite fallback is not a boundary",
  )
})

test("a compaction that could not be persisted leaves compacted false and reports the failure", async () => {
  const session = await newSession()
  seedTurns(session)
  let modelTurns = 0
  const scripted = scriptedLlm((request) => {
    if (isSummarization(request)) return new Error("summarizer exploded")
    modelTurns += 1
    if (modelTurns === 1) return reply("calling noop", [{ callId: "c1", name: "noop", args: {} }])
    return { ...reply("after compaction"), usage: heavy }
  })
  const records: unknown[] = []
  const result = await runAgent({
    sessionId: "main",
    input: `the current turn is huge ${"z".repeat(200_000)}`,
    session,
    llm: scripted.llm,
    tools: noopTools,
    cwd: "/w",
    onCompaction: (record) => {
      records.push(record)
    },
  })

  assert.equal(result.compacted, false, "compacted must not be reported for a compaction that never landed")
  assert.equal(records.length, 0, "no record may be handed to the caller")
  assert.equal(
    session.events().some((item) => item.type === "compaction"),
    false,
    "nothing may be written to the log",
  )
  const summarised = scripted.requests.filter(isSummarization)
  assert.ok(summarised.length >= 1, `expected a summarization request, got ${scripted.requests.length}`)
  for (const request of summarised) {
    assert.equal(
      (request.tools ?? []).length,
      0,
      "a summarization request must never carry tools that the model could call",
    )
  }
  const errors = session.events().filter((item) => item.type === "error")
  const failure = errors.find((item) => (item.data as { message?: string }).message?.includes("compaction failed"))
  assert.ok(failure !== undefined, `the compaction failure must be visible, got ${JSON.stringify(errors.map((item) => item.data))}`)
  assert.equal((failure.data as { fatal: boolean }).fatal, false, "a compaction failure is not fatal to the turn")
})

test("an empty summary never pairs an old summary with a newer window", () => {
  const events = [
    event(1, "user_message", { text: "era one" }),
    event(2, "compaction", { summary: "OLD-SUMMARY", firstKeptSeq: 3 }),
    event(3, "user_message", { text: "era two" }),
    event(4, "compaction", { summary: "   ", firstKeptSeq: 5 }),
    event(5, "user_message", { text: "now" }),
  ]
  assert.equal(latestCompactionSummary(events), "OLD-SUMMARY")
  assert.equal(windowStart(events), 3, "the window follows the same record the summary comes from")
  const history = buildHistory(events)
  assert.equal(history.length, 3, "one summary plus the two messages the window kept")
  assert.deepEqual(
    history.slice(1).map((item) => item.seq),
    [3, 5],
    "the replay keeps exactly the window the injected summary describes",
  )
  assert.match(textOf(history[0]?.message), /OLD-SUMMARY/)
  assert.equal(
    (textOf(history[0]?.message).split(COMPACTION_SUMMARY_HEADER).length - 1),
    1,
    "one summary block, not a second empty one",
  )
})

test("a compaction with a non-finite window is ignored instead of poisoning the replay", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const events = [
      event(1, "user_message", { text: "before" }),
      event(2, "compaction", { summary: "BROKEN", firstKeptSeq: bad }),
      event(3, "user_message", { text: "after" }),
    ]
    assert.equal(latestCompactionSummary(events), undefined, `summary for ${bad}`)
    assert.equal(windowStart(events), 0, `window for ${bad}`)
    assert.deepEqual(
      buildHistory(events).map((item) => textOf(item.message)),
      ["before", "after"],
      "an unusable boundary replays the whole log",
    )
  }
  const garbage = [{ seq: 1, ts: "2026-11-24T00:00:00.000Z", type: "compaction", data: null }] as unknown as SessionEvent[]
  assert.equal(windowStart(garbage), 0)
  assert.deepEqual(buildHistory(garbage), [])
})

test("an orphan tool result at the window edge is filtered while paired results survive", () => {
  const paired = [
    event(4, "assistant_message", { text: "", toolCalls: [{ callId: "kept-1", name: "read", args: {} }] }),
    event(5, "tool_result", { callId: "kept-1", name: "read", ok: true, output: "first" }),
    event(6, "assistant_message", { text: "", toolCalls: [{ callId: "kept-2", name: "read", args: {} }] }),
    event(7, "tool_result", { callId: "kept-2", name: "read", ok: true, output: "second" }),
  ]
  const events = [
    event(1, "user_message", { text: "first" }),
    event(2, "assistant_message", { text: "", toolCalls: [{ callId: "orphan-1", name: "read", args: {} }] }),
    event(3, "compaction", { summary: "SUMMARY", firstKeptSeq: 4 }),
    ...paired,
  ]
  const windowed = buildHistoryWithStats(events)
  assert.equal(windowed.droppedToolResults, 0, "the cut kept both pairs, so nothing is orphaned")
  const results = windowed.history.filter((item) => item.message.role === "toolResult")
  assert.equal(results.length, 2, "both paired tool results are replayed")
  assert.deepEqual(
    results.map((item) => (item.message as { toolCallId: string }).toolCallId),
    ["kept-1", "kept-2"],
  )

  const mixed = [
    event(1, "user_message", { text: "first" }),
    event(2, "assistant_message", { text: "", toolCalls: [{ callId: "orphan-1", name: "read", args: {} }] }),
    event(3, "compaction", { summary: "SUMMARY", firstKeptSeq: 4 }),
    event(4, "tool_result", { callId: "orphan-1", name: "read", ok: true, output: "its call is gone" }),
    event(5, "assistant_message", { text: "", toolCalls: [{ callId: "kept-1", name: "read", args: {} }] }),
    event(6, "tool_result", { callId: "kept-1", name: "read", ok: true, output: "first" }),
    event(7, "assistant_message", { text: "", toolCalls: [{ callId: "kept-2", name: "read", args: {} }] }),
    event(8, "tool_result", { callId: "kept-2", name: "read", ok: true, output: "second" }),
  ]
  const filtered = buildHistoryWithStats(mixed)
  assert.equal(filtered.droppedToolResults, 1, "only the orphan is removed")
  const survivors = filtered.history.filter((item) => item.message.role === "toolResult")
  assert.equal(survivors.length, 2, "the paired results are untouched")
  assert.deepEqual(
    survivors.map((item) => (item.message as { toolCallId: string }).toolCallId),
    ["kept-1", "kept-2"],
  )
})

test("a summary truncated in the middle of an emoji keeps whole code points", () => {
  const emoji = "😀"
  const summary = `HEAD-${"A".repeat(COMPACTION_SUMMARY_MAX_CHARS - 3_000)}${emoji.repeat(4_000)}`
  const clipped = capCompactionSummary(summary)
  assert.ok(Array.from(clipped).length <= COMPACTION_SUMMARY_MAX_CHARS, "the cap holds in code points")
  assert.equal(Array.from(clipped).length, COMPACTION_SUMMARY_MAX_CHARS, "the whole budget is used")
  assert.ok(clipped.endsWith(COMPACTION_SUMMARY_TRUNCATION_MARK))
  assert.equal(hasLoneSurrogate(clipped), false, "no half surrogate pair may survive")
  assert.doesNotMatch(clipped, /\uFFFD/, "no replacement character may appear")
  assert.match(clipped, /^HEAD-/)
  const injected = latestCompactionSummary([event(1, "compaction", { summary, firstKeptSeq: 2 })])
  assert.equal(injected, clipped, "the replay applies the same code point safe cut")
  assert.equal(hasLoneSurrogate(injected ?? ""), false)
})
