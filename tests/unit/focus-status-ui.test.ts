import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
await moduleOf("focus.js")
const detail = await moduleOf("focus-detail.js")
const status = await moduleOf("focus-status.js")
const search = await moduleOf("focus-search.js")

const NOW = "2026-12-18T12:00:00.000Z"

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function findIn(node: FakeElement, className: string): FakeElement | undefined {
  if (node.className.split(" ").includes(className)) return node
  for (const child of (node.children as FakeElement[]).filter((entry) => entry && typeof entry === "object")) {
    const hit = findIn(child, className)
    if (hit !== undefined) return hit
  }
  return undefined
}

function rowOf(listId: string, id: string): FakeElement | undefined {
  return (nodes(listId).children as FakeElement[]).find((child) => child && child.dataset && child.dataset.id === id)
}

function item(id: string, state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    text: id,
    title: id,
    state,
    updatedAt: NOW,
    parent: null,
    children: [],
    jobs: [],
    blockedBy: [],
    ...extra,
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function finished(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return items.filter((entry) => ["done", "dropped", "failed"].includes(String(entry.state)) && entry.unread !== true)
}

async function paint(items: Array<Record<string, unknown>>): Promise<void> {
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneLoaded = false
  for (const id of ["focus-unread", "focus-list", "focus-wait", "focus-run", "focus-review", "focus-done-list"]) nodes(id).children.length = 0
  const done = finished(items)
  const unread = items.filter((entry) => entry.unread === true).length
  resetRequests()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: done, total: done.length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: unread, finishedTotal: done.length })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: items.length, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: unread, known: true } })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
}

async function openDone(): Promise<void> {
  const toggle = nodes("focus-done-toggle")
  for (const handler of [...(toggle.handlers.get("click") ?? [])]) handler({ target: toggle, preventDefault: () => undefined, stopPropagation: () => undefined })
  await settle()
  await settle()
}

function detailBadge(id: string): string {
  detail.closeFocusDetail()
  assert.equal(detail.openFocusDetail(id), true, `detail opens for ${id}`)
  const badge = String(nodes("focus-detail-badge").textContent)
  detail.closeFocusDetail()
  return badge
}

const WAITING = {
  id: "q-1",
  met: false,
  question: { text: "选哪个？", options: ["A", "B"], askedAt: NOW, status: "open" },
}

test("focusStatusLabel maps every lifecycle state to the shared wording", () => {
  assert.equal(status.focusStatusLabel({ state: "open" }), "待做")
  assert.equal(status.focusStatusLabel({ state: "queued" }), "排队中")
  assert.equal(status.focusStatusLabel({ state: "waiting" }), "等待中")
  assert.equal(status.focusStatusLabel({ state: "doing" }), "在跑")
  assert.equal(status.focusStatusLabel({ state: "blocked" }), "已阻塞")
  assert.equal(status.focusStatusLabel({ state: "blocked", blockedBy: [{ kind: "user", ...WAITING }] }), "等你处理")
  assert.equal(status.focusStatusLabel({ state: "review" }), "待复核")
  assert.equal(status.focusStatusLabel({ state: "done" }), "已完成")
  assert.equal(status.focusStatusLabel({ state: "dropped" }), "已放弃")
  assert.equal(status.focusStatusLabel({ state: "failed" }), "已失败")
  assert.equal(status.focusStatusLabel({ state: "open", unread: true }), "待做")
  assert.equal(status.focusStatusLabel({ state: "done", unread: true }), "刚交付 · 未读")
  assert.equal(status.focusStatusLabel({ state: "dropped", unread: true }), "刚交付 · 未读")
  assert.equal(status.focusStatusLabel({ state: "failed", unread: true }), "刚交付 · 未读")
  assert.equal(status.focusStatusLabel({ state: "doing", unread: true }), "在跑")
  assert.equal(status.focusStatusLabel({ state: "queued", unread: true }), "排队中")
  assert.equal(status.focusStatusLabel({ state: "review", unread: true }), "待复核")
  assert.equal(status.focusStatusLabel({ state: "blocked", unread: true, blockedBy: [{ kind: "user", ...WAITING }] }), "等你处理")
  assert.equal(status.focusStatusLabel({ state: "stopped", reason: "focus steps 3 reached limit 3" }), "已停止 · 步数超限")
  assert.equal(status.focusStatusLabel({ state: "stopped", reason: "focus tokens 100 reached limit 100" }), "已停止 · 预算耗尽")
  assert.equal(status.focusStatusLabel({ state: "stopped", reason: "budget exceeded (focus_steps)" }), "已停止 · 预算耗尽")
  assert.equal(status.focusStatusLabel({ state: "stopped", reason: "manual stop" }), "已停止")
  assert.equal(status.focusStatusLabel({ state: "stopped", unread: true, reason: "manual stop" }), "已停止")
  assert.equal(status.focusStatusLabel({ state: "blocked", actorState: "stopped", reason: "focus steps 1 reached limit 1" }), "已停止 · 步数超限")
})

