import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import { findFocusByKey } from "../../src/memory/focus-lookup.ts"
import { NOTIFY_SCRIPT, notifyQuestion, questionNotification } from "../../src/server/notify.ts"
import { decisionTicketKey, formatFocusLine, getFocus, listFocus, openQuestionTicket, reconcileTickets, resolveRef, staleFocusLines, transitionFocus, WAITING_QUESTION_MAX } from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import {
  QUESTION_ANSWERED,
  QUESTION_FOCUS_ACCEPT,
  QUESTION_FOCUS_TEXT_MAX,
  QUESTION_OPEN,
  QUESTION_WITHDRAWN,
  answerQuestion,
  createQuestion,
  listQuestions,
  openQuestionCount,
  questionAnswered,
  questionNote,
} from "../../src/memory/questions.ts"
import { appSources, moduleText } from "./app-source.ts"
import { rmTreeSync } from "../support/scratch.ts"

function tempHome(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-inbox-"))
  return { home, cleanup: () => rmTreeSync(home) }
}

function blockedOn(focusId: string, questionId: string) {
  const db = openMemoryDb(":memory:")
  const note = "要不要 force push"
  transitionFocus(db, { id: focusId, text: "改图标", state: "blocked", blockedBy: [{ kind: "user", id: questionId, note }] })
  return db
}

test("a question is stored open and answered once", () => {
  const db = openMemoryDb(":memory:")
  const question = createQuestion(db, { text: "  要不要连设置行一起改  ", options: ["A 只改连接行", "B 两行一起"], focusId: "foc-1" })
  assert.match(question.id, /^ask-/)
  assert.equal(question.text, "要不要连设置行一起改")
  assert.deepEqual(question.options, ["A 只改连接行", "B 两行一起"])
  assert.equal(question.status, QUESTION_OPEN)
  assert.equal(question.focusId, "foc-1")
  assert.equal(openQuestionCount(db), 1)

  const answered = answerQuestion(db, { id: question.id, answer: "B" })
  assert.equal(answered?.status, QUESTION_ANSWERED)
  assert.equal(answered?.answer, "B")
  assert.equal(openQuestionCount(db), 0)
  assert.equal(questionAnswered(db, question.id), true, "a closed question satisfies its reference")
  assert.equal(answerQuestion(db, { id: question.id, answer: "再说一次" }), undefined, "a closed question cannot be answered twice")
})

test("a question without text is refused", () => {
  const db = openMemoryDb(":memory:")
  assert.throws(() => createQuestion(db, { text: "   " }), /needs text/)
})

test("answering the question unblocks the focus on the next reconcile", () => {
  const db = openMemoryDb(":memory:")
  const question = createQuestion(db, { text: "要不要 force push", focusId: "foc-a" })
  transitionFocus(db, {
    id: "foc-a",
    text: "改图标",
    state: "blocked",
    blockedBy: [{ kind: "user", id: question.id, note: questionNote(question) }],
  })
  const ref = getFocus(db, "foc-a")?.blockedBy?.[0]
  assert.equal(ref?.kind, "user")
  assert.equal(resolveRef(db, ref!, Date.now()).met, false, "an open question is not met")
  assert.equal(resolveRef(db, ref!, Date.now()).detail, "要不要 force push")

  answerQuestion(db, { id: question.id, answer: "可以" })
  assert.equal(resolveRef(db, ref!, Date.now()).met, true, "an answered question is met")

  const result = reconcileTickets({ db, agentHome: "/nonexistent-inbox-home" })
  assert.ok(
    result.changed.some((change) => change.id === "foc-a" && change.to === "open"),
    `the focus should reopen, saw ${JSON.stringify(result.changed)}`,
  )
  assert.equal(getFocus(db, "foc-a")?.state, "open")
})

