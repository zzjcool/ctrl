import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createSession, openSession } from "../../src/engine/durable.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { completeFocus, getFocus, listFocus, openQuestionTicket, reconcileTickets, transitionFocus } from "../../src/memory/focus.ts"
import type { BlockedRef, ResolvedRef } from "../../src/memory/focus.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import { schedulerReadiness } from "../../src/server/scheduler.ts"
import {
  QUESTION_ANSWERED,
  QUESTION_OPEN,
  QUESTION_WITHDRAWN,
  WITHDRAWN_QUESTION_FOCUS_REASON,
  answerQuestion,
  createQuestion,
  getQuestion,
  listQuestions,
  questionNote,
  setQuestionFocus,
  findOpenQuestion,
  questionSlug,
} from "../../src/memory/questions.ts"
import { HttpError } from "../../src/server/http.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Harness {
  db: DatabaseSync
  home: string
  notified: string[]
  startTurns: boolean
  close(): void
}

interface Reply {
  status: number
  json: Record<string, any>
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-questions-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    notified: [],
    startTurns: true,
    close() {
      this.db.close()
      rmTreeSync(home)
    },
  }
}

function fakeRequest(body: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

function context(h: Harness): AppContext {
  return {
    agentHome: h.home,
    memory: { handle: () => h.db },
    scheduler: { notify: (source: string) => h.notified.push(source) },
    turns: { start: () => h.startTurns, state: () => ({ running: false }) },
  } as unknown as AppContext
}

async function call(h: Harness, method: string, segments: string[], body?: unknown, query = ""): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const url = new URL(`http://127.0.0.1/api/questions${query}`)
  try {
    await handleMemoryRoutes(fakeRequest(body), response, context(h), url, method, segments)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    status = error.status
    payload = JSON.stringify({ error: error.message })
  }
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

function blockedOn(h: Harness, focusId: string, questionId: string, note: string): void {
  transitionFocus(h.db, {
    id: focusId,
    text: `等 ${questionId}`,
    state: "blocked",
    blockedBy: [{ kind: "user", id: questionId, note }],
  })
}

function metResolve(ref: BlockedRef): ResolvedRef {
  return { kind: ref.kind, id: "id" in ref ? String(ref.id) : "", met: true, detail: "" }
}

async function focusRow(h: Harness, id: string, query = ""): Promise<Record<string, any>> {
  const reply = await call(h, "GET", ["", "focus"], undefined, query)
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  const row = (reply.json.items as Record<string, any>[]).find((item) => item.id === id)
  assert.ok(row !== undefined, `focus ${id} must be on the panel`)
  return row as Record<string, any>
}

test("setQuestionFocus records the focus a question opened", () => {
  const db = openMemoryDb(":memory:")
  const question = createQuestion(db, { text: "问一句" })
  assert.equal(question.focusId, undefined, "a question starts with no focus")
  assert.equal(setQuestionFocus(db, question.id, "foc-1")?.focusId, "foc-1")
  assert.equal(getQuestion(db, question.id)?.focusId, "foc-1")
  assert.equal(setQuestionFocus(db, "ask-missing", "foc-1"), undefined, "a missing question is not invented")
})

test("withdrawing a question drops the focus it held instead of releasing it", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "要不要 force push", focusId: "foc-w" })
    blockedOn(h, "foc-w", question.id, questionNote(question))
    const reply = await call(h, "POST", ["", "questions", question.id, "withdraw"], { reason: "自己看代码就行" })
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    assert.equal(reply.json.question.id, question.id)
    assert.equal(reply.json.question.status, QUESTION_WITHDRAWN)
    assert.equal(reply.json.question.closedReason, "自己看代码就行")
    assert.equal(getQuestion(h.db, question.id)?.status, QUESTION_WITHDRAWN)
    const focus = getFocus(h.db, "foc-w")
    assert.equal(focus?.state, "dropped", "a question closed without an answer stops the work it held")
    assert.equal(focus?.reason, WITHDRAWN_QUESTION_FOCUS_REASON, "the dropped item says why it stopped")
    assert.deepEqual(focus?.blockedBy ?? [], [], "nothing waits on a question nobody will answer")
    assert.deepEqual(
      schedulerReadiness([focus as NonNullable<typeof focus>], metResolve).ready.map((item) => item.id),
      [],
      "even with every ref met, a dropped focus is never dispatched",
    )
    assert.deepEqual(h.notified, ["focus"], "the scheduler is woken once the question closes")
  } finally {
    h.close()
  }
})