test("focusNeedsHuman matches every blocked-on-user shape and nothing else", () => {
  assert.equal(status.focusNeedsHuman({ asking: true }), true, "the server asking flag is enough")
  assert.equal(status.focusNeedsHuman({ state: "blocked", blockedBy: [{ kind: "user", met: false }] }), true, "an unmet user ref is a human wait")
  assert.equal(status.focusNeedsHuman({ state: "waiting_human", blockedBy: [{ kind: "user", met: false }] }), true, "a raw waiting_human item also waits on the reader")
  assert.equal(status.focusNeedsHuman({ state: "blocked_user", blockedBy: [{ kind: "user", met: false }] }), true, "a raw blocked_user item also waits on the reader")
  assert.equal(status.focusNeedsHuman({ state: "blocked", blockedBy: [{ kind: "user", met: true }] }), false, "an answered user ref clears the wait")
  assert.equal(status.focusNeedsHuman({ state: "blocked", blockedBy: [{ kind: "job", met: false }] }), false, "a job wait is not a reader task")
  assert.equal(status.focusNeedsHuman({ state: "review", blockedBy: [{ kind: "user", met: false }] }), false, "only blocked rows can wait on the reader")
  assert.equal(status.focusNeedsHuman({ state: "doing" }), false)
  assert.equal(status.focusNeedsHuman({ state: "stopped", asking: true, blockedBy: [{ kind: "user", met: false }] }), false)
  assert.equal(status.focusNeedsHuman({ state: "blocked", actorState: "stopped", asking: true, blockedBy: [{ kind: "user", met: false }] }), false)
  assert.equal(status.focusNeedsHuman(null), false)
})

test("focusAsksUser only accepts an open question on a blocked user ref", () => {
  assert.equal(status.focusAsksUser({ state: "blocked", blockedBy: [{ kind: "user", ...WAITING }] }), true)
  assert.equal(
    status.focusAsksUser({ state: "blocked", blockedBy: [{ kind: "user", id: "q-none", met: false, question: { text: "?" } }] }),
    true,
  )
  assert.equal(
    status.focusAsksUser({ state: "blocked", blockedBy: [{ kind: "user", id: "q-a", met: false, question: { text: "?", status: "answered" } }] }),
    false,
  )
  assert.equal(
    status.focusAsksUser({ state: "blocked", blockedBy: [{ kind: "user", id: "q-w", met: false, question: { text: "?", status: "withdrawn" } }] }),
    false,
  )
  assert.equal(status.focusAsksUser({ state: "blocked", blockedBy: [{ kind: "user", ...WAITING, met: true }] }), false)
  assert.equal(status.focusAsksUser({ state: "stopped", blockedBy: [{ kind: "user", ...WAITING }] }), false)
  assert.equal(status.focusAsksUser({ state: "blocked", blockedBy: [{ kind: "job", id: "j-1", met: false }] }), false)
  assert.equal(status.focusAsksUser(null), false)
})

