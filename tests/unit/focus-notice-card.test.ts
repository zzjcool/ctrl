import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const notice = await moduleOf("notice-card.js")

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public")

const noticeCss = readFileSync(path.join(webDir, "notice.css"), "utf8")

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

test("a notice wears the focus large card, with the chip beside the title and a closing band", () => {
  const row = rowOf({ focusId: "foc-1", kind: "done", title: "把收件箱搬到服务端", summary: "三个测试全绿", jobId: "job-1" })
  assert.equal(row.el.className, "row row-notice", "the row keeps the shared note track")
  assert.equal(row.el.dataset.type, "focus_notice")
  assert.equal(row.seq, 7)
  assert.equal(row.callIds.length, 0)
  const card = noticeOf(row)
  assert.equal(card.dataset.noticeKind, "done")
  assert.equal(card.classList.contains("focus-item"), true, "the notice reuses the focus card shell")
  assert.equal(card.dataset.card, "large", "the shell is the large focus card")
  assert.equal(card.classList.contains("tool"), false, "the old tool card chrome is gone")
  assert.equal(card.querySelector(".notice-dot"), null, "the standalone dot is replaced by the chip mark")
  const head = card.querySelector(".focus-head")
  assert.ok(head, "the head holds the title and the chip")
  assert.equal(head.querySelector(".focus-title").textContent, "把收件箱搬到服务端")
  const chip = head.querySelector(".notice-kind")
  assert.equal(chip.textContent, "已交付")
  assert.equal(chip.classList.contains("focus-state"), true, "the kind word is the focus state chip")
  assert.equal(chip.getAttribute("data-chip"), "ok")
  assert.equal(card.querySelector(".focus-text").textContent, "三个测试全绿")
  const band = card.querySelector(".focus-band")
  assert.ok(band, "the hairline band closes the card")
  assert.equal(band.querySelector(".notice-entry-seq").textContent, "seq 7")
  assert.equal(band.querySelector(".notice-focus").textContent, "foc-1")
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
  assert.equal(card.querySelector(".notice-kind").getAttribute("data-chip"), "muted")
  assert.equal(card.classList.contains("focus-item"), true, "the watchdog notice is the same card as other timeline cards")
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

test("a notice entry carries the structured event fields and skips an empty notice", () => {
  const entry = notice.focusNoticeEntry(eventOf({ focusId: "foc-e", kind: "stalled", title: "卡住了", summary: " 等看门狗 " }, 88))
  assert.equal(entry.seq, 88)
  assert.equal(entry.focusId, "foc-e")
  assert.equal(entry.kind, "stalled")
  assert.equal(entry.displayKind, "stalled")
  assert.equal(entry.title, "卡住了")
  assert.equal(entry.summary, "等看门狗")
  assert.equal(entry.date instanceof Date, true)
  assert.equal(entry.day.length > 0, true)
  assert.equal(notice.focusNoticeEntry(eventOf({ focusId: "foc-e", kind: "done", title: "  ", summary: "" })), null)
  assert.equal(notice.focusNoticeEntry(null), null)
})

test("the card shows the focus id, raw kind, seq and time in the band without a text prefix", () => {
  const row = rowOf({ focusId: "foc-raw", kind: "failed", title: "[ctrl] 字面前缀照常显示", summary: "exit=9" }, 51)
  const card = noticeOf(row)
  assert.equal(card.dataset.noticeCount, "1")
  assert.equal(card.querySelector(".notice-label"), null, "the card drops the standing tagline")
  assert.equal(card.querySelector(".notice-focus").textContent, "foc-raw")
  assert.equal(card.querySelector(".notice-kinds"), null, "a single notice prints no grouped counter")
  assert.equal(card.querySelector(".notice-entry"), null, "a single notice has no second row around itself")
  assert.equal(row.el.dataset.sender, "system")
  assert.equal(row.el.dataset.seqs, "51")
  const head = card.querySelector(".focus-head")
  assert.equal(head.querySelector(".notice-title").textContent, "[ctrl] 字面前缀照常显示")
  assert.equal(head.querySelector(".notice-kind").textContent, "失败")
  assert.equal(head.querySelector(".notice-kind").getAttribute("data-chip"), "fail")
  assert.equal(card.querySelector(".notice-summary").textContent, "exit=9")
  const band = card.querySelector(".focus-band")
  assert.equal(band.querySelector(".notice-kind-code").textContent, "failed")
  assert.equal(band.querySelector(".notice-entry-seq").textContent, "seq 51")
  const stamp = band.querySelector(".notice-entry-time")
  assert.equal(stamp.tagName, "TIME")
  assert.equal(stamp.textContent.length > 0, true)
})

test("two notices for one focus become one card with both entries in seq order", () => {
  const failed = notice.focusNoticeEntry(eventOf({ focusId: "foc-85", kind: "failed", title: "第一次失败", summary: "exit 1" }, 7333))
  const done = notice.focusNoticeEntry(eventOf({ focusId: "foc-85", kind: "done", title: "后来交付", summary: "三个测试全绿" }, 7342))
  const row = notice.focusNoticeGroupRow([done, failed])
  assert.equal(row.seq, 7342)
  assert.deepEqual(row.seqs, [7333, 7342])
  assert.deepEqual(row.callIds, [])
  assert.equal(row.day, done.day)
  assert.equal(row.notice.focusId, "foc-85")
  assert.deepEqual(row.notice.entries.map((entry: any) => entry.seq), [7333, 7342])
  assert.equal(row.el.className, "row row-notice")
  assert.equal(row.el.dataset.type, "focus_notice")
  assert.equal(row.el.dataset.sender, "system")
  assert.equal(row.el.dataset.seq, "7342")
  assert.equal(row.el.dataset.seqs, "7333 7342")
  assert.equal(row.el.children.length, 2, "the row keeps one body and one clock")
  const card = noticeOf(row)
  assert.equal(card.dataset.noticeKind, "done")
  assert.equal(card.dataset.noticeCount, "2")
  assert.equal(card.querySelector(".notice-kinds").textContent, "2 条通知：failed → done")
  assert.equal(card.querySelector(".notice-focus").textContent, "foc-85")
  const open = card.querySelector(".notice-open")
  assert.equal(open.tagName, "BUTTON")
  assert.equal(open.dataset.focusId, "foc-85")
  assert.equal(open.getAttribute("aria-label"), "2 条通知：failed → done · 后来交付")
  assert.equal(card.querySelector(".focus-head").querySelector(".notice-title").textContent, "后来交付")
  assert.equal(card.querySelector(".focus-head").querySelector(".notice-kind").textContent, "已交付")
  assert.equal(card.querySelector(".focus-text").textContent, "三个测试全绿")
  const band = card.querySelector(".focus-band")
  assert.equal(band.querySelector(".notice-entry-seq").textContent, "seq 7342")
  assert.equal(band.querySelector(".notice-kind-code").textContent, "done")
  const entries = card.querySelectorAll(".notice-entry")
  assert.equal(entries.length, 1, "the earlier notice folds into one compact worker-style row")
  assert.equal(card.querySelector(".notice-entries").classList.contains("focus-worker-rows"), true)
  assert.equal(entries[0].dataset.kind, "failed")
  assert.equal(entries[0].dataset.seq, "7333")
  assert.equal(entries[0].querySelector(".notice-kind").textContent, "失败")
  assert.equal(entries[0].querySelector(".notice-kind-code").textContent, "failed")
  assert.equal(entries[0].querySelector(".notice-entry-seq").textContent, "seq 7333")
  assert.equal(entries[0].querySelector(".notice-entry-time").tagName, "TIME")
  assert.equal(entries[0].querySelector(".notice-title").textContent, "第一次失败")
  assert.equal(entries[0].querySelector(".notice-summary").textContent, "exit 1")
})

test("grouping keeps consecutive same-focus notices and breaks on another focus or empty focus", () => {
  const make = (focusId: string, seq: number, title = `n${seq}`) =>
    notice.focusNoticeEntry(eventOf({ focusId, kind: "done", title, summary: "" }, seq))
  const groups = notice.groupNoticeEntries([
    make("foc-a", 4),
    make("foc-b", 3),
    make("foc-a", 2),
    make("foc-a", 1),
    make("", 5),
    make("", 6),
  ])
  assert.deepEqual(
    groups.map((group: any) => [group.focusId, group.entries.map((entry: any) => entry.seq)]),
    [
      ["foc-a", [1, 2]],
      ["foc-b", [3]],
      ["foc-a", [4]],
      ["", [5]],
      ["", [6]],
    ],
  )
})

test("an A-B-A notice run stays split into two separate A groups", () => {
  const entries = [
    notice.focusNoticeEntry(eventOf({ focusId: "foc-a", kind: "done", title: "a1", summary: "" }, 1)),
    notice.focusNoticeEntry(eventOf({ focusId: "foc-b", kind: "done", title: "b1", summary: "" }, 2)),
    notice.focusNoticeEntry(eventOf({ focusId: "foc-a", kind: "done", title: "a2", summary: "" }, 3)),
  ]
  const groups = notice.groupNoticeEntries(entries)
  assert.equal(groups.length, 3)
  assert.deepEqual(groups.map((group: any) => group.focusId), ["foc-a", "foc-b", "foc-a"])
  assert.equal(groups.filter((group: any) => group.focusId === "foc-a").length, 2)
  assert.deepEqual(groups.map((group: any) => group.entries[0].seq), [1, 2, 3])
})

test("a repeated seq is defensively deduplicated in grouping and in the rendered card", () => {
  const first = notice.focusNoticeEntry(eventOf({ focusId: "foc-d", kind: "failed", title: "先到的", summary: "" }, 5))
  const duplicate = notice.focusNoticeEntry(eventOf({ focusId: "foc-d", kind: "done", title: "重复的", summary: "" }, 5))
  const later = notice.focusNoticeEntry(eventOf({ focusId: "foc-d", kind: "done", title: "后面的", summary: "" }, 7))
  const groups = notice.groupNoticeEntries([later, first, duplicate])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].entries.map((entry: any) => entry.seq), [5, 7])
  const row = notice.focusNoticeGroupRow([later, duplicate, first])
  assert.deepEqual(row.seqs, [5, 7])
  assert.equal(row.seq, 7)
  const card = noticeOf(row as Row)
  assert.equal(card.dataset.noticeCount, "2")
  assert.equal(card.querySelector(".focus-head").querySelector(".notice-title").textContent, "后面的")
  assert.equal(card.querySelector(".focus-band").querySelector(".notice-entry-seq").textContent, "seq 7")
  const entries = card.querySelectorAll(".notice-entry")
  assert.equal(entries.length, 1)
  assert.deepEqual(entries.map((entry: any) => entry.dataset.seq), ["5"])
})