test("withdrawing without a reason still closes the question", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "还用做吗" })
    const reply = await call(h, "POST", ["", "questions", question.id, "withdraw"])
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    assert.equal(reply.json.question.status, QUESTION_WITHDRAWN)
    assert.equal(reply.json.question.closedReason, null, "no reason, no closed_reason")
  } finally {
    h.close()
  }
})

test("withdraw only moves an open question and refuses a long reason", async () => {
  const h = harness()
  try {
    const answered = createQuestion(h.db, { text: "已经答过" })
    answerQuestion(h.db, { id: answered.id, answer: "答了" })
    assert.equal(getQuestion(h.db, answered.id)?.status, QUESTION_ANSWERED)
    const closed = await call(h, "POST", ["", "questions", answered.id, "withdraw"])
    assert.equal(closed.status, 404, "an answered question cannot be withdrawn")
    assert.equal(getQuestion(h.db, answered.id)?.status, QUESTION_ANSWERED, "the answer stays")
    assert.equal((await call(h, "POST", ["", "questions", "ask-missing", "withdraw"])).status, 404)

    const open = createQuestion(h.db, { text: "还在等" })
    const refused = await call(h, "POST", ["", "questions", open.id, "withdraw"], { reason: "x".repeat(81) })
    assert.equal(refused.status, 400)
    assert.equal(getQuestion(h.db, open.id)?.status, QUESTION_OPEN, "a refused withdraw leaves the question open")
    const longest = await call(h, "POST", ["", "questions", open.id, "withdraw"], { reason: "x".repeat(80) })
    assert.equal(longest.status, 200, JSON.stringify(longest.json))
    assert.equal(getQuestion(h.db, open.id)?.status, QUESTION_WITHDRAWN)
    assert.equal(h.notified.at(-1), "focus")
  } finally {
    h.close()
  }
})

test("answering a question wakes the scheduler on focus", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "要不要花这笔钱" })
    createSession({ sessionId: "main", home: h.home, cwd: h.home, model: "fake-model" })
    const reply = await call(h, "POST", ["", "questions", question.id, "answer"], { text: "花" })
    assert.equal(reply.status, 202, JSON.stringify(reply.json))
    assert.equal(reply.json.started, true)
    assert.equal(reply.json.question.status, QUESTION_ANSWERED)
    assert.deepEqual(h.notified, ["focus"], "the answer reconciles the focus and then wakes the scheduler")
  } finally {
    h.close()
  }
})

test("the focus view carries the question a user ref waits on", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "要不要 force push", options: ["要", "不要"], focusId: "foc-q" })
    blockedOn(h, "foc-q", question.id, questionNote(question))
    const row = await focusRow(h, "foc-q")
    assert.deepEqual(row.blockedBy, [
      {
        kind: "user",
        id: question.id,
        met: false,
        detail: "要不要 force push",
        question: {
          id: question.id,
          text: "要不要 force push",
          options: ["要", "不要"],
          askedAt: question.askedAt,
          status: QUESTION_OPEN,
        },
      },
    ])
    assert.equal(row.ready, false)
  } finally {
    h.close()
  }
})

test("a question without options adds no options field", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "去哪儿吃饭", focusId: "foc-free" })
    blockedOn(h, "foc-free", question.id, questionNote(question))
    const row = await focusRow(h, "foc-free")
    const carried = (row.blockedBy as Record<string, any>[])[0]?.question as Record<string, unknown>
    assert.equal(carried.text, "去哪儿吃饭")
    assert.equal("options" in carried, false, "an omitted choice stays omitted")
    assert.equal(carried.status, QUESTION_OPEN)
  } finally {
    h.close()
  }
})