test("two questions on one focus keep it blocked until both are answered", () => {
  const db = openMemoryDb(":memory:")
  const first = createQuestion(db, { text: "第一问", focusId: "foc-b" })
  const second = createQuestion(db, { text: "第二问", focusId: "foc-b" })
  transitionFocus(db, {
    id: "foc-b",
    text: "两问",
    state: "blocked",
    blockedBy: [
      { kind: "user", id: first.id, note: first.text },
      { kind: "user", id: second.id, note: second.text },
    ],
  })
  answerQuestion(db, { id: first.id, answer: "好" })
  reconcileTickets({ db, agentHome: "/nonexistent-inbox-home" })
  assert.equal(getFocus(db, "foc-b")?.state, "blocked", "one answer is not enough")

  answerQuestion(db, { id: second.id, answer: "好" })
  reconcileTickets({ db, agentHome: "/nonexistent-inbox-home" })
  assert.equal(getFocus(db, "foc-b")?.state, "open")
})

test("dropping the focus leaves its open questions in the inbox", () => {
  const db = openMemoryDb(":memory:")
  const question = createQuestion(db, { text: "还用做吗", focusId: "foc-c" })
  transitionFocus(db, {
    id: "foc-c",
    text: "会做的活",
    state: "blocked",
    blockedBy: [{ kind: "user", id: question.id, note: questionNote(question) }],
  })
  transitionFocus(db, { id: "foc-c", state: "dropped", reason: "方向变了" })
  const open = listQuestions(db, { status: QUESTION_OPEN })
  assert.equal(open.length, 1, "the question stays in the inbox until a human answers or withdraws it")
  assert.equal(open[0]?.id, question.id)
  assert.equal(open[0]?.status, QUESTION_OPEN, "dropping the focus never answers the question for the human")
  assert.equal(open[0]?.closedReason, undefined, "a dropped focus leaves closed_reason empty")
  assert.equal(openQuestionCount(db), 1)
  assert.equal(listQuestions(db, { status: QUESTION_WITHDRAWN }).length, 0, "nothing is withdrawn behind the human's back")
})

test("the inbox survives a reopen", () => {
  const { home, cleanup } = tempHome()
  try {
    const file = path.join(home, "memory.db")
    const first = openMemoryDb(file)
    const question = createQuestion(first, { text: "重启后还记得吗" })
    first.close()
    const second = openMemoryDb(file)
    const open = listQuestions(second, { status: QUESTION_OPEN })
    assert.equal(open.length, 1)
    assert.equal(open[0]?.id, question.id)
    assert.equal(open[0]?.text, "重启后还记得吗")
    second.close()
  } finally {
    cleanup()
  }
})

test("ask_user records the question and blocks the focus it names", async () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-d", text: "连设置行一起改", state: "doing", evidence: ["开始"] })
  const tool = createAskTool({ db, lastSeq: () => 42 })
  const result = await tool.execute(
    { question: "设置行要不要一起改？", options: ["只改连接行", "两行一起"], focus_id: "foc-d" },
    { cwd: "/w", allowBash: false, timeoutMs: 1000, maxOutputChars: 2000 },
  )
  assert.equal(result.ok, true, result.output)
  const open = listQuestions(db, { status: QUESTION_OPEN })
  assert.equal(open.length, 1)
  assert.equal(open[0]?.seq, 42)
  const focus = getFocus(db, "foc-d")
  assert.equal(focus?.state, "blocked", "the named focus waits")
  assert.equal(focus?.blockedBy?.[0]?.kind, "user")
  assert.match(result.output, /已挂到 focus foc-d/)
})

test("ask_user without a focus_id opens a focus item and blocks it on the question", async () => {
  const db = openMemoryDb(":memory:")
  const tool = createAskTool({ db, lastSeq: () => 7 })
  const result = await tool.execute(
    { question: "要不要现在花这笔钱？" },
    { cwd: "/w", allowBash: false, timeoutMs: 1000, maxOutputChars: 2000 },
  )
  assert.equal(result.ok, true, result.output)
  const [question] = listQuestions(db, { status: QUESTION_OPEN })
  assert.ok(question !== undefined, "the question is recorded")
  assert.notEqual(question.focusId, undefined, "the question knows the focus it opened")
  const focus = getFocus(db, String(question.focusId))
  assert.ok(focus !== undefined, "a question always lands on a focus item")
  assert.equal(focus.state, "blocked")
  assert.equal(focus.kind, "decision", "a question is a decision ticket, so it closes itself when answered")
  assert.equal(focus.source, "agent")
  assert.equal(focus.text, "要不要现在花这笔钱？")
  assert.equal(focus.accept, QUESTION_FOCUS_ACCEPT)
  assert.deepEqual(focus.blockedBy, [{ kind: "user", id: question.id, note: "要不要现在花这笔钱？" }])
  assert.match(result.output, new RegExp(`已开 focus ${focus.id}`))
})

