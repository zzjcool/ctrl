import assert from "node:assert/strict"
import { test } from "node:test"
import {
  ASK_EMPTY_TEXT_OUTPUT,
  alreadyAsked,
  askBlockedRefs,
  askDuplicate,
  askedOutput,
  askRequest,
} from "../../src/kernel/ask/ask.ts"
import {
  commandPlan,
  commandVerdict,
  conditionKey,
  conditionRefsIn,
  conditionState,
  conditionTally,
  httpVerdict,
  patternVerdict,
  probeCondition,
  probeTargets,
  probeTimeout,
} from "../../src/kernel/ask/conditions.ts"
import type { ConditionProbes, ConditionRef } from "../../src/kernel/ask/conditions.ts"
import {
  PROSE_QUESTION_GATE_ENABLED,
  lastTurnProseQuestions,
  proseQuestions,
} from "../../src/kernel/ask/prose.ts"
import type { ProseEvent } from "../../src/kernel/ask/prose.ts"
import {
  QUESTION_OPTIONS_MAX,
  QUESTION_OPTIONS_MAX_HARD,
  QUESTION_OPTION_MAX_HARD,
  QUESTION_TEXT_MAX,
  QUESTION_TEXT_MAX_HARD,
  formatAnswerMessage,
  formatClosedMessage,
  newQuestionId,
  openQuestionByKey,
  openQuestionByText,
  openQuestionOnFocus,
  parseQuestionOptions,
  questionDraft,
  questionFromRow,
  questionKey,
  questionNote,
  questionSlug,
} from "../../src/kernel/ask/questions.ts"
import type { Question } from "../../src/kernel/ask/questions.ts"
import type { FocusItem } from "../../src/kernel/focus/types.ts"

const AT = new Date("2026-01-01T00:00:00.000Z")

function question(over: Partial<Question> = {}): Question {
  return {
    id: "ask-1",
    text: "要不要把它接上？",
    options: [],
    focusId: undefined,
    key: undefined,
    seq: undefined,
    askedAt: AT.toISOString(),
    status: "open",
    answer: undefined,
    closedAt: undefined,
    closedReason: undefined,
    ...over,
  }
}

function focus(over: Partial<FocusItem> = {}): FocusItem {
  return { id: "f-1", text: "接上它", state: "open", updatedAt: AT.toISOString(), ...over }
}

function condition(over: Partial<ConditionRef> = {}): ConditionRef {
  return { kind: "condition", check: "file", target: "/tmp/ready", ...over }
}

test("an ask holds the question, the key and the focus it must wait on, and nothing else", () => {
  assert.deepEqual(askRequest({ question: "  要不要合？  " }), {
    text: "要不要合？",
    options: [],
    focusId: undefined,
    key: "",
  })
  assert.deepEqual(askRequest({ question: "d", options: ["a", 2, null], focus_id: " f-9 ", key: " k " }), {
    text: "d",
    options: ["a", "2", ""],
    focusId: "f-9",
    key: "k",
  })
  assert.equal(askRequest({ options: ["a"] }).text, "")
  assert.equal(askRequest({ question: "d", focus_id: "   " }).focusId, undefined)
  assert.equal(askRequest({ question: "d", options: "not a list" }).options.length, 0)
  assert.equal(ASK_EMPTY_TEXT_OUTPUT, "ask_user needs a question")
})

test("the same decision is looked up on the focus first, then by key, then by text, and only as far as it takes", () => {
  const calls: string[] = []
  const asked = question({ id: "ask-first" })
  const found = askDuplicate({
    onFocus: () => {
      calls.push("focus")
      return asked
    },
    byKey: () => {
      calls.push("key")
      return question({ id: "ask-key" })
    },
    byText: () => {
      calls.push("text")
      return question({ id: "ask-text" })
    },
  })
  assert.equal(found?.id, "ask-first")
  assert.deepEqual(calls, ["focus"], "a question already waiting on the focus stops the lookup")

  assert.equal(
    askDuplicate({
      onFocus: () => undefined,
      byKey: () => question({ id: "ask-key" }),
      byText: () => question({ id: "ask-text" }),
    })?.id,
    "ask-key",
  )
  assert.equal(
    askDuplicate({ onFocus: () => undefined, byKey: () => undefined, byText: () => question({ id: "ask-text" }) })?.id,
    "ask-text",
  )
  assert.equal(askDuplicate({ onFocus: () => undefined, byKey: () => undefined, byText: () => undefined }), undefined)
})