test("an answered question carries its answer and its ref reads met", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "要不要 force push", options: ["要", "不要"], focusId: "foc-a" })
    blockedOn(h, "foc-a", question.id, questionNote(question))
    answerQuestion(h.db, { id: question.id, answer: "不要" })
    reconcileTickets({ db: h.db, agentHome: h.home })
    const row = await focusRow(h, "foc-a")
    assert.equal(row.state, "open", "answering releases the work the question held")
    const carried = (row.blockedBy as Record<string, any>[])[0] as Record<string, any>
    assert.equal(carried.met, true, "the ref reads met once the question is answered")
    assert.equal(carried.question.status, QUESTION_ANSWERED)
    assert.equal(carried.question.answer, "不要", "the panel can say what was answered")
  } finally {
    h.close()
  }
})

test("the carried question keeps its full text while the ref detail stays clipped", async () => {
  const h = harness()
  try {
    const long = `要不要 force push 到 main？${"再确认一遍历史的完整性".repeat(10)}`
    assert.ok(long.length > 100 && long.length < 400, "the fixture sits between the note cap and the question cap")
    const question = createQuestion(h.db, { text: long, focusId: "foc-long" })
    blockedOn(h, "foc-long", question.id, questionNote(question))
    const row = await focusRow(h, "foc-long")
    const ref = (row.blockedBy as Record<string, any>[])[0] as Record<string, any>
    assert.equal(ref.detail.length, 80, "the ref note is still the clipped one")
    assert.equal(ref.question.text, long, "the question is carried whole, never clipped twice")
  } finally {
    h.close()
  }
})

test("the other ref kinds keep exactly the keys they had", async () => {
  const h = harness()
  try {
    transitionFocus(h.db, {
      id: "foc-legacy",
      text: "老 ref",
      state: "blocked",
      blockedBy: [{ kind: "user", note: "等我确认一下" }],
    })
    const legacy = await focusRow(h, "foc-legacy")
    assert.deepEqual(legacy.blockedBy, [{ kind: "user", id: "等我确认一下", met: false, detail: "等我确认一下" }])

    transitionFocus(h.db, {
      id: "foc-signal",
      text: "等信号",
      state: "blocked",
      blockedBy: [{ kind: "signal", name: "deploy", until: new Date(Date.now() - 1000).toISOString() }],
    })
    const signal = await focusRow(h, "foc-signal")
    assert.deepEqual(signal.blockedBy, [{ kind: "signal", id: "deploy", met: true, detail: "due" }])
  } finally {
    h.close()
  }
})

test("a withdrawn question takes its focus off the panel instead of handing it back", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "要不要 force push", focusId: "foc-keep" })
    blockedOn(h, "foc-keep", question.id, questionNote(question))
    await call(h, "POST", ["", "questions", question.id, "withdraw"], { reason: "不用了" })
    const withdrawn = await call(h, "GET", ["", "questions"])
    assert.equal(withdrawn.status, 200)
    assert.equal((withdrawn.json.open as unknown[]).length, 0, "a withdrawn question leaves the open list")
    const panel = await call(h, "GET", ["", "focus"])
    assert.equal(panel.status, 200)
    assert.deepEqual(
      (panel.json.items as Record<string, any>[]).map((item) => item.id),
      [],
      "the row it held leaves the panel instead of reopening as work",
    )
    assert.equal(getFocus(h.db, "foc-keep")?.state, "dropped")
  } finally {
    h.close()
  }
})

test("a question nobody can see is adopted onto a decision ticket", async () => {
  const h = harness()
  try {
    const orphan = createQuestion(h.db, { text: "还用做吗" })
    const lost = createQuestion(h.db, { text: "这条还做吗", focusId: "foc-missing" })
    reconcileTickets({ db: h.db, agentHome: h.home })
    const focusId = getQuestion(h.db, orphan.id)?.focusId
    assert.notEqual(focusId, undefined, "the open question is attached to a focus now")
    const focus = getFocus(h.db, String(focusId))
    assert.equal(focus?.kind, "decision")
    assert.equal(focus?.state, "blocked")
    assert.equal(focus?.text, "还用做吗")
    assert.deepEqual(focus?.blockedBy, [{ kind: "user", id: orphan.id, note: "还用做吗" }])
    const row = await focusRow(h, String(focusId))
    assert.equal(row.state, "blocked", "the question reaches the panel that answers it")
    const lostFocusId = getQuestion(h.db, lost.id)?.focusId
    assert.notEqual(lostFocusId, undefined, "a ref to a focus that is gone is adopted too")
    assert.equal(getFocus(h.db, String(lostFocusId))?.state, "blocked")
  } finally {
    h.close()
  }
})

