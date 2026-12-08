import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  DISPATCH_TICKET_SOURCES,
  FocusError,
  getFocus,
  listFocus,
  openDispatchTicket,
  openQuestionTicket,
  writeFocus,
} from "../../src/memory/focus.ts"
import { TICKET_TITLE_MAX } from "../../src/memory/focus-title.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { delegateWorktreeTaskLine } from "../../src/jobs/delegate-worktree.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"

const CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function refusal(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

function missingTitle(error: unknown): true {
  assert.ok(error instanceof FocusError, `expected a FocusError, got ${String(error)}`)
  assert.equal(error.code, "missing-field", "the code is what a client keys off")
  assert.equal(error.field, "title")
  return true
}

test("a new item with no title is refused and nothing lands, without anyone asking for the check", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.ok(
      missingTitle(refusal(() => writeFocus(db, { text: "没有标题的新项", accept: "有个标题" }))),
      "the invariant is the write layer's, not a flag a caller remembers",
    )
    assert.ok(
      missingTitle(refusal(() => writeFocus(db, { text: "空白标题的新项", title: "   ", accept: "有个标题" }))),
      "whitespace is no more a title than the empty string",
    )
    assert.equal(listFocus(db, { limit: "all" }).length, 0, "a refused write lands nothing")
  } finally {
    db.close()
  }
})

test("a new item that carries a title lands with it and reads it back", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = writeFocus(db, { text: "问句区不限高，必须看全再答", title: "设置页限高", accept: "标题在前" })
    assert.equal(written.outcome, "created")
    assert.equal(getFocus(db, written.item.id)?.title, "设置页限高")
    assert.equal(written.item.text, "问句区不限高，必须看全再答")
  } finally {
    db.close()
  }
})

test("an update is never a create, so it needs no title and keeps the one it has", () => {
  const db = openMemoryDb(":memory:")
  try {
    const opened = writeFocus(db, { text: "正文", title: "原标题", accept: "有标题" })
    const moved = writeFocus(db, { id: opened.item.id, state: "doing", evidence: ["开工"] })
    assert.equal(moved.outcome, "updated")
    assert.equal(moved.item.title, "原标题", "a write that says nothing about the title keeps it")
  } finally {
    db.close()
  }
})

test("a key that lands on a live row is a reuse, not a new item, so it needs no title", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = writeFocus(db, { text: "改侧栏", key: "rail-nav", title: "侧栏收口", accept: "改好" })
    const again = writeFocus(db, { text: "改侧栏第二版", key: "rail-nav" })
    assert.equal(again.outcome, "reused-key")
    assert.equal(again.item.id, first.item.id)
    assert.equal(again.item.title, "侧栏收口")
  } finally {
    db.close()
  }
})

test("the words that already name a live row are a reuse, so a repeat needs no title", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = writeFocus(db, { text: "写文档", title: "文档", accept: "文档在" })
    const twin = writeFocus(db, { text: "  写文档。" })
    assert.equal(twin.outcome, "reused-name")
    assert.equal(twin.item.id, first.item.id)
  } finally {
    db.close()
  }
})

test("a row written before the title column existed still reads and lists without one", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = writeFocus(db, { text: "只有内容的历史行", title: "临时", accept: "看全" })
    db.prepare("UPDATE focus SET title = NULL WHERE id = ?").run(written.item.id)
    const read = getFocus(db, written.item.id)
    assert.equal(read?.title, undefined, "a null title is an absent title, not a missing row")
    assert.equal(read?.text, "只有内容的历史行")
    const listed = listFocus(db, { limit: "all" })
    assert.equal(listed.length, 1, "a legacy row is still on the list")
    assert.equal(listed[0]?.title, undefined)
  } finally {
    db.close()
  }
})

test("focus_set refuses a new item with no title and accepts one with a title", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const refused = await tool.execute({ text: "改侧栏" }, CONTEXT)
    assert.equal(refused.ok, true, "a refusal is a message, not a thrown turn")
    assert.match(String(refused.output), /title/u, String(refused.output))
    assert.equal(listFocus(db, { limit: "all" }).length, 0, "the refused call opened nothing")
    const created = await tool.execute({ text: "改侧栏", title: "侧栏收口" }, CONTEXT)
    assert.match(String(created.output), /^已新建：/u, String(created.output))
    const id = /\[open\] (\S+)/.exec(String(created.output))?.[1] as string
    assert.equal(getFocus(db, id)?.title, "侧栏收口")
    const moved = await tool.execute({ id, state: "doing", evidence: ["动工了"] }, CONTEXT)
    assert.match(String(moved.output), /^\[doing\] /u, String(moved.output))
  } finally {
    db.close()
  }
})

test("a question ticket names itself so the swallowed path still opens one", () => {
  const db = openMemoryDb(":memory:")
  try {
    const question = createQuestion(db, { text: "要不要把侧栏改成单层导航？先说 why。", options: ["要", "不要"] })
    const ticket = openQuestionTicket(db, question)
    assert.ok(ticket !== undefined, "a question ticket must never disappear because the title was missing")
    assert.equal(ticket.title, "要不要把侧栏改成单层导航")
    assert.equal(getFocus(db, ticket.id)?.title, ticket.title)
    const blank = openQuestionTicket(db, createQuestion(db, { text: "？", options: [] }))
    assert.ok((blank?.title ?? "").length > 0, "a question with no words still gets a name")
  } finally {
    db.close()
  }
})

test("every dispatch source opens a ticket whose title is the task's own first real line", () => {
  const db = openMemoryDb(":memory:")
  try {
    const note = delegateWorktreeTaskLine("/w/delegate/x", "delegate/x", "/w")
    for (const source of DISPATCH_TICKET_SOURCES) {
      const ticket = openDispatchTicket(db, {
        task: `${note}\n把侧栏改成单层导航。\n第二段不该进标题`,
        source,
      })
      assert.equal(ticket.title, "把侧栏改成单层导航。", "the work-directory note is not a title")
      assert.equal(getFocus(db, ticket.id)?.title, ticket.title)
    }
    const pathOnly = openDispatchTicket(db, { task: "[工作目录] 你已在 /w 里。\n~/.ctrl/agents/scout\n改 pump", source: "chat" })
    assert.equal(pathOnly.title, "改 pump", "a note line and a bare path are both skipped")
    const allNote = openDispatchTicket(db, { task: `${note}\n/w/delegate/x`, source: "chat" })
    assert.equal(allNote.title, "派单", "a task that is nothing but environment notes still names itself")
    const long = openDispatchTicket(db, { task: "很".repeat(TICKET_TITLE_MAX + 40), source: "chat" })
    assert.ok((long.title ?? "").length <= TICKET_TITLE_MAX, "a title never carries the whole task")
    assert.ok((openDispatchTicket(db, { task: "", source: "chat" }).title ?? "").length > 0, "an empty task still names itself")
  } finally {
    db.close()
  }
})

test("the internal writers keep their explicit exemption so a repair can still land", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = writeFocus(db, { text: "系统补的一行", accept: "补得上", skipTitleCheck: true })
    assert.equal(written.outcome, "created")
    assert.equal(written.item.title, undefined)
  } finally {
    db.close()
  }
})