test("an unread delivered done focus headers as 刚交付 · 未读 on the card and in detail without hiding the stage name", async () => {
  const open = item("foc-unread", "done", {
    unread: true,
    deliveredAt: NOW,
    noticeSeq: 7,
    noticeSummary: "刚交付的结果",
    stages: ["待做", "答复"],
    stageCurrent: "待做",
  })
  await paint([open])
  const row = rowOf("focus-unread", "foc-unread")
  assert.ok(row, "the unread delivery stays in the 刚交付 group")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 1")
  assert.equal(findIn(row, "focus-state")?.textContent, "刚交付 · 未读")
  assert.equal(detailBadge("foc-unread"), "刚交付 · 未读")
  assert.equal(nodes("focus-detail-badge").textContent, "刚交付 · 未读", "the detail badge never says 待做 for an unread delivery")
  detail.openFocusDetail("foc-unread")
  const body = nodes("focus-detail-body")
  const labels = (body.querySelectorAll(".focus-seg-label") as FakeElement[]).map((node) => node.textContent)
  assert.deepEqual(labels, ["待做", "答复"], "the stage named 待做 stays in the stage strip")
  assert.equal(String(findIn(body, "focus-detail-badge")?.textContent ?? ""), "", "the badge lives outside the body")
  detail.closeFocusDetail()
})

test("waiting is normalized, searchable and paints as a large card with the 等待中 chip", async () => {
  const waiting = item("foc-waiting-state", "waiting", { title: "等 actor", stages: ["计划", "实现"], stageCurrent: "计划" })
  await paint([waiting])
  const row = rowOf("focus-list", "foc-waiting-state")
  assert.ok(row, "waiting stays in the ordinary list")
  assert.equal(row.dataset.state, "waiting", "readFocus keeps the waiting state")
  assert.equal(row.dataset.card, "large", "waiting uses the large card")
  const chip = findIn(row, "focus-state")
  assert.equal(chip?.textContent, "等待中")
  assert.equal(chip?.getAttribute("data-chip"), "warn")
  assert.ok(findIn(row, "focus-head") !== undefined)
  assert.ok(findIn(row, "focus-band") !== undefined)
  assert.equal(findIn(row, "focus-detail-open")?.textContent, "详情")
  assert.equal(detailBadge("foc-waiting-state"), "等待中")
  const haystack = search.focusSearchText(waiting)
  assert.ok(haystack.includes("等待中"), "search matches the Chinese label")
  assert.ok(haystack.includes("waiting"), "search matches the state code")
})

test("active focus groups and the detail header share doing, blocked, review and todo labels", async () => {
  const pending = item("foc-wait", "blocked", { blockedBy: [{ kind: "user", ...WAITING }], asking: true, why: "等你选" })
  const doing = item("foc-doing", "doing")
  const review = item("foc-review", "review")
  const todo = item("foc-todo", "open")
  await paint([pending, doing, review, todo])
  assert.equal(findIn(rowOf("focus-wait", "foc-wait") as FakeElement, "focus-state")?.textContent, "等你处理")
  assert.equal(findIn(rowOf("focus-run", "foc-doing") as FakeElement, "focus-state")?.textContent, "在跑")
  assert.equal(findIn(rowOf("focus-review", "foc-review") as FakeElement, "focus-state")?.textContent, "待复核")
  assert.equal(findIn(rowOf("focus-list", "foc-todo") as FakeElement, "focus-state")?.textContent, "待做")
  assert.equal(detailBadge("foc-wait"), "等你处理")
  assert.equal(detailBadge("foc-doing"), "在跑")
  assert.equal(detailBadge("foc-review"), "待复核")
  assert.equal(detailBadge("foc-todo"), "待做")
})

test("read done, dropped and failed headers match their finished cards", async () => {
  const done = item("foc-done", "done", { deliveredAt: NOW, ackedAt: NOW, unread: false })
  const dropped = item("foc-dropped", "dropped", { unread: false, reason: "不要了" })
  const failed = item("foc-failed", "failed", { unread: false, reason: "失败" })
  await paint([done, dropped, failed])
  await openDone()
  assert.equal(findIn(rowOf("focus-done-list", "foc-done") as FakeElement, "focus-state")?.textContent, "已完成")
  assert.equal(findIn(rowOf("focus-done-list", "foc-dropped") as FakeElement, "focus-state")?.textContent, "已放弃")
  assert.equal(findIn(rowOf("focus-done-list", "foc-failed") as FakeElement, "focus-state")?.textContent, "已失败")
  assert.equal(detailBadge("foc-done"), "已完成")
  assert.equal(detailBadge("foc-dropped"), "已放弃")
  assert.equal(detailBadge("foc-failed"), "已失败")
})