test("a question blocks a live focus and leaves a settled one alone", () => {
  const held = focus({ blockedBy: [{ kind: "user", id: "ask-1", note: "old" }, { kind: "focus", id: "f-2" }] })
  assert.deepEqual(askBlockedRefs(held, question()), [
    { kind: "focus", id: "f-2" },
    { kind: "user", id: "ask-1", note: "要不要把它接上？" },
  ])
  assert.deepEqual(askBlockedRefs(focus({ blockedBy: [{ kind: "focus", id: "f-2" }] }), question()), [
    { kind: "focus", id: "f-2" },
    { kind: "user", id: "ask-1", note: "要不要把它接上？" },
  ])
  assert.equal(askBlockedRefs(focus({ state: "done" }), question()), undefined)
  assert.equal(askBlockedRefs(focus({ state: "dropped" }), question()), undefined)
  assert.ok(askBlockedRefs(focus({ state: "doing" }), question()) !== undefined)
})

test("the reply names the focus the question landed on and says when nothing was held", () => {
  const asked = question({ id: "ask-7" })
  const opened = askedOutput({ question: asked, note: "要不要把它接上？", opened: focus({ id: "f-9" }), blocked: undefined, focus: undefined })
  assert.match(opened, /已把问句 ask-7 放进 focus 列表：要不要把它接上？/u)
  assert.match(opened, /已开 focus f-9/u)

  const blocked = askedOutput({ question: asked, note: "n", opened: undefined, blocked: focus({ id: "f-3" }), focus: focus({ id: "f-3" }) })
  assert.match(blocked, /已挂到 focus f-3/u)

  const loose = askedOutput({ question: asked, note: "n", opened: undefined, blocked: undefined, focus: undefined })
  assert.match(loose, /没有可挂的 focus/u)

  const settled = askedOutput({
    question: asked,
    note: "n",
    opened: undefined,
    blocked: undefined,
    focus: focus({ id: "f-4", state: "done" }),
  })
  assert.match(settled, /focus f-4 已经结束/u)

  const repeat = alreadyAsked(question({ id: "ask-2", focusId: "f-5", key: "rail" }))
  assert.equal(repeat, "这件事已经在问了：ask-2（focus f-5），key rail，等回答就行；别重复问。")
  assert.equal(alreadyAsked(question({ id: "ask-3" })), "这件事已经在问了：ask-3，等回答就行；别重复问。")
})

test("a stored question is trimmed, clipped and capped at the hard limits before it is written", () => {
  const long = "字".repeat(QUESTION_TEXT_MAX_HARD + 5)
  const draft = questionDraft(
    { text: `  ${long}  `, options: ["", " a ", "b", "c", "d", "e", "f", "g", "h", "i"] },
    AT,
  )
  assert.equal(Array.from(draft.text).length, QUESTION_TEXT_MAX_HARD)
  assert.ok(draft.text.endsWith("…"))
  assert.equal(draft.options, JSON.stringify(["a", "b", "c", "d", "e", "f", "g", "h"]))
  assert.equal(parseQuestionOptions(draft.options).length, QUESTION_OPTIONS_MAX_HARD)
  assert.equal(draft.key, null)
  assert.equal(draft.focusId, null)
  assert.equal(draft.seq, null)
  assert.equal(draft.askedAt, AT.toISOString())
  assert.ok(draft.id.startsWith(`ask-${AT.getTime().toString(36)}-`))
  assert.throws(() => questionDraft({ text: "   " }, AT), /a question needs text/u)

  for (const length of [QUESTION_TEXT_MAX + 1, QUESTION_TEXT_MAX_HARD]) {
    const bufferedText = "字".repeat(length)
    assert.equal(questionDraft({ text: bufferedText }, AT).text, bufferedText)
  }
  const optionOver = "选".repeat(QUESTION_OPTION_MAX_HARD + 1)
  const optionDraft = questionDraft({ text: "long option", options: [optionOver] }, AT)
  const storedOption = parseQuestionOptions(optionDraft.options)[0] ?? ""
  assert.equal(Array.from(storedOption).length, QUESTION_OPTION_MAX_HARD)
  assert.ok(storedOption.endsWith("…"))

  const keyed = questionDraft({ text: "Rail width?", options: [], focusId: "f-1", key: "Rail Width!", seq: 7.9 }, AT)
  assert.equal(keyed.key, "rail-width")
  assert.equal(keyed.focusId, "f-1")
  assert.equal(keyed.seq, 7)
  assert.equal(keyed.options, null)
  assert.equal(newQuestionId(AT).slice(0, 4 + 8).startsWith("ask-"), true)
})

