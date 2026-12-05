import assert from "node:assert/strict"
import { test } from "node:test"
import {
  RECALL_POINTER_PREFIX,
  buildHistory,
  compactRecallReference,
  sourceSeqOf,
  withoutCurrentTurn,
} from "../../src/engine/sdk-agent.ts"
import type { MemoryHit, SessionEvent } from "../../src/engine/types.ts"
import {
  DEFAULT_PROMPT_TAIL_MAX_CHARS,
  PROMPT_TAIL_FOCUS_MAX_CHARS,
  PROMPT_TAIL_PROFILE_MAX_CHARS,
  PROMPT_TAIL_PROFILE_TRUNCATION_MARK,
  composePromptTail,
  renderProfilePromptBlock,
  stripPromptTail,
} from "../../src/memory/prompt-tail.ts"
import { FOCUS_PROMPT_HEADING, renderFocusPromptBlock } from "../../src/memory/focus-prompt.ts"

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-30T00:00:00.000Z", type, data } as SessionEvent
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

function hit(over: Partial<MemoryHit> & { entry: MemoryHit["entry"] }): MemoryHit {
  return { score: 1, ...over } as MemoryHit
}

function entry(id: string, seq: number, kind: "event" | "fact" = "event"): MemoryHit["entry"] {
  return { id, seq, ts: "2026-11-30T00:00:00.000Z", kind, text: `text ${id}`, tags: [], salience: 0 }
}

function recallTurn(seq: number, text: string, ids: string[]): SessionEvent[] {
  return [
    event(seq, "user_message", { text }),
    event(seq + 1, "memory_recall", { memoryIds: ids, query: text, text: `Recalled memory:\n- [fact; ${ids[0] ?? "none"}] remembered` }),
    event(seq + 2, "assistant_message", { text: "answer", toolCalls: [] }),
  ]
}

test("the current turn's own event is never recalled back into itself", () => {
  const hits = [
    hit({ entry: entry("event:40", 40), source: "event" }),
    hit({ entry: entry("event:41", 41), source: "event", sourceSeq: 41 }),
    hit({ entry: entry("mem-1", 60), source: "memory" }),
  ]
  const filtered = withoutCurrentTurn(hits, 41)
  assert.deepEqual(filtered.map((item) => item.entry.id), ["event:40", "mem-1"], "only the current event is dropped")
  assert.equal(withoutCurrentTurn(hits, undefined).length, 3, "without a watermark nothing is filtered")
  assert.equal(sourceSeqOf(hits[1]!), 41, "the hit advertises the event seq it came from")
  assert.equal(sourceSeqOf(hits[2]!), undefined, "a memory hit carries no event seq")
  const older = hit({ entry: entry("event:7", 7), source: "event" })
  assert.deepEqual(withoutCurrentTurn([older], 41).map((item) => item.entry.id), ["event:7"])
})

test("a recall keeps its text for the live turns and folds into a reference after that", () => {
  const events = [...recallTurn(1, "第一轮", ["m0"]), ...recallTurn(4, "第二轮", ["m1"]), ...recallTurn(7, "第三轮", ["m2"]), ...recallTurn(10, "第四轮", ["m3", "m4"])]
  const texts = buildHistory(events).map((item) => textOf(item.message))
  assert.equal(texts.length, 8)
  assert.equal(texts[0], `第一轮\n\n${RECALL_POINTER_PREFIX} m0]`, "the oldest recall is a compact reference")
  assert.match(texts[2] ?? "", /Recalled memory:/u, "the second turn is inside the window")
  assert.match(texts[4] ?? "", /Recalled memory:/u)
  assert.match(texts[6] ?? "", /Recalled memory:/u, "the live turn keeps the block it was given")
  assert.equal(compactRecallReference(["m3", "m4"]), "[recalled: m3, m4]")
  assert.equal(compactRecallReference([]), "[recalled:]")
  assert.equal(compactRecallReference(undefined), "[recalled:]")
  assert.equal(compactRecallReference(["a", 7, "", "b"]), "[recalled: a, b]", "only non-empty ids survive")
})

test("folding an old recall never rewrites the prefix the cache already holds", () => {
  const three = [...recallTurn(1, "第一轮", ["m0"]), ...recallTurn(4, "第二轮", ["m1"]), ...recallTurn(7, "第三轮", ["m2"])]
  const four = [...three, ...recallTurn(10, "第四轮", ["m3"])]
  const prefix = buildHistory(three).map((item) => textOf(item.message))
  const grown = buildHistory(four).map((item) => textOf(item.message))
  assert.match(prefix[0] ?? "", /Recalled memory:/u, "three turns still carry the oldest recall in full")
  assert.equal(grown[0], "第一轮\n\n[recalled: m0]", "the fold lands exactly once, when the turn leaves the window")
  assert.deepEqual(grown.slice(1, prefix.length), prefix.slice(1), "every other byte is untouched")
  assert.match(grown[6] ?? "", /Recalled memory:/u, "the new turn gets the live recall block")
})

