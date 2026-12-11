import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FOCUS_TRANSITIONS, FocusError, getFocus, listFocus, openQuestionTicket, reconcileTickets, transitionFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import { QUESTION_ANSWERED, QUESTION_OPEN, QUESTION_WITHDRAWN, answerQuestion, createQuestion, getQuestion, setQuestionFocus } from "../../src/memory/questions.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-12-06T07:00:00.000Z")

function codeOf(run: () => unknown): { code?: string; message?: string } {
  try {
    run()
  } catch (error) {
    if (error instanceof FocusError) return { code: error.code, message: error.message }
    return { code: "unexpected", message: error instanceof Error ? error.message : String(error) }
  }
  return {}
}

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-focus-blocked-done-"))
}

function ticket(db: ReturnType<typeof openMemoryDb>, asked: string): { focusId: string; questionId: string } {
  const question = createQuestion(db, { text: asked, now: NOW })
  const opened = openQuestionTicket(db, question, NOW)
  assert.ok(opened !== undefined)
  setQuestionFocus(db, question.id, opened.id)
  return { focusId: opened.id, questionId: question.id }
}

test("the table lets a caller settle a parked ticket instead of dropping it", () => {
  assert.deepEqual(
    FOCUS_TRANSITIONS.blocked,
    ["doing", "done", "dropped"],
    "a park is released by a retry, settled by the answer, or dropped",
  )
  const db = openMemoryDb(":memory:")
  try {
    const decision = ticket(db, "要不要记住宽度")
    const settled = transitionFocus(db, {
      id: decision.focusId,
      state: "done",
      evidence: [{ kind: "job", id: "job-1" }],
      now: NOW,
    })
    assert.equal(settled.state, "done")
    assert.equal(getFocus(db, decision.focusId)?.state, "done", "the answer settles the ticket it held")
  } finally {
    db.close()
  }
})

test("settling a ticket keeps the question it held and never parks it again", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  try {
    const decision = ticket(db, "要不要 force push")
    transitionFocus(db, { id: decision.focusId, state: "done", evidence: ["用户在聊天里说了可以"], now: NOW })
    assert.equal(getQuestion(db, decision.questionId)?.status, QUESTION_ANSWERED, "a settled ticket leaves an answered record")
    reconcileTickets({ db, agentHome: dir, now: NOW })
    reconcileTickets({ db, agentHome: dir, now: NOW })
    assert.deepEqual(
      listFocus(db, { limit: "all" }).filter((item) => item.state === "blocked"),
      [],
      "a settled question is not adopted back onto the panel",
    )
  } finally {
    rmTreeSync(dir)
    db.close()
  }
})

test("dropping a ticket leaves an answered question answered", () => {
  const db = openMemoryDb(":memory:")
  try {
    const decision = ticket(db, "要不要删掉这个面板")
    answerQuestion(db, { id: decision.questionId, answer: "删", now: NOW })
    transitionFocus(db, {
      id: decision.focusId,
      state: "dropped",
      reason: "已按回答处理完",
      blockedBy: [],
      evidence: ["答过了"],
      now: NOW,
    })
    assert.equal(getQuestion(db, decision.questionId)?.status, QUESTION_ANSWERED, "the answer is the record, so it stays")
    assert.equal(getQuestion(db, decision.questionId)?.answer, "删")
  } finally {
    db.close()
  }
})

test("dropping a ticket still withdraws the question nobody answered", () => {
  const db = openMemoryDb(":memory:")
  try {
    const decision = ticket(db, "要不要 force push")
    assert.equal(getQuestion(db, decision.questionId)?.status, QUESTION_OPEN)
    transitionFocus(db, {
      id: decision.focusId,
      state: "dropped",
      reason: "不再问了",
      blockedBy: [],
      evidence: ["x"],
      now: NOW,
    })
    assert.equal(getQuestion(db, decision.questionId)?.status, QUESTION_WITHDRAWN, "an unanswered question dies with its ticket")
  } finally {
    db.close()
  }
})

test("opening up the park edge leaves the rest of the machine alone", () => {
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, { id: "foc-new", text: "刚记下", accept: "做完", now: NOW })
    const skipped = codeOf(() => transitionFocus(db, { id: "foc-new", state: "done", evidence: ["x"], now: NOW }))
    assert.equal(skipped.code, "illegal-transition", "open still cannot reach done directly")
    assert.match(String(skipped.message), /from open to done/u)

    upsertFocusStrict(db, { id: "foc-finished", text: "做完了", accept: "做完", state: "done", evidence: ["x"], now: NOW })
    const reopened = codeOf(() => transitionFocus(db, { id: "foc-finished", state: "doing", evidence: ["x"], now: NOW }))
    assert.equal(reopened.code, "illegal-transition", "a terminal state still only reopens")
    assert.match(String(reopened.message), /from done to doing/u)
    assert.equal(getFocus(db, "foc-finished")?.state, "done", "a refused move writes nothing")
  } finally {
    db.close()
  }
})