test("kernel-internal check wording never reaches a user question card or detail", async () => {
  const internal = "accept 里没有可机器执行的检查（command/file/url/git/deploy），不能直接标 done"
  const blocked = item("foc-internal", "blocked", {
    why: internal,
    asking: true,
    blockedBy: [
      {
        kind: "user",
        id: "ask-internal",
        met: false,
        question: { text: internal, options: ["确认完成", "继续补充"], askedAt: NOW, status: "open" },
      },
    ],
  })
  await paint([blocked])
  assert.equal(nodes("focus-wait").children.length, 0, "the technical question is not a waiting-human card")
  assert.equal(flatText(nodes("focus-list")).includes("accept 里没有"), false)
  const done = item("foc-done-internal", "done", {
    deliveredAt: NOW,
    ackedAt: NOW,
    unread: false,
    why: internal,
    questions: [{ id: "ask-old", text: internal, status: "answered", answer: "票已收成 done：答案在面板之外给出", askedAt: NOW }],
  })
  await paint([done])
  await openDone()
  detail.openFocusDetail("foc-done-internal")
  const body = flatText(nodes("focus-detail-body"))
  assert.equal(body.includes("accept 里没有"), false)
  assert.equal(flatText(nodes("focus-done-list")).includes("accept 里没有"), false)
  detail.closeFocusDetail()
})

test("stopped focus paints outside focus-wait and never lights the pending dot or title badge", async () => {
  const stopped = item("foc-stopped", "stopped", { reason: "focus steps 3 reached limit 3" })
  const waiting = item("foc-wait-real", "blocked", { blockedBy: [{ kind: "user", ...WAITING }], asking: true, why: "等你选" })
  const plainBlocked = item("foc-blocked-plain", "blocked", { why: "等外部" })
  await paint([stopped])
  const row = rowOf("focus-list", "foc-stopped")
  assert.ok(row)
  assert.equal(findIn(row, "focus-state")?.textContent, "已停止 · 步数超限")
  assert.equal(rowOf("focus-wait", "foc-stopped"), undefined)
  assert.equal(store.state.focusWaiting, 0)
  assert.equal(nodes("focus-dot").hidden, true)
  assert.equal(nodes("panel-dot").hidden, true)
  assert.equal(nodes("panel-toggle").classList.contains("is-waiting"), false)
  assert.equal(nodes("panel-toggle").getAttribute("aria-label"), "导航")
  await paint([stopped, waiting, plainBlocked])
  assert.ok(rowOf("focus-list", "foc-stopped"))
  assert.equal(rowOf("focus-wait", "foc-wait-real") !== undefined, true)
  assert.equal(findIn(rowOf("focus-wait", "foc-wait-real") as FakeElement, "focus-state")?.textContent, "等你处理")
  assert.ok(rowOf("focus-list", "foc-blocked-plain"))
  assert.equal(findIn(rowOf("focus-list", "foc-blocked-plain") as FakeElement, "focus-state")?.textContent, "已阻塞")
  assert.equal(store.state.focusWaiting, 1)
  assert.equal(nodes("focus-dot").hidden, false)
  assert.equal(nodes("panel-dot").hidden, false)
  assert.equal(nodes("panel-toggle").classList.contains("is-waiting"), true)
  assert.equal(nodes("panel-toggle").getAttribute("aria-label"), "导航（1 项待处理）")
  assert.equal(detailBadge("foc-stopped"), "已停止 · 步数超限")
  assert.equal(detailBadge("foc-wait-real"), "等你处理")
  assert.equal(detailBadge("foc-blocked-plain"), "已阻塞")
})

test("stopped focus detail shows the stop reason and stopped badge", async () => {
  const stopped = item("foc-stopped-detail", "stopped", { reason: "focus steps 3 reached limit 3" })
  await paint([stopped])
  assert.equal(detailBadge("foc-stopped-detail"), "已停止 · 步数超限")
  detail.openFocusDetail("foc-stopped-detail")
  const body = flatText(nodes("focus-detail-body"))
  assert.ok(body.includes("停止原因"))
  assert.ok(body.includes("focus steps 3 reached limit 3"))
  assert.equal(body.includes("放弃原因"), false)
  assert.equal(String(nodes("focus-detail-badge").dataset.state), "stopped")
  detail.closeFocusDetail()
})