test("ask_user squeezes a long question into the focus text", async () => {
  const db = openMemoryDb(":memory:")
  const long = `要不要 force push 到 main？这会改写三个提交，让远端历史分叉，还要通知所有协作者重新拉取；${"再确认一次".repeat(20)}`
  assert.ok(long.length > QUESTION_FOCUS_TEXT_MAX, "the fixture is longer than the focus text cap")
  const tool = createAskTool({ db })
  const result = await tool.execute(
    { question: long },
    { cwd: "/w", allowBash: false, timeoutMs: 1000, maxOutputChars: 2000 },
  )
  assert.equal(result.ok, true, result.output)
  const [question] = listQuestions(db, { status: QUESTION_OPEN })
  const focus = getFocus(db, String(question?.focusId))
  assert.equal(focus?.text.length, QUESTION_FOCUS_TEXT_MAX, "the one-line question is clipped to 120 characters")
  assert.equal(focus?.text.endsWith("…"), true)
  assert.equal(focus?.text.includes("\n"), false)
})

test("ask_user refuses a focus that does not exist", async () => {
  const db = openMemoryDb(":memory:")
  const tool = createAskTool({ db })
  const result = await tool.execute(
    { question: "问一句", focus_id: "foc-missing" },
    { cwd: "/w", allowBash: false, timeoutMs: 1000, maxOutputChars: 2000 },
  )
  assert.equal(result.ok, false)
  assert.equal(openQuestionCount(db), 0, "no question is recorded for a focus that is not there")
})

test("asking the same question twice keeps one question and one focus", async () => {
  const db = openMemoryDb(":memory:")
  const tool = createAskTool({ db })
  const context = { cwd: "/w", allowBash: false, timeoutMs: 1000, maxOutputChars: 2000 }
  const first = await tool.execute({ question: "要不要现在花这笔钱" }, context)
  const second = await tool.execute({ question: "  要不要现在花这笔钱。 " }, context)
  assert.equal(first.ok, true, first.output)
  assert.equal(second.ok, true, second.output)
  const rows = listQuestions(db)
  assert.equal(rows.length, 1, "one question, whatever the punctuation says")
  const question = rows[0]
  assert.ok(question !== undefined)
  assert.notEqual(question.focusId, undefined)
  assert.match(second.output, new RegExp(`这件事已经在问了：${question.id}`), second.output)
  assert.match(second.output, new RegExp(`（focus ${question.focusId}）`), "the reply names the focus the first ask opened")
  const focus = listFocus(db, { limit: "all" })
  assert.deepEqual(focus.map((item) => item.id), [question.focusId], "one focus, never a second twin")
  assert.deepEqual(focus[0]?.blockedBy, [{ kind: "user", id: question.id, note: question.text }], "the first question keeps the only ref")

  const third = await tool.execute({ question: "要不要现在改这笔预算？" }, context)
  assert.equal(third.ok, true, third.output)
  assert.equal(listQuestions(db, { status: QUESTION_OPEN }).length, 2, "a different question is a new question")
})

test("a decision ticket carries the question key, and the same question never opens a second row", () => {
  const db = openMemoryDb(":memory:")
  try {
    const keyed = createQuestion(db, { text: "要不要把侧栏改成单层", key: "rail-nav" })
    const first = openQuestionTicket(db, keyed)
    assert.ok(first !== undefined)
    assert.equal(findFocusByKey(db, decisionTicketKey("rail-nav"))?.id, first.id)
    const second = openQuestionTicket(db, createQuestion(db, { text: "侧栏的单层导航要不要现在上", key: "rail-nav" }))
    assert.equal(second?.id, first.id, "the same decision is the same row")
    assert.equal(listFocus(db, { limit: "all" }).length, 1)

    const plain = createQuestion(db, { text: "没有 key 的问句" })
    const unkeyed = openQuestionTicket(db, plain)
    assert.equal(unkeyed?.key, undefined, "a question without a key leaves the ticket unkeyed")
  } finally {
    db.close()
  }
})