test("two questions are the same question when their text collapses to one key", () => {
  assert.equal(questionKey("  Rail  Width?？ "), "rail width")
  assert.equal(questionSlug("Rail Width?！"), "rail-width")
  assert.equal(questionSlug(""), "")
  const open = [
    question({ id: "ask-a", text: "Rail  Width?" }),
    question({ id: "ask-b", focusId: "f-2", key: "rail-width" }),
  ]
  assert.equal(openQuestionByText(open, "rail width？")?.id, "ask-a")
  assert.equal(openQuestionByText(open, "   ")?.id, undefined)
  assert.equal(openQuestionByKey(open, "Rail Width")?.id, "ask-b")
  assert.equal(openQuestionByKey(open, "")?.id, undefined)
  assert.equal(openQuestionOnFocus(open, "f-2")?.id, "ask-b")
  assert.equal(openQuestionOnFocus(open, "f-3")?.id, undefined)
})

test("a question reads back out of its row, and its note and messages keep the shape the panel shows", () => {
  const row = questionFromRow({
    id: "ask-9",
    text: "要不要合？\n第二行",
    options: '["合","不合"]',
    focus_id: "f-1",
    dedupe_key: "merge",
    seq: 3.9,
    asked_at: AT.toISOString(),
    status: "answered",
    answer: "合",
    closed_at: AT.toISOString(),
    closed_reason: "",
  })
  assert.deepEqual(row, {
    id: "ask-9",
    text: "要不要合？\n第二行",
    options: ["合", "不合"],
    focusId: "f-1",
    key: "merge",
    seq: 3,
    askedAt: AT.toISOString(),
    status: "answered",
    answer: "合",
    closedAt: AT.toISOString(),
    closedReason: undefined,
  })
  assert.equal(questionFromRow({ id: "ask-x", status: "bogus" }).status, "open")
  assert.deepEqual(parseQuestionOptions("not json"), [])
  assert.deepEqual(parseQuestionOptions(7), [])

  assert.equal(questionNote(row), "要不要合？ 第二行")
  assert.equal(formatClosedMessage(row), `[面板] 你关掉了问句 ask-9，没有回答，那件事已停止\n\n问题：要不要合？\n第二行`)
  assert.equal(formatAnswerMessage(row, "合"), `回复问句 ask-9：合\n\n问题：要不要合？\n第二行 [合 / 不合]`)
})

test("the condition refs of the blocked focus rows are deduped, trimmed and sorted", () => {
  const refs = conditionRefsIn([
    { blocked_by: JSON.stringify([condition({ target: " /tmp/b ", expect: " ready " })]) },
    { blocked_by: JSON.stringify([condition({ target: "/tmp/b", expect: "ready" })]) },
    { blocked_by: JSON.stringify([condition({ check: "http", target: "/tmp/a" })]) },
    { blocked_by: "not json" },
    { blocked_by: JSON.stringify([{ kind: "condition", check: "nope", target: "/tmp/c" }]) },
    { blocked_by: JSON.stringify([condition({ target: "   " })]) },
    { blocked_by: JSON.stringify([condition({ target: `/${"x".repeat(500)}` })]) },
    { blocked_by: JSON.stringify([{ kind: "focus", id: "f-1" }]) },
    null,
  ])
  assert.deepEqual(refs, [
    { kind: "condition", check: "file", target: "/tmp/b", expect: "ready" },
    { kind: "condition", check: "http", target: "/tmp/a" },
  ])
  assert.deepEqual(
    refs.map((ref) => conditionKey(ref)),
    ["file|/tmp/b|ready", "http|/tmp/a|"],
  )
  assert.deepEqual(conditionRefsIn([]), [])
})