test("a question left on a finished focus is closed instead of adopted back", () => {
  const h = harness()
  try {
    for (const end of ["dropped", "done"] as const) {
      const question = createQuestion(h.db, { text: `方向还要改吗（${end}）`, focusId: `foc-${end}` })
      blockedOn(h, `foc-${end}`, question.id, questionNote(question))
      if (end === "done") completeFocus(h.db, `foc-${end}`)
      else transitionFocus(h.db, { id: `foc-${end}`, state: "dropped", reason: "方向变了" })
      reconcileTickets({ db: h.db, agentHome: h.home })
      reconcileTickets({ db: h.db, agentHome: h.home })
      assert.equal(getQuestion(h.db, question.id)?.focusId, `foc-${end}`, `the question stays on its ${end} focus`)
      assert.equal(getQuestion(h.db, question.id)?.status, QUESTION_WITHDRAWN, `a stale question on a ${end} focus is closed`)
      assert.equal(listFocus(h.db, { limit: "all" }).filter((item) => item.state === "blocked").length, 0)
    }
  } finally {
    h.close()
  }
})

test("a stale open question on a settled focus is withdrawn instead of opening a new ticket", () => {
  const h = harness()
  try {
    blockedOn(h, "foc-old", "ask-old", "旧问句")
    transitionFocus(h.db, { id: "foc-old", state: "dropped", reason: "结束了" })
    const stale = createQuestion(h.db, { text: "accept 里没有可机器执行的检查（command/file/url/git/deploy），不能直接标 done", focusId: "foc-old" })
    reconcileTickets({ db: h.db, agentHome: h.home })
    reconcileTickets({ db: h.db, agentHome: h.home })
    assert.equal(getQuestion(h.db, stale.id)?.status, QUESTION_WITHDRAWN)
    assert.equal(getQuestion(h.db, stale.id)?.focusId, "foc-old")
    assert.deepEqual(listFocus(h.db, { limit: "all" }), [], "no replacement ticket is invented")
  } finally {
    h.close()
  }
})

test("the adoption is idempotent across passes and ticks", () => {
  const h = harness()
  try {
    const orphan = createQuestion(h.db, { text: "还用做吗" })
    reconcileTickets({ db: h.db, agentHome: h.home })
    reconcileTickets({ db: h.db, agentHome: h.home })
    const focusId = getQuestion(h.db, orphan.id)?.focusId
    const rows = listFocus(h.db, { limit: "all" })
    assert.deepEqual(rows.map((item) => item.id), [focusId], "one question, one focus, no row per tick")
  } finally {
    h.close()
  }
})