test("a stale decision ticket is not listed as the agent's debt", () => {
  const db = openMemoryDb(":memory:")
  const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000)
  const question = createQuestion(db, { text: "还用做吗" })
  transitionFocus(db, {
    id: "foc-decision",
    text: "还用做吗",
    kind: "decision",
    state: "blocked",
    blockedBy: [{ kind: "user", id: question.id, note: "还用做吗" }],
    now: old,
  })
  transitionFocus(db, { id: "foc-task", text: "改图标", state: "open", accept: "面板上一起改完", now: old })
  const lines = staleFocusLines(db)
  assert.equal(lines.length, 1, "three days on a question is not a debt the agent may drop")
  assert.match(lines[0] ?? "", /foc-task/, "the work the agent owns is still named")
})

test("a legacy user ref with no id still blocks and still resolves as unanswered", () => {
  const db = blockedOn("foc-e", "ask-legacy")
  const legacy = { kind: "user" as const, note: "等我确认一下" }
  const resolved = resolveRef(db, legacy, Date.now())
  assert.equal(resolved.met, false)
  assert.equal(resolved.detail, "等我确认一下")
})

test("the prompt line names the question a blocked focus waits on", () => {
  const db = openMemoryDb(":memory:")
  const long = "要不要 force push 到 main？这会改写三个提交，让远端历史分叉，还要通知所有协作者重新拉取，落库前得再确认一遍"
  assert.ok(long.length > WAITING_QUESTION_MAX, "the fixture is longer than the suffix cap")
  const question = createQuestion(db, { text: long, focusId: "foc-p" })
  transitionFocus(db, {
    id: "foc-p",
    text: "发版",
    state: "blocked",
    blockedBy: [{ kind: "user", id: question.id, note: questionNote(question) }],
  })
  const now = new Date()
  const line = formatFocusLine(getFocus(db, "foc-p") as FocusItem, now)
  assert.match(line, new RegExp(` 等用户回答：${long.slice(0, WAITING_QUESTION_MAX)}`), line)
  assert.equal(line.split("等用户回答").length, 2, "the question is named once")
  assert.match(line, / why=依赖 等你回答：/u, "the line carries the stored why after the question")

  transitionFocus(db, {
    id: "foc-legacy",
    text: "老 ref",
    state: "blocked",
    blockedBy: [{ kind: "user", note: "等我确认一下" }],
  })
  const legacy = formatFocusLine(getFocus(db, "foc-legacy") as FocusItem, now)
  assert.match(legacy, /（0-1d, no evidence）/, "the age and evidence stay where they were")
  assert.equal(legacy.includes("等用户回答"), false, "a ref with no question id adds no question suffix")
  assert.match(legacy, / why=依赖 等你回答：等我确认一下/u, "the blocked row still says what stops it")

  transitionFocus(db, { id: "foc-doing", text: "在做的", state: "doing", evidence: ["开工"] })
  const doing = formatFocusLine(getFocus(db, "foc-doing") as FocusItem, now)
  assert.match(doing, /（0-1d, evidence: 开工）$/, "only a blocked row names what it waits on")
})

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("the questions reach the focus panel instead of an inbox rail row", () => {
  const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
  const focusJs = moduleText("focus.js")
  const appJs = appSources()
  assert.equal((html.match(/data-work-open="/g) ?? []).length, 8, "the rail carries eight rows: focus, roles, machines, capabilities, triggers, memory, observe and settings")
  assert.doesNotMatch(html, /data-work-open="inbox"/, "收件箱 is no longer a place of its own")
  assert.doesNotMatch(html, /id="inbox-list"|id="inbox-block"|id="inbox-empty"|id="status-inbox-item"/, "the inbox page and its bar badge left with the row")
  assert.doesNotMatch(html, /data-work-page="inbox"/, "the work column has no inbox page")
  assert.match(html, /id="focus-wait"/, "the focus panel carries the questions that wait for a human")
  assert.match(appJs, /const QUESTIONS_API = "\/api\/v1\/questions"/)
  assert.match(focusJs, /\/answer`, \{ method: "POST"/, "answering posts to the question")
  assert.match(focusJs, /\/withdraw`, \{ method: "POST"/, "closing posts to the question")
  assert.match(focusJs, /reason: t\("focus\.closed-in-panel"\)/, "a question closed from the panel says where it was closed")
  assert.match(focusJs, /el\("button", "focus-close", t\("focus\.don-t-answer-stop-it"\)\)/, "the button says what closing does to the work")
  assert.doesNotMatch(focusJs, /close\.title\s*=/, "the close button carries no native title")
  assert.match(focusJs, /close\.setAttribute\("aria-label", t\("focus\.don-t-answer-stop-close-this-question-and-dr"\)\)/, "the accessible name spells the consequence out")
  assert.match(focusJs, /t\("focus\.your-answer-0", \[String\(ref\.note \?\? ref\.id/, "the waiting row shows the question, not an empty id")
  assert.doesNotMatch(appJs, /els\.inboxBlock|statusInbox|inboxItemEl|renderQuestions|readQuestions|refreshQuestions/, "the inbox renderer left no wiring behind")
})

test("the question is announced once, through osascript, without string interpolation", () => {
  const calls: Array<{ file: string; args: string[] }> = []
  const sent = notifyQuestion(questionNotification("要不要 force push", "focus foc-a 在等这一句"), {
    platform: "darwin",
    exec: (file, args) => calls.push({ file, args }),
  })
  assert.equal(sent, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.file, "osascript")
  const args = calls[0]?.args ?? []
  assert.deepEqual(
    args.filter((_arg, index) => index % 2 === 0).slice(0, NOTIFY_SCRIPT.length),
    NOTIFY_SCRIPT.map(() => "-e"),
    "each script line is passed as -e",
  )
  assert.deepEqual(args.slice(-2), ["ctrl 有问题等你", "要不要 force push focus foc-a 在等这一句"])
  assert.equal(
    args.some((arg) => arg.includes('display notification (item 2 of argv)')),
    true,
    "the text travels as an argument, so a quote in the question cannot break the script",
  )
})

test("the heartbeat reads its stale list from staleFocusItems and hands the rows themselves over", () => {
  const serverText = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(
    serverText,
    /staleFocus: \(\) => withDb\(memory, \[\] as FocusItem\[\], \(db\) => staleFocusItems\(db\)\)/,
    "the wiring hands the heartbeat the stale rows, not their rendered lines",
  )
  assert.match(serverText, /\bstaleFocusItems\b/, "the server imports the item reader")
  assert.doesNotMatch(serverText, /staleFocusTexts/, "the rendered-line dep is gone")
  const heartbeatText = readFileSync(path.join(repoRoot, "src/server/heartbeat.ts"), "utf8")
  assert.match(
    heartbeatText,
    /staleFocus: deps\.staleFocus === undefined \? \[\] : deps\.staleFocus\(\)/,
    "the heartbeat still asks for that list",
  )
  assert.doesNotMatch(heartbeatText, /staleFocusTexts/, "the heartbeat no longer knows the rendered-line dep")
})

test("a notification outside macOS is skipped instead of failing the tool", () => {
  let called = 0
  const sent = notifyQuestion(questionNotification("问一句"), { platform: "linux", exec: () => (called += 1) })
  assert.equal(sent, false)
  assert.equal(called, 0)
})

test("ask_user announces the new question", async () => {
  const db = openMemoryDb(":memory:")
  const asked: string[] = []
  const tool = createAskTool({ db, onQuestionAsked: (question) => asked.push(question.text) })
  await tool.execute(
    { question: "要不要现在花这笔钱" },
    { cwd: "/w", allowBash: false, timeoutMs: 1000, maxOutputChars: 2000 },
  )
  assert.deepEqual(asked, ["要不要现在花这笔钱"])
})