test("a grouped notice without a focus id stays a plain span", () => {
  const entries = [
    notice.focusNoticeEntry(eventOf({ focusId: "", kind: "failed", title: "第一次", summary: "" }, 9)),
    notice.focusNoticeEntry(eventOf({ focusId: "", kind: "done", title: "第二次", summary: "" }, 10)),
  ]
  const groups = notice.groupNoticeEntries(entries)
  assert.equal(groups.length, 2, "empty focus ids never group together")
  const row = notice.focusNoticeGroupRow(entries)
  const open = noticeOf(row).querySelector(".notice-open")
  assert.equal(open.tagName, "SPAN")
  assert.equal(open.dataset.focusId, undefined)
})

test("a grouped card with a focus id keeps the button, dataset and multi aria-label", () => {
  const entries = [
    notice.focusNoticeEntry(eventOf({ focusId: "foc-click", kind: "failed", title: "挂了", summary: "" }, 20)),
    notice.focusNoticeEntry(eventOf({ focusId: "foc-click", kind: "review", title: "等你验收", summary: "" }, 21)),
  ]
  const row = notice.focusNoticeGroupRow(entries)
  const open = noticeOf(row).querySelector(".notice-open")
  assert.equal(open.tagName, "BUTTON")
  assert.equal(open.type, "button")
  assert.equal(open.dataset.focusId, "foc-click")
  assert.equal(open.getAttribute("aria-label"), "2 条通知：failed → review · 等你验收")
})

test("the notice sheet keeps the focus card geometry and drops the private left bar", () => {
  assert.equal(noticeCss.includes("border-left"), false, "the notice card draws no private left rail")
  assert.equal(noticeCss.includes("notice-label"), false, "the standing tagline rule is gone")
  const open = /\.notice-open \{([^}]*)\}/u.exec(noticeCss)?.[1] ?? ""
  assert.match(open, /padding: var\(--space-4\)/, "the card spends the same 16px inset as the focus card")
  assert.match(open, /gap: var\(--space-2\)/, "its inner rhythm is the same 8px gap")
  assert.match(open, /border-radius: var\(--radius-sm\)/, "its focus ring keeps the 12px radius")
  assert.match(noticeCss, /\.focus-item\.notice-card\[data-card="large"\] \{\s*padding: 0;/, "the focus card shell owns the surface while the button owns the inset")
})