async function askUser(h: Harness, args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> {
  const result = await createAskTool({ db: h.db }).execute(args, {} as never)
  return result as { ok: boolean; output: string }
}

test("the answered list marks only questions without a live focus as orphan", async () => {
  const h = harness()
  try {
    createQuestion(h.db, { text: "有主问句", focusId: "foc-live" })
    transitionFocus(h.db, { id: "foc-live", text: "有主", accept: "x" })
    const owned = listQuestions(h.db, { status: QUESTION_OPEN })[0]
    assert.ok(owned !== undefined)
    answerQuestion(h.db, { id: owned.id, answer: "有主回答" })
    const bare = createQuestion(h.db, { text: "无主问句" })
    answerQuestion(h.db, { id: bare.id, answer: "无主回答" })
    const lost = createQuestion(h.db, { text: "丢主问句", focusId: "foc-missing" })
    answerQuestion(h.db, { id: lost.id, answer: "丢主回答" })
    const reply = await call(h, "GET", ["", "questions"])
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    const rows = reply.json.answered as Array<Record<string, any>>
    assert.equal(rows.find((row) => row.id === owned.id)?.orphan, false)
    assert.equal(rows.find((row) => row.id === bare.id)?.orphan, true)
    assert.equal(rows.find((row) => row.id === lost.id)?.orphan, true)
  } finally {
    h.close()
  }
})

test("a focus without questions carries no questions key", async () => {
  const h = harness()
  try {
    transitionFocus(h.db, { id: "foc-empty", text: "没有问过", accept: "面板标完成" })
    const row = await focusRow(h, "foc-empty")
    assert.equal(row.questions, undefined)
    assert.equal("questions" in row, false)
  } finally {
    h.close()
  }
})

test("a done focus still carries its answered question", async () => {
  const h = harness()
  try {
    const question = createQuestion(h.db, { text: "要不要 force push", options: ["要", "不要"], focusId: "foc-done" })
    blockedOn(h, "foc-done", question.id, questionNote(question))
    const answered = answerQuestion(h.db, { id: question.id, answer: "不要" })
    assert.ok(answered !== undefined)
    completeFocus(h.db, "foc-done")
    const row = await focusRow(h, "foc-done", "?all=1")
    assert.equal(row.state, "done")
    assert.deepEqual(row.blockedBy, [])
    assert.equal(Array.isArray(row.questions), true)
    assert.equal(row.questions.length, 1)
    const carried = row.questions[0] as Record<string, any>
    assert.deepEqual(
      {
        id: carried.id,
        text: carried.text,
        options: carried.options,
        focusId: carried.focusId,
        askedAt: carried.askedAt,
        status: carried.status,
        answer: carried.answer,
        closedAt: carried.closedAt,
        closedReason: carried.closedReason,
      },
      {
        id: question.id,
        text: "要不要 force push",
        options: ["要", "不要"],
        focusId: "foc-done",
        askedAt: question.askedAt,
        status: QUESTION_ANSWERED,
        answer: "不要",
        closedAt: answered.closedAt,
        closedReason: null,
      },
    )
  } finally {
    h.close()
  }
})

test("an answered question from askUser stays on its decision focus", async () => {
  const h = harness()
  try {
    const result = await askUser(h, { question: "三栏拖动要不要顺带记住宽度？", options: ["要", "不要"] })
    assert.equal(result.ok, true)
    const question = listQuestions(h.db, { status: QUESTION_OPEN })[0]
    assert.ok(question !== undefined)
    const focusId = question.focusId
    assert.ok(focusId !== undefined)
    answerQuestion(h.db, { id: question.id, answer: "要，记住。" })
    reconcileTickets({ db: h.db, agentHome: h.home })
    assert.equal(getFocus(h.db, focusId)?.state, "done")
    const row = await focusRow(h, focusId, "?all=1")
    assert.equal(row.state, "done")
    assert.deepEqual(row.blockedBy, [])
    assert.equal(Array.isArray(row.questions), true)
    assert.equal(row.questions.length, 1)
    const carried = row.questions[0] as Record<string, any>
    assert.equal(carried.id, question.id)
    assert.equal(carried.focusId, focusId)
    assert.equal(carried.status, QUESTION_ANSWERED)
    assert.equal(carried.answer, "要，记住。")
    assert.deepEqual(carried.options, ["要", "不要"])
    assert.equal(typeof carried.closedAt, "string")
    assert.equal(carried.closedReason, null)
  } finally {
    h.close()
  }
})

test("a question asked without a focus id opens a decision ticket of its own", async () => {
  const h = harness()
  try {
    const result = await askUser(h, { question: "三栏拖动要不要顺带记住宽度？" })
    assert.equal(result.ok, true)
    const question = listQuestions(h.db, { status: QUESTION_OPEN })[0]
    assert.ok(question !== undefined)
    const focus = question.focusId === undefined ? undefined : getFocus(h.db, question.focusId)
    assert.equal(focus?.kind, "decision")
    assert.equal(focus?.state, "blocked")
    assert.equal(focus?.text, "三栏拖动要不要顺带记住宽度？")
    assert.deepEqual(focus?.blockedBy, [{ kind: "user", id: question.id, note: questionNote(question) }])
  } finally {
    h.close()
  }
})

test("ask_user rolls back a question when its decision ticket cannot be opened", async () => {
  const h = harness()
  try {
    h.db.exec("CREATE TRIGGER block_focus_insert BEFORE INSERT ON focus BEGIN SELECT RAISE(ABORT, 'focus insert blocked'); END")
    const result = await askUser(h, { question: "没有 focus 能挂吗" })
    assert.equal(result.ok, false)
    assert.match(result.output, /could not be opened/u)
    assert.equal(listQuestions(h.db).length, 0, "the question is rolled back with the failed ticket")
  } finally {
    h.close()
  }
})

test("answering a legacy unowned question adopts it before closing it", async () => {
  const h = harness()
  try {
    createSession({ sessionId: "main", home: h.home, cwd: h.home, model: "fake-model" })
    const question = createQuestion(h.db, { text: "遗留无主问句" })
    const reply = await call(h, "POST", ["", "questions", question.id, "answer"], { text: "现在回答" })
    assert.equal(reply.status, 202, JSON.stringify(reply.json))
    const answered = getQuestion(h.db, question.id)
    assert.equal(answered?.status, QUESTION_ANSWERED)
    assert.ok(answered?.focusId !== undefined, "the answered question gained a focus before closing")
    assert.equal(getFocus(h.db, answered.focusId)?.state, "done")
    const listed = await call(h, "GET", ["", "questions"])
    const row = (listed.json.answered as Array<Record<string, any>>).find((entry) => entry.id === question.id)
    assert.equal(row?.orphan, false, "the answered question is owned now")
  } finally {
    h.close()
  }
})

test("withdrawing a legacy unowned question adopts it before closing it", async () => {
  const h = harness()
  try {
    createSession({ sessionId: "main", home: h.home, cwd: h.home, model: "fake-model" })
    const question = createQuestion(h.db, { text: "遗留无主撤回问句" })
    const reply = await call(h, "POST", ["", "questions", question.id, "withdraw"], { reason: "不问了" })
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    const withdrawn = getQuestion(h.db, question.id)
    assert.equal(withdrawn?.status, QUESTION_WITHDRAWN)
    assert.ok(withdrawn?.focusId !== undefined, "the withdrawn question gained a focus before closing")
    assert.equal(getFocus(h.db, withdrawn.focusId)?.state, "dropped")
  } finally {
    h.close()
  }
})

test("answering a decision ticket closes it instead of handing the question to a worker", async () => {
  const h = harness()
  try {
    await askUser(h, { question: "三栏拖动要不要顺带记住宽度？" })
    const question = listQuestions(h.db, { status: QUESTION_OPEN })[0]
    const focusId = question?.focusId
    assert.ok(focusId !== undefined)
    answerQuestion(h.db, { id: question.id, answer: "要，记住。" })
    reconcileTickets({ db: h.db, agentHome: h.home })
    assert.equal(getFocus(h.db, focusId)?.state, "done")
    const ready = schedulerReadiness([getFocus(h.db, focusId)!], (ref) => ({
      kind: ref.kind,
      id: "id" in ref ? String(ref.id) : "",
      met: true,
      detail: "",
    }))
    assert.deepEqual(ready.ready, [], "a settled decision is never dispatched")
  } finally {
    h.close()
  }
})

test("a trailing question mark does not make it a second question", () => {
  const db = openMemoryDb(":memory:")
  const first = createQuestion(db, { text: "要不要记住宽度" })
  assert.equal(findOpenQuestion(db, "要不要记住宽度？")?.id, first.id, "the trailing mark is punctuation, not content")
  assert.equal(findOpenQuestion(db, "要不要记住宽度?")?.id, first.id)
  assert.equal(findOpenQuestion(db, "要不要记住高度")?.id, undefined)
})

test("dropping a decision ticket closes the question instead of asking it again next tick", () => {
  const db = openMemoryDb(":memory:")
  const question = createQuestion(db, { text: "要不要 force push" })
  const ticket = openQuestionTicket(db, question, new Date())
  assert.ok(ticket !== undefined)
  setQuestionFocus(db, question.id, ticket.id)
  transitionFocus(db, { id: ticket.id, state: "dropped", reason: "不再问了", evidence: ["x"] })
  assert.equal(getQuestion(db, question.id)?.status, QUESTION_WITHDRAWN, "the question dies with its ticket")
  reconcileTickets({ db, agentHome: "/nonexistent-question-home" })
  reconcileTickets({ db, agentHome: "/nonexistent-question-home" })
  const waiting = listFocus(db, { limit: "all" }).filter((item) => item.state === "blocked")
  assert.deepEqual(waiting, [], "a dropped question is never adopted back onto the panel")
})

test("closing a question on the panel tells the agent it was not answered", async () => {
  const h = harness()
  try {
    createSession({ sessionId: "main", home: h.home, cwd: h.home, model: "fake-model" })
    const question = createQuestion(h.db, { text: "要不要 force push", focusId: "foc-closed" })
    blockedOn(h, "foc-closed", question.id, questionNote(question))
    h.startTurns = false
    const reply = await call(h, "POST", ["", "questions", question.id, "withdraw"], { reason: "自己看代码就行" })
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    assert.equal(reply.json.started, false, "no turn was running, so the note lands in the log")
    const texts = openSession("main", { home: h.home })
      .events()
      .map((event) => (event.type === "user_message" ? String((event.data as { text?: string }).text ?? "") : ""))
    assert.ok(
      texts.some((text) => text.includes(`[面板] 你关掉了问句 ${question.id}`)),
      `the agent must learn the question was closed, saw ${JSON.stringify(texts.slice(-3))}`,
    )
  } finally {
    h.close()
  }
})

test("a supplied key is what makes two phrasings the same question", async () => {
  const h = harness()
  try {
    const first = await askUser(h, { question: "桌面三栏拖动要不要记住宽度", key: "rail-width-persist" })
    assert.equal(first.ok, true)
    const second = await askUser(h, { question: "把列宽存到 localStorage 行不行", key: "rail width persist" })
    assert.match(second.output, /这件事已经在问了/u, "the key, not the sentence, is the identity")
    assert.match(second.output, /rail-width-persist/u)
    assert.equal(listQuestions(h.db, { status: QUESTION_OPEN }).length, 1)
    assert.equal(getQuestion(h.db, findOpenQuestion(h.db, "桌面三栏拖动要不要记住宽度")?.id ?? "")?.key, "rail-width-persist")
  } finally {
    h.close()
  }
})

test("a key is a slug, so spacing and case cannot fork it", () => {
  assert.equal(questionSlug("  Rail Width  Persist "), "rail-width-persist")
  assert.equal(questionSlug("rail_width__persist"), "rail-width-persist")
  assert.equal(questionSlug("三栏宽度：记住吗？"), "三栏宽度-记住吗")
  assert.equal(questionSlug("!!!"), "")
})

test("a focus never carries two open questions", async () => {
  const h = harness()
  try {
    transitionFocus(h.db, { id: "foc-one", text: "改设置页", accept: "面板标完成" })
    const first = await askUser(h, { question: "标签要不要并排", focus_id: "foc-one" })
    assert.equal(first.ok, true)
    const second = await askUser(h, { question: "那控件放哪一行", focus_id: "foc-one" })
    assert.match(second.output, /这件事已经在问了/u)
    assert.equal(listQuestions(h.db, { status: QUESTION_OPEN }).length, 1, "one question per focus at a time")
    assert.equal((getFocus(h.db, "foc-one")?.blockedBy ?? []).length, 1)
  } finally {
    h.close()
  }
})

test("an answer reaches the agent even when the focus sweep cannot finish", async () => {
  const h = harness()
  const written: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  try {
    const question = createQuestion(h.db, { text: "要不要现在发版" })
    const ticket = openQuestionTicket(h.db, question)
    assert.ok(ticket !== undefined)
    setQuestionFocus(h.db, question.id, ticket.id)
    const stuck = transitionFocus(h.db, {
      id: "foc-stuck",
      text: "每天都要做的那件事",
      state: "done",
      evidence: ["做过一次"],
      schedule: "every 30m",
      system: true,
      systemKind: "internal-migration",
      systemReason: "test",
    })
    h.db.exec(
      `CREATE TRIGGER foul_focus BEFORE UPDATE ON focus WHEN OLD.id = '${stuck.id}' ` +
        "BEGIN SELECT RAISE(ABORT, 'the focus table is not writable'); END",
    )
    createSession({ sessionId: "main", home: h.home, cwd: h.home, model: "fake-model" })
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    const reply = await call(h, "POST", ["", "questions", question.id, "answer"], { text: "发" })
    assert.equal(reply.status, 202, JSON.stringify(reply.json))
    assert.equal(reply.json.question.status, QUESTION_ANSWERED, "the answer is stored")
    assert.equal(reply.json.started, true, "the turn still starts, so the agent hears the answer")
    const said = written.join("")
    assert.ok(said.includes(question.id), `the report names the question: ${said}`)
    assert.match(said, /could not reconcile its focus/u, said)
  } finally {
    process.stderr.write = original
    h.close()
  }
})