test("a file condition answers from its pattern, and only reads the file when the pattern needs it", () => {
  let reads = 0
  const read = (): string | undefined => {
    reads += 1
    return "deployed\n"
  }
  assert.deepEqual(patternVerdict(read, undefined), { met: true, detail: "found" })
  assert.deepEqual(patternVerdict(read, ""), { met: true, detail: "found" })
  assert.equal(reads, 0, "an unconditional file condition never opens the file")
  assert.deepEqual(patternVerdict(read, "^deployed"), { met: true, detail: "matched" })
  assert.deepEqual(patternVerdict(read, "^ready"), { met: false, detail: "no match" })
  assert.deepEqual(patternVerdict(read, "("), { met: false, detail: "invalid-expect" })
  assert.equal(reads, 3)
  assert.deepEqual(patternVerdict(() => undefined, "^deployed"), { met: false, detail: "unreadable" })
})

test("an http condition reads its expectation as a status, a json path or a pattern", () => {
  assert.deepEqual(httpVerdict(204, "", undefined), { met: true, detail: "HTTP 204" })
  assert.deepEqual(httpVerdict(500, "", ""), { met: false, detail: "HTTP 500" })
  assert.deepEqual(httpVerdict(201, "", "201"), { met: true, detail: "HTTP 201" })
  assert.deepEqual(httpVerdict(200, "", "status:201"), { met: false, detail: "HTTP 200" })
  const body = JSON.stringify({ deploy: { ready: true, empty: "", notReady: false } })
  assert.deepEqual(httpVerdict(200, body, "json:deploy.ready"), { met: true, detail: "HTTP 200" })
  assert.deepEqual(httpVerdict(200, body, "json:deploy"), { met: true, detail: "HTTP 200" })
  assert.deepEqual(httpVerdict(200, body, "json:deploy.empty"), { met: false, detail: "HTTP 200" })
  assert.deepEqual(httpVerdict(200, body, "json:deploy.notReady"), { met: false, detail: "HTTP 200" })
  assert.deepEqual(httpVerdict(200, body, "json:deploy.missing"), { met: false, detail: "HTTP 200" })
  assert.deepEqual(httpVerdict(200, "not json", "json:"), { met: false, detail: "HTTP 200" })
  assert.deepEqual(httpVerdict(200, body, "ready"), { met: true, detail: "HTTP 200" })
  assert.deepEqual(httpVerdict(200, body, "("), { met: false, detail: "invalid-expect" })
})

test("a command condition only runs a bare allowlisted program", () => {
  const allowlist = ["git", "true"] as const
  assert.deepEqual(commandPlan(condition({ check: "command", target: "git  status " }), allowlist), {
    argv: ["git", "status"],
    refusal: undefined,
  })
  assert.deepEqual(commandPlan(condition({ check: "command", target: "/usr/bin/git log" }), allowlist).argv, [
    "/usr/bin/git",
    "log",
  ])
  assert.deepEqual(commandPlan(condition({ check: "command", target: "rm -rf /" }), allowlist).refusal, {
    met: false,
    detail: "command not allowed: rm",
  })
  assert.deepEqual(commandPlan(condition({ check: "command", target: "git; rm -rf /" }), allowlist).refusal, {
    met: false,
    detail: "refused-target",
  })
  assert.deepEqual(commandPlan(condition({ check: "command", target: "   " }), allowlist).refusal, {
    met: false,
    detail: "refused-target",
  })
  assert.deepEqual(commandVerdict(0), { met: true, detail: "exit=0" })
  assert.deepEqual(commandVerdict(2), { met: false, detail: "exit=2" })
  assert.equal(probeTimeout(undefined, 5_000), 5_000)
  assert.equal(probeTimeout(0, 5_000), 1)
  assert.equal(probeTimeout(12.9, 5_000), 12)
})

