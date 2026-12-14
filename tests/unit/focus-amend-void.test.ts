import assert from "node:assert/strict"
import { test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { questionNote } from "../../src/kernel/ask/questions.ts"
import type { BlockedRef, FocusItem } from "../../src/kernel/focus/types.ts"
import { readyQueue } from "../../src/kernel/schedule/readiness.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { amendFocus, createFocusAmendTool } from "../../src/memory/focus-amend.ts"
import { listFocusRevisions } from "../../src/memory/focus-ledger.ts"
import { resolveRef } from "../../src/memory/focus-resolve.ts"
import { answerQuestion, createQuestion, getQuestion, setQuestionFocus } from "../../src/memory/questions.ts"
import type { MemoryDb } from "../../src/memory/store-ask.ts"

function context(): ToolContext {
  return { cwd: "/tmp", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

function ready(db: MemoryDb, item: FocusItem): boolean {
  const resolve = (ref: BlockedRef) => resolveRef({ db }, ref)
  return readyQueue([item], resolve).some((entry) => entry.id === item.id)
}

interface Stuck {
  focus: FocusItem
  questionId: string
}

function stuckOnQuestion(db: MemoryDb, id: string, text: string, question: string): Stuck {
  const asked = createQuestion(db, { text: question, focusId: id })
  const focus = upsertFocus(db, {
    id,
    text,
    title: "magpie 迁移",
    state: "blocked",
    why: `等你回答：${questionNote(asked)}`,
    blockedBy: [{ kind: "user", id: asked.id, note: questionNote(asked) }],
  })
  return { focus, questionId: asked.id }
}

function evidenceOf(item: FocusItem | undefined): string[] {
  return (item?.evidence ?? []).filter((entry): entry is string => typeof entry === "string")
}

test("an amend voids the question holding the item, and the scheduler sees the item ready again", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const stuck = stuckOnQuestion(
      db,
      "foc-stuck",
      "把 magpie 从 sg2 迁到 sg",
      "阶段 1/4 prep 已完成，要不要进阶段 2？",
    )
    assert.equal(ready(db, stuck.focus), false, "a blocked item is not dispatched")

    const changed: string[] = []
    const tool = createFocusAmendTool({ db, onFocusChange: (id) => changed.push(id) })
    const result = await tool.execute(
      { focus_id: stuck.focus.id, text: "授权阶段 2：复用 sg 现有 cloudflared.service，不新建进程" },
      context(),
    )
    assert.equal(result.ok, true, result.output)
    const revision = listFocusRevisions(db, stuck.focus.id)[0]
    assert.ok(revision !== undefined)
    assert.match(result.output, new RegExp(`已作废卡住它的问句 ${stuck.questionId}`))

    const after = getFocus(db, stuck.focus.id)
    assert.ok(after !== undefined)
    assert.equal(after.state, "open", "the item is released the moment the instruction lands")
    assert.deepEqual(after.blockedBy ?? [], [], "the superseded question is no longer a dependency")
    assert.equal(after.why, undefined, "the stale waiting reason goes with the question")
    assert.equal(ready(db, after), true, "the scheduler can pick the item up now")

    const closed = getQuestion(db, stuck.questionId)
    assert.equal(closed?.status, "withdrawn", "the question is voided, never left waiting on the panel")
    assert.match(closed?.closedReason ?? "", /focus_amend/)
    assert.match(closed?.closedReason ?? "", new RegExp(revision.id))
    assert.ok(
      evidenceOf(after).some((line) => line.includes(`作废问句 ${stuck.questionId}`)),
      "the withdrawal stays visible in the item's evidence",
    )
    assert.deepEqual(changed, [stuck.focus.id], "the scheduler is nudged at once")
  } finally {
    db.close()
  }
})

test("the amend outcome names the voided questions for the route and the CLI", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const stuck = stuckOnQuestion(db, "foc-strctured", "迁移", "要不要开始？")
    const outcome = await amendFocus({ db }, { focusId: stuck.focus.id, text: "开始吧" })
    assert.equal(outcome.failure, undefined, outcome.message)
    assert.deepEqual(outcome.voidedQuestions, [stuck.questionId])
    assert.equal(outcome.state, "open")
  } finally {
    db.close()
  }
})

test("every item holding a voided question is released, not only the amended one", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const asked = createQuestion(db, { text: "共用的问句" })
    const ref: BlockedRef = { kind: "user", id: asked.id, note: questionNote(asked) }
    const ticket = upsertFocus(db, {
      id: "foc-shared-ticket",
      text: "共用问句",
      title: "问句待答",
      kind: "decision",
    })
    transitionFocus(db, { id: ticket.id, state: "blocked", blockedBy: [ref] })
    const other = upsertFocus(db, {
      id: "foc-shared-work",
      text: "另一条也在等",
      title: "等同一句",
      state: "blocked",
      why: "等你回答",
      blockedBy: [ref],
    })
    const amended = upsertFocus(db, {
      id: "foc-shared-amended",
      text: "这条收到新指令",
      title: "新指令",
      state: "blocked",
      why: "等你回答",
      blockedBy: [ref],
    })
    const tool = createFocusAmendTool({ db })
    const result = await tool.execute({ focus_id: amended.id, text: "按新方案做" }, context())
    assert.equal(result.ok, true, result.output)
    assert.equal(getQuestion(db, asked.id)?.status, "withdrawn")
    assert.equal(getFocus(db, amended.id)?.state, "open")
    assert.equal(getFocus(db, other.id)?.state, "open", "the other waiter is not left on a dead question")
    assert.deepEqual(getFocus(db, other.id)?.blockedBy ?? [], [])
    assert.equal(getFocus(db, ticket.id)?.state, "done", "the question ticket cannot wait for a question that is gone")
  } finally {
    db.close()
  }
})