const CORE = "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent\n"

function profile(body: string): string {
  return renderProfilePromptBlock(body)
}

function focusLines(count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    `- [doing] foc-${index} 第 ${index} 件事（0-1d, evidence: tsc）`,
  )
}

test("each tail block fills its own budget, so the total is a fuse and not the limiter", () => {
  const tail = composePromptTail([
    profile(`${CORE}${"- 旧档案行\n".repeat(2_000)}`),
    renderFocusPromptBlock(focusLines(200)),
  ])
  assert.ok(tail.length <= DEFAULT_PROMPT_TAIL_MAX_CHARS, `tail is ${tail.length} chars`)
  assert.ok(
    tail.length >= PROMPT_TAIL_PROFILE_MAX_CHARS + PROMPT_TAIL_FOCUS_MAX_CHARS - 400,
    `tail is ${tail.length} chars, so a block was cut short of its own budget`,
  )
  assert.match(tail, /只说中文/u, "the profile core survives")
  assert.match(tail, /以下是你当前的 focus 列表/u, "the focus heading survives")
  assert.match(tail, /foc-0 /u, "the first, highest priority item survives")
  assert.match(tail, /…\(\d+ more focus items omitted: foc-\d+, foc-\d+, foc-\d+, foc-\d+, foc-\d+, …\)/u, "the cut names the ids it dropped")
  assert.ok(tail.includes(PROMPT_TAIL_PROFILE_TRUNCATION_MARK), "the profile cut is declared")
  assert.equal(composePromptTail([profile(`${CORE}${"- 旧档案行\n".repeat(2_000)}`), renderFocusPromptBlock(focusLines(200))]), tail)
})

test("the profile has its own sub budget and never eats the focus block", () => {
  const hugeProfile = profile(`${CORE}${"x".repeat(PROMPT_TAIL_PROFILE_MAX_CHARS * 3)}`)
  const tail = composePromptTail([hugeProfile, renderFocusPromptBlock(focusLines(1))])
  const profilePart = tail.slice(0, tail.indexOf("---\n以下是你当前的 focus 列表"))
  assert.ok(profilePart.length <= PROMPT_TAIL_PROFILE_MAX_CHARS + 40, `profile part is ${profilePart.length}`)
  assert.match(tail, /- \[doing\] foc-0 /u, "the focus list still makes it into the tail")
})

test("a cut tail is still reversible so the log keeps the spoken text", () => {
  const tail = composePromptTail(
    [profile(`${CORE}${"- 旧档案行\n".repeat(600)}`), renderFocusPromptBlock(focusLines(60))],
    4_500,
  )
  assert.match(tail, /omitted/u)
  assert.equal(stripPromptTail(`问题原样\n\n${tail}`), "问题原样")
  assert.equal(stripPromptTail(tail), "")
  assert.equal(stripPromptTail("普通问题"), "普通问题")
  assert.equal(composePromptTail([], 6_000), "")
  assert.equal(composePromptTail([profile(CORE)], 6_000), profile(CORE).trim(), "a small tail is untouched")
  assert.match(renderFocusPromptBlock(["- [doing] foc-0 事（0-1d, no evidence）"]), new RegExp(FOCUS_PROMPT_HEADING, "u"))

  const midProfile = profile("A".repeat(4_500))
  const midTail = composePromptTail([midProfile, renderFocusPromptBlock(focusLines(5))])
  const midProfilePart = midTail.slice(0, midTail.indexOf("---\n以下是你当前的 focus 列表"))
  assert.ok(midProfilePart.length <= PROMPT_TAIL_PROFILE_MAX_CHARS + 4, `mid profile capped at 3500, got ${midProfilePart.length}`)
  assert.match(midTail, /A{200}/u, "single-line long profile preserves leading text instead of dropping all content")
  assert.equal(stripPromptTail(`原话\n\n${midTail}`), "原话", "truncated single-line profile + focus strips cleanly")

  const tightProfile = composePromptTail([profile("C".repeat(200))], 55)
  assert.equal(tightProfile, "", "room too small for profile + mark omits the block instead of emitting an empty shell")
  const markOnlyProfile = composePromptTail([profile("C".repeat(200))], 70)
  assert.ok(markOnlyProfile.includes(PROMPT_TAIL_PROFILE_TRUNCATION_MARK))
  assert.equal(stripPromptTail(`原话\n\n${markOnlyProfile}`), "原话", "minimal marked profile stays reversible")
  const tightBoth = composePromptTail([profile("D".repeat(5_900)), renderFocusPromptBlock(focusLines(5))], 3_560)
  assert.equal(stripPromptTail(`原话\n\n${tightBoth}`), "原话", "unfit focus block never breaks stripPromptTail")
})
