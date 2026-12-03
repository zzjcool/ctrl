import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import { NOTIFY_SCRIPT, notifyQuestion, questionNotification } from "../../src/server/notify.ts"
import { getFocus, reconcileTickets, resolveRef, transitionFocus } from "../../src/memory/focus.ts"
import {
  QUESTION_ANSWERED,
  QUESTION_OPEN,
  QUESTION_WITHDRAWN,
  answerQuestion,
  createQuestion,
  listQuestions,
  openQuestionCount,
  questionAnswered,
  questionNote,
} from "../../src/memory/questions.ts"
import { appSources } from "./app-source.ts"

function tempHome(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-inbox-"))
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) }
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

test("dropping the focus withdraws its open questions", () => {
  const db = openMemoryDb(":memory:")
  const question = createQuestion(db, { text: "还用做吗", focusId: "foc-c" })
  transitionFocus(db, {
    id: "foc-c",
    text: "会做的活",
    state: "blocked",
    blockedBy: [{ kind: "user", id: question.id, note: questionNote(question) }],
  })
  transitionFocus(db, { id: "foc-c", state: "dropped", reason: "方向变了" })
  const after = listQuestions(db, { status: QUESTION_WITHDRAWN })
  assert.equal(after.length, 1, "the question leaves the inbox instead of waiting forever")
  assert.equal(after[0]?.closedReason, "focus dropped")
  assert.equal(openQuestionCount(db), 0)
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
  assert.match(result.output, /收件箱/)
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

test("a legacy user ref with no id still blocks and still resolves as unanswered", () => {
  const db = blockedOn("foc-e", "ask-legacy")
  const legacy = { kind: "user" as const, note: "等我确认一下" }
  const resolved = resolveRef(db, legacy, Date.now())
  assert.equal(resolved.met, false)
  assert.equal(resolved.detail, "等我确认一下")
})

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("the sidebar carries the inbox and shows the question on the waiting focus row", () => {
  const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
  const appJs = appSources()
  assert.match(html, /data-work-open="inbox"/, "the inbox is a rail row")
  assert.match(html, /id="inbox-list"/, "the inbox has a list to fill")
  assert.doesNotMatch(
    html,
    /id="inbox-block"[^>]* hidden/,
    "the inbox is a place the human checks, so it stays in the rail even at zero",
  )
  assert.match(html, /id="inbox-empty"/, "an empty inbox says so instead of disappearing")
  assert.match(html, /id="status-inbox-item"/, "the bar can show the count without opening the rail")
  assert.doesNotMatch(
    appJs,
    /els\.inboxBlock\.hidden = items\.length === 0/,
    "the rail block must never be hidden by the count again",
  )
  assert.match(appJs, /const QUESTIONS_API = "\/api\/questions"/)
  assert.match(appJs, /\/answer`, \{ method: "POST"/, "answering posts to the question")
  assert.match(appJs, /你回答：\$\{String\(ref\.note \?\? ref\.id/, "the waiting row shows the question, not an empty id")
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
    args.filter((arg, index) => index % 2 === 0).slice(0, NOTIFY_SCRIPT.length),
    NOTIFY_SCRIPT.map(() => "-e"),
    "each script line is passed as -e",
  )
  assert.deepEqual(args.slice(-2), ["ctrl 收件箱", "要不要 force push focus foc-a 在等这一句"])
  assert.equal(
    args.some((arg) => arg.includes('display notification (item 2 of argv)')),
    true,
    "the text travels as an argument, so a quote in the question cannot break the script",
  )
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

function appFunctionSource(name: string): string {
  const source = appSources()
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  const open = source.indexOf("{", start)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) return source.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

class FakeNode {
  tagName: string
  className = ""
  textContent = ""
  hidden = false
  type = ""
  value = ""
  dataset: Record<string, string> = {}
  children: FakeNode[] = []
  constructor(tagName: string) {
    this.tagName = tagName
  }
  appendChild(child: FakeNode): FakeNode {
    this.children.push(child)
    return child
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.children.push(node)
  }
  addEventListener(): void {}
  setAttribute(): void {}
}

function inboxRender(token: string) {
  const els = {
    inboxBlock: new FakeNode("section"),
    inboxCount: new FakeNode("span"),
    inboxEmpty: new FakeNode("p"),
    inboxError: new FakeNode("p"),
    inboxList: new FakeNode("ul"),
    statusInbox: new FakeNode("span"),
    statusInboxItem: new FakeNode("span"),
  }
  const state: Record<string, unknown> = { questions: [], questionsLoaded: true, questionsError: false }
  const document = { createElement: (tag: string) => new FakeNode(tag) }
  const body = [
    appFunctionSource("readQuestions"),
    appFunctionSource("renderQuestions"),
    appFunctionSource("inboxItemEl"),
    "return { renderQuestions, readQuestions }",
  ].join("\n\n")
  const build = new Function(
    "document",
    "els",
    "state",
    "el",
    "countText",
    "shortJobId",
    "timeAgo",
    body,
  ) as (
    document: unknown,
    els: unknown,
    state: unknown,
    el: (tag: string, className?: string, text?: string) => FakeNode,
    countText: (known: boolean, value: number) => string,
    shortJobId: (id: string) => string,
    timeAgo: (value: string) => string,
  ) => { renderQuestions: () => void; readQuestions: (payload: unknown) => unknown[] | null }
  return {
    els,
    state,
    ...build(
      document,
      els,
      state,
      (tag: string, className?: string, text?: string) => {
        const node = new FakeNode(tag)
        if (className) node.className = className
        if (text !== undefined) node.textContent = String(text)
        return node
      },
      (known: boolean, value: number) => (known ? String(value) : "—"),
      (id: string) => id,
      () => "刚刚",
    ),
  }
}

test("an open question reaches the rail list, the empty line steps aside, and the bar shows the count", () => {
  const view = inboxRender("x")
  view.state.questions = [{ id: "ask-1", text: "选 A 还是 B？", options: ["A", "B"], askedAt: new Date().toISOString() }]
  view.renderQuestions()
  assert.equal(view.els.inboxList.children.length, 1, "the question is in the rail")
  assert.equal(view.els.inboxList.children[0]?.children[0]?.textContent, "选 A 还是 B？")
  assert.equal(
    view.els.inboxCount.textContent,
    "",
    "the rail counter waits for the counts reply; this render only fills the panel",
  )
  assert.equal(view.els.inboxEmpty.hidden, true, "no empty line while something waits")
  assert.equal(view.els.statusInboxItem.hidden, false, "the bar carries the count on a phone")
  assert.equal(view.els.statusInbox.textContent, "1")
  assert.equal(view.els.inboxBlock.hidden, false, "the rail block is a place, it never disappears")
})

test("an empty inbox keeps the block, says so, and hides the bar badge", () => {
  const view = inboxRender("x")
  view.state.questions = []
  view.renderQuestions()
  assert.equal(view.els.inboxList.children.length, 0)
  assert.equal(view.els.inboxBlock.hidden, false, "an empty inbox is still a place you can look at")
  assert.equal(view.els.inboxEmpty.hidden, false, "and it says it is empty")
  assert.equal(view.els.statusInboxItem.hidden, true, "no badge for zero")
})

test("the payload reader drops anything without an id", () => {
  const view = inboxRender("x")
  const items = view.readQuestions({ open: [{ id: "ask-1", text: "a" }, null, { text: "no id" }], count: 1 })
  assert.deepEqual(items?.map((item) => (item as { id: string }).id), ["ask-1"])
  assert.equal(view.readQuestions({}), null, "a payload without a list is not an empty inbox")
})
