import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const notice = await moduleOf("notice-card.js")

interface Row {
  seq: number
  date: Date
  day: string
  el: any
  callIds: string[]
}

function eventOf(data: Record<string, unknown>, seq = 7): Record<string, any> {
  return { id: `evt-${seq}`, seq, ts: "2026-12-12T09:30:00.000Z", type: "focus_notice", data }
}

function rowOf(data: Record<string, unknown>, seq = 7): Row {
  const row = notice.focusNoticeRow(eventOf(data, seq)) as Row | null
  assert.ok(row !== null, "a notice with a title draws a row")
  return row
}

function noticeOf(row: Row): any {
  const card = row.el.querySelector(".notice-card")
  assert.ok(card, "the row keeps one card")
  return card
}

test("every delivery kind has its own word", () => {
  assert.equal(notice.noticeKindLabel("done"), "已交付")
  assert.equal(notice.noticeKindLabel("review"), "待验收")
  assert.equal(notice.noticeKindLabel("blocked_user"), "等你回答")
  assert.equal(notice.noticeKindLabel("failed"), "失败")
  assert.equal(notice.noticeKindLabel("dropped"), "已放弃")
  assert.equal(notice.noticeKindLabel("stalled"), "系统通知")
  assert.equal(notice.noticeKindLabel("something-new"), "交付", "an unknown kind still names itself")
  assert.equal(notice.noticeKindLabel(undefined), "交付")
})

test("the fields survive a junk payload without inventing text", () => {
  assert.deepEqual(notice.noticeFields(null), { focusId: "", kind: "done", title: "", summary: "" })
  assert.deepEqual(notice.noticeFields({ focusId: 4, kind: 9, title: "  ", summary: null }), {
    focusId: "",
    kind: "done",
    title: "",
    summary: "",
  })
  assert.deepEqual(notice.noticeFields({ focusId: "foc-1", kind: "review", title: " 等验收 ", summary: " 交了证据 " }), {
    focusId: "foc-1",
    kind: "review",
    title: "等验收",
    summary: "交了证据",
  })
})

test("an empty notice draws nothing at all", () => {
  assert.equal(notice.focusNoticeRow(eventOf({ focusId: "foc-1", kind: "done", title: "", summary: "" })), null)
})

test("a notice is one row with a dot, the words and the kind, on the timeline track", () => {
  const row = rowOf({ focusId: "foc-1", kind: "done", title: "把收件箱搬到服务端", summary: "三个测试全绿", jobId: "job-1" })
  assert.equal(row.el.className, "row row-notice", "the row keeps the shared note track")
  assert.equal(row.el.dataset.type, "focus_notice")
  assert.equal(row.seq, 7)
  assert.equal(row.callIds.length, 0)
  const card = noticeOf(row)
  assert.equal(card.dataset.noticeKind, "done")
  assert.equal(card.classList.contains("tool"), true, "the notice reuses the timeline card chrome")
  const dot = card.querySelector(".notice-dot")
  assert.ok(dot, "the card carries one dot")
  assert.equal(dot.getAttribute("aria-hidden"), "true", "the dot is decoration, not text")
  assert.equal(card.querySelector(".notice-kind").textContent, "已交付")
})

test("a watchdog notice uses the system label instead of waiting-for-you", () => {
  const row = rowOf({
    focusId: "foc-watch",
    kind: "stalled",
    title: "agent 页：孤儿组只在有 running/queued 孤儿时显示",
    summary: "focus foc-watch 已静默 11 分钟（超过 stall 阈值 8 分钟），可能卡住，请介入排查",
  })
  const card = noticeOf(row)
  assert.equal(card.dataset.noticeKind, "stalled")
  assert.equal(card.querySelector(".notice-kind").textContent, "系统通知")
  assert.equal(card.classList.contains("tool"), true, "the watchdog notice is the same card as other timeline cards")
  assert.equal(card.textContent.includes("等你回答"), false)
})

test("an older watchdog notice stored as blocked_user renders as a system notice too", () => {
  const row = rowOf({
    focusId: "foc-old",
    kind: "blocked_user",
    title: "旧看门狗",
    summary: "focus foc-old 已静默 11 分钟（超过 stall 阈值 8 分钟），可能卡住，请介入排查",
  })
  const card = noticeOf(row)
  assert.equal(card.dataset.noticeKind, "stalled")
  assert.equal(card.querySelector(".notice-kind").textContent, "系统通知")
  assert.equal(card.textContent.includes("等你回答"), false)
})

test("a real blocked-user question keeps the waiting-for-you label", () => {
  const row = rowOf({
    focusId: "foc-q",
    kind: "blocked_user",
    title: "等你选 A 还是 B",
    summary: "focus foc-q waiting_human: 你想先做哪一项？",
    questionId: "q-1",
  })
  const card = noticeOf(row)
  assert.equal(card.dataset.noticeKind, "blocked_user")
  assert.equal(card.querySelector(".notice-kind").textContent, "等你回答")
  assert.equal(card.querySelector(".notice-open").getAttribute("aria-label"), "等你回答：等你选 A 还是 B")
})

test("the whole card is the button that opens the item, so a tap anywhere works", () => {
  const row = rowOf({ focusId: "foc-9", kind: "review", title: "等你验收", summary: "看 diff" })
  const card = noticeOf(row)
  assert.equal(card.querySelector(".notice-title").textContent, "等你验收")
  assert.equal(card.querySelector(".notice-summary").textContent, "看 diff")
  const open = card.querySelector(".notice-open")
  assert.ok(open, "a notice that names a focus opens it")
  assert.equal(open.tagName, "BUTTON", "the whole card is one real button")
  assert.equal(open.dataset.focusId, "foc-9")
  assert.equal(open.type, "button")
  assert.equal(open.getAttribute("aria-label"), "待验收：等你验收")
})

test("a notice with no focus item stays a plain span instead of a dead button", () => {
  const row = rowOf({ focusId: "", kind: "failed", title: "worker 失败", summary: "exit=9" })
  const plain = noticeOf(row).querySelector(".notice-open")
  assert.ok(plain, "the words stay on screen")
  assert.equal(plain.tagName, "SPAN", "with no item to open the words are not a dead button")
  assert.equal(plain.querySelector(".notice-title").textContent, "worker 失败")
})

test("a title alone is the whole heading, and the clock is the message's own last line", () => {
  const row = rowOf({ focusId: "foc-2", kind: "dropped", title: "不做了", summary: "" })
  const card = noticeOf(row)
  assert.equal(card.querySelector(".notice-title").textContent, "不做了")
  assert.equal(card.querySelector(".notice-summary"), null, "no empty summary line is invented")
  const time = row.el.querySelector(".row-time")
  assert.ok(time, "the row carries its clock")
  assert.equal(time.textContent.length > 0, true, "the clock prints a time, not an ISO string")
})

test("a summary without a title still reads as a row", () => {
  const row = rowOf({ focusId: "foc-3", kind: "done", title: "", summary: "只交了摘要" })
  assert.equal(noticeOf(row).querySelector(".notice-title").textContent, "只交了摘要")
})