test("the probe never asks a signal condition, and reports what it checked and met", async () => {
  const probes: ConditionProbes = {
    file: () => ({ met: true, detail: "found" }),
    http: async () => ({ met: false, detail: "HTTP 500" }),
    command: async () => ({ met: true, detail: "exit=0" }),
  }
  const signal = await probeCondition(condition({ check: "signal", target: "deploy" }), AT, probes)
  assert.deepEqual(signal, {
    key: "signal|deploy|",
    check: "signal",
    target: "deploy",
    met: false,
    detail: "unchecked",
    checkedAt: AT.toISOString(),
  })
  const refs = [
    condition({ check: "signal", target: "deploy" }),
    condition({ target: "/tmp/ready", expect: "ready" }),
    condition({ check: "http", target: "http://local/health" }),
  ]
  assert.deepEqual(
    probeTargets(refs).map((ref) => ref.check),
    ["file", "http"],
  )
  assert.deepEqual(conditionState(refs[1] as ConditionRef, { met: true, detail: "matched" }, AT), {
    key: "file|/tmp/ready|ready",
    check: "file",
    target: "/tmp/ready",
    expect: "ready",
    met: true,
    detail: "matched",
    checkedAt: AT.toISOString(),
  })
  assert.deepEqual(conditionTally([{ ...signal, met: true }]), { checked: 1, met: 1, states: [{ ...signal, met: true }] })
  assert.deepEqual(conditionTally([]), { checked: 0, met: 0, states: [] })
})

test("prose questions are the decision sentences of the turn, and the gate stays quiet once ask_user is used", () => {
  assert.equal(PROSE_QUESTION_GATE_ENABLED, true)
  assert.deepEqual(proseQuestions("先跑测试。要不要我把它接上？另外 Railway 怎么配？"), ["要不要我把它接上？"])
  assert.deepEqual(proseQuestions("`要不要我把它接上？`"), [], "code spans are not prose the model is asking in")
  assert.deepEqual(proseQuestions("见 https://example.com/要不要？"), [])
  assert.deepEqual(proseQuestions("要不要 A？要不要 B？", 1).length, 1)
  assert.deepEqual(proseQuestions("普通陈述。"), [])

  const ask: ProseEvent = {
    seq: 1,
    type: "user_message",
    data: { text: "接着做" },
  }
  const said: ProseEvent = {
    seq: 2,
    type: "assistant_message",
    data: { text: "这一版先不动。要不要我把它接上？" },
  }
  assert.deepEqual(lastTurnProseQuestions([ask, said]), ["要不要我把它接上？"])
  assert.deepEqual(
    lastTurnProseQuestions([ask, said, { seq: 3, type: "tool_call", data: { name: "ask_user" } }]),
    [],
    "a turn that already asked through the tool does not ask twice",
  )
  assert.deepEqual(
    lastTurnProseQuestions([
      ask,
      { seq: 2, type: "assistant_message", data: { text: "x", toolCalls: [{ name: "ask_user" }] } },
      said,
    ]),
    [],
  )
  assert.deepEqual(lastTurnProseQuestions([ask, said], 1), [], "the window opens after the last user message")
  assert.deepEqual(lastTurnProseQuestions([ask, said], 2), ["要不要我把它接上？"])
  assert.deepEqual(lastTurnProseQuestions([ask, said], 3, { enabled: false }), [])
  assert.deepEqual(lastTurnProseQuestions([said]), [], "a turn with no user message asks nothing")
  assert.deepEqual(lastTurnProseQuestions([ask, { seq: 2, type: "assistant_message", data: { text: "  " } }]), [])
})

test("a question keeps its line breaks and markdown inside the raised cap", () => {
  const text = "现状\n\n- 第一项\n- 第二项\n\n请拍板"
  const draft = questionDraft({ text, options: ["第一行\n第二行"] }, AT)
  assert.equal(draft.text, text, "line breaks survive the write")
  assert.equal(draft.options, JSON.stringify(["第一行\n第二行"]), "an option keeps its own lines too")
})