test("a question nobody superseded keeps blocking its own item and the others", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const amended = stuckOnQuestion(db, "foc-a", "第一件事", "第一件要不要继续？")
    const untouched = stuckOnQuestion(db, "foc-b", "第二件事", "第二件要不要继续？")
    const tool = createFocusAmendTool({ db })
    const first = await tool.execute({ focus_id: amended.focus.id, text: "继续" }, context())
    assert.equal(first.ok, true, first.output)
    assert.equal(getQuestion(db, amended.questionId)?.status, "withdrawn")
    assert.equal(getQuestion(db, untouched.questionId)?.status, "open", "an untouched question is a real wait")
    const other = getFocus(db, untouched.focus.id)
    assert.ok(other !== undefined)
    assert.equal(other.state, "blocked")
    assert.equal(ready(db, other), false)

    const second = await tool.execute({ focus_id: amended.focus.id, text: "再补一条" }, context())
    assert.equal(second.ok, true, second.output)
    assert.equal(second.output.includes("已作废卡住它的问句"), false, "an amend with nothing to supersede stays quiet")
  } finally {
    db.close()
  }
})

test("redirect keeps the void trail while it reopens the item", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const stuck = stuckOnQuestion(db, "foc-redirect", "迁移", "用哪套 connector？")
    const tool = createFocusAmendTool({ db })
    const result = await tool.execute(
      { focus_id: stuck.focus.id, text: "换方案：复用现有 connector", mode: "redirect" },
      context(),
    )
    assert.equal(result.ok, true, result.output)
    const after = getFocus(db, stuck.focus.id)
    assert.equal(after?.state, "open")
    assert.equal(getQuestion(db, stuck.questionId)?.status, "withdrawn")
    assert.ok(
      evidenceOf(after).some((line) => line.includes(`作废问句 ${stuck.questionId}`)),
      "the void line survives the redirect write",
    )
    assert.deepEqual(listFocusRevisions(db, stuck.focus.id).map((entry) => entry.kind), ["redirect"])
  } finally {
    db.close()
  }
})

test("a question ticket amended in place settles instead of waiting for a dispatch it never gets", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = upsertFocus(db, {
      id: "foc-ticket",
      text: "要不要进阶段 2？",
      title: "问句待答",
      accept: "用户在面板上回答或关闭这条问句",
      kind: "decision",
    })
    const asked = createQuestion(db, { text: "要不要进阶段 2？" })
    setQuestionFocus(db, asked.id, ticket.id)
    transitionFocus(db, {
      id: ticket.id,
      state: "blocked",
      blockedBy: [{ kind: "user", id: asked.id, note: questionNote(asked) }],
    })
    const tool = createFocusAmendTool({ db })
    const result = await tool.execute({ focus_id: ticket.id, text: "进，复用现有 connector" }, context())
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /收成 done/)
    const after = getFocus(db, ticket.id)
    assert.equal(after?.state, "done", "a decision ticket exists only to wait for the answer")
    assert.equal(getQuestion(db, asked.id)?.status, "withdrawn")
    const revision = listFocusRevisions(db, ticket.id)[0]
    assert.equal(revision?.status, "superseded", "the words live in the evidence, not in a dispatch that never comes")
  } finally {
    db.close()
  }
})

test("refs whose question is gone or already closed are dropped on the next amend", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const answered = createQuestion(db, { text: "已经回答过的问句" })
    answerQuestion(db, { id: answered.id, answer: "答过了" })
    const item = upsertFocus(db, {
      id: "foc-stale-refs",
      text: "带着两条死引用",
      title: "死引用",
      state: "blocked",
      why: "等你回答",
      blockedBy: [
        { kind: "user", id: "ask-ghost", note: "不存在的问句" },
        { kind: "user", id: answered.id, note: "已经回答过的问句" },
      ],
    })
    const tool = createFocusAmendTool({ db })
    const result = await tool.execute({ focus_id: item.id, text: "接着做" }, context())
    assert.equal(result.ok, true, result.output)
    const after = getFocus(db, item.id)
    assert.equal(after?.state, "open")
    assert.deepEqual(after?.blockedBy ?? [], [])
    const trail = evidenceOf(after).join("\n")
    assert.match(trail, /问句 ask-ghost 已不存在/)
    assert.match(trail, new RegExp(`问句 ${answered.id} 已是 answered`))
    assert.equal(ready(db, after as FocusItem), true)
  } finally {
    db.close()
  }
})

test("a voided question leaves the remaining dependencies in place", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const prereq = upsertFocus(db, { id: "foc-prereq", text: "前置", title: "前置" })
    const asked = createQuestion(db, { text: "要不要进阶段 2？", focusId: "foc-blocked" })
    const item = upsertFocus(db, {
      id: "foc-blocked",
      text: "等两件事",
      title: "等两件事",
      state: "blocked",
      why: "等你回答",
      blockedBy: [
        { kind: "user", id: asked.id, note: questionNote(asked) },
        { kind: "focus", id: prereq.id },
      ],
    })
    const tool = createFocusAmendTool({ db })
    const result = await tool.execute({ focus_id: item.id, text: "授权阶段 2" }, context())
    assert.equal(result.ok, true, result.output)
    const after = getFocus(db, item.id)
    assert.equal(after?.state, "blocked", "a real unmet dependency still holds the item")
    assert.deepEqual(after?.blockedBy, [{ kind: "focus", id: prereq.id }])
    assert.match(after?.why ?? "", /已被新指令取代/)
    assert.equal(getQuestion(db, asked.id)?.status, "withdrawn")
    assert.equal(ready(db, after as FocusItem), false)
  } finally {
    db.close()
  }
})
