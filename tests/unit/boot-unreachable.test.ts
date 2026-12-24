import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { element, ensureElement, flatText, loadApp, reply, requests, resetRequests, respondWith, resetTimers } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"
import { moduleSlice } from "./app-source.ts"

const app = await loadApp()

const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>

const boot = (await import(new URL("../../src/web/public/boot-skeleton.js", import.meta.url).href)) as Record<string, any>

const timeline = (await import(new URL("../../src/web/public/timeline.js", import.meta.url).href)) as Record<string, any>

const api = (await import(new URL("../../src/web/public/api.js", import.meta.url).href)) as Record<string, any>

const state = store.state as Record<string, any>

function node(): FakeElement {
  return ensureElement("load-state")
}

function timelineNode(): FakeElement {
  return ensureElement("timeline")
}

function status(): FakeElement {
  return ensureElement("load-state-text")
}

function detail(): FakeElement {
  return ensureElement("load-state-detail")
}

function detailText(): FakeElement {
  return ensureElement("load-state-detail-text")
}

function retry(): FakeElement {
  return ensureElement("load-state-retry")
}

function click(button: FakeElement): void {
  for (const handler of button.handlers.get("click") ?? []) handler({ target: button })
}

function reset(): void {
  resetTimers()
  state.loaded = false
  state.eventCount = 0
  state.oldest = null
  state.rows = []
  state.stickToBottom = false
  state.auth.locked = false
  state.auth.required = false
  state.auth.authenticated = true
  state.auth.busy = false
  boot.configureRetryDelays([60000, 60000, 60000, 60000])
  boot.setLoadOnline(true)
  boot.clearTimelineProblem()
  boot.beginLoadRecovery()
  timelineNode().className = "timeline is-booting"
  resetRequests()
  respondWith(null)
}

function fail(message: string, status: number): Error {
  const error = new Error(message) as Error & { status: number }
  error.status = status
  return error
}

function loadedWithRows(): void {
  state.loaded = true
  state.eventCount = 2
  state.rows = [{ seq: 1, el: {} }, { seq: 2, el: {} }]
}

test("the boot loop waits for recovery instead of painting a raw counted error", () => {
  const loop = moduleSlice("app.js", "beginLoadRecovery()", "schedulePoll(")
  assert.match(loop, /beginLoadRecovery\(/, "boot starts the recovery state machine before its first attempt")
  assert.match(loop, /await bootPause\(\)/, "a failed attempt waits for the recovery timer or an immediate retry")
  assert.doesNotMatch(loop, /showTimelineProblem\(/, "boot never paints a raw retry sentence into the timeline")
  assert.doesNotMatch(loop, /第 \$\{attempt\} 次/, "the friendly state does not expose an attempt counter as an error")
  assert.doesNotMatch(loop, /toast\("暂时无法连接/, "the failure stays on one channel instead of also firing a toast")
  assert.doesNotMatch(moduleSlice("boot-skeleton.js", "function failureText", "function failureDetail"), /ctrl 没有回应|会话还没读出来/)
})

test("a hanging first attempt keeps the skeleton and shows a slow loading line instead of an error", () => {
  reset()
  boot.noteSlowBoot()
  assert.equal(node().hidden, false, "after the fallback delay the wait is named")
  assert.equal(status().textContent, "正在连接会话，请稍候…")
  assert.equal(node().dataset.layout, "banner")
  assert.equal(retry().hidden, true, "a still-pending read offers no misleading retry")
  assert.equal(element("body")?.getAttribute("data-load"), "loading")
  assert.notEqual(element("bar-conn")?.textContent, "已断开")
  assert.equal(timelineNode().classList.contains("is-booting"), true, "the skeleton stays up while the request is still in flight")
  assert.equal(timelineNode().querySelectorAll(".boot-note").length, 0, "no raw standing error is painted into the timeline")
})

test("a transient boot failure shows a friendly reconnecting state and keeps the skeleton", () => {
  reset()
  boot.showTimelineProblem(fail("HTTP 503", 503))
  assert.equal(node().hidden, false)
  assert.equal(status().textContent, "正在重新连接…")
  assert.equal(node().dataset.phase, "retrying")
  assert.equal(node().dataset.layout, "banner")
  assert.equal(node().getAttribute("role"), "status")
  assert.equal(retry().hidden, false)
  assert.equal(retry().textContent, "立即重试")
  assert.match(readFileSync(new URL("../../src/web/public/index.html", import.meta.url), "utf8"), /<button class="btn-apply load-state-retry" id="load-state-retry" type="button">/)
  assert.equal(detail().hidden, true, "transient retries keep technical details out of the way")
  assert.equal(flatText(node()).includes("HTTP 503"), false, "the raw error never reaches the visible status line")
  assert.equal(element("bar-conn")?.textContent, "重连中")
  assert.equal(element("body")?.getAttribute("data-conn"), "polling")
  assert.equal(element("body")?.getAttribute("data-load"), "retrying")
  assert.equal(timelineNode().querySelectorAll(".boot-note").length, 0)
})

test("exhausted retries become a friendly standing alert with details and a retry", () => {
  reset()
  boot.configureRetryDelays([1, 1])
  for (let attempt = 0; attempt < 3; attempt += 1) boot.showTimelineProblem(fail("HTTP 503", 503))
  assert.equal(node().hidden, false)
  assert.equal(status().textContent, "暂时无法连接到 ctrl，请稍后重试。")
  assert.equal(node().dataset.phase, "failed")
  assert.equal(node().dataset.layout, "card")
  assert.equal(node().getAttribute("role"), "alert")
  assert.equal(retry().textContent, "重试")
  assert.equal(detail().hidden, false)
  assert.match(detailText().textContent, /HTTP 503/)
  assert.match(detailText().textContent, /已自动重试 2 次/)
  assert.equal(flatText(status()).includes("HTTP 503"), false, "raw server text is only in the folded detail")
  assert.equal(element("body")?.getAttribute("data-load"), "failed")
})

test("a fatal first tail failure with no rendered rows stays a centered card", () => {
  reset()
  state.eventCount = 2
  boot.showTimelineProblem(fail("HTTP 404", 404))
  assert.equal(node().hidden, false)
  assert.equal(node().dataset.phase, "failed")
  assert.equal(node().dataset.layout, "card")
  assert.equal(node().getAttribute("role"), "alert")
  assert.equal(status().textContent, "页面接口与当前服务版本不匹配，请刷新页面或确认服务已更新。")
})

test("a failed tail read with existing content keeps the rows and uses a banner instead of clearing the timeline", async () => {
  reset()
  loadedWithRows()
  boot.revealTimelineStatus()
  respondWith(() => Promise.reject(fail("HTTP 503", 503)))
  const before = state.rows.length
  const result = await timeline.loadTail({ scroll: false })
  assert.notEqual(result, true, "the boot load can tell the tail did not land")
  assert.equal(state.rows.length, before, "existing rows are never cleared by a failed tail read")
  assert.equal(state.loaded, true)
  assert.equal(node().hidden, false)
  assert.equal(node().dataset.phase, "retrying")
  assert.equal(node().dataset.layout, "banner", "content gets a light banner, not an empty-state card")
  assert.equal(status().textContent, "正在重新连接…")
  assert.equal(flatText(node()).includes("HTTP 503"), false)
  assert.equal(element("toast")?.children.length, 0, "one failure is drawn on one channel")
})

test("a tail read that lands clears the recovery state and restores content", async () => {
  reset()
  loadedWithRows()
  boot.revealTimelineStatus()
  boot.showTimelineProblem(fail("HTTP 503", 503))
  assert.equal(node().hidden, false)
  respondWith(() => Promise.resolve(reply({ total: 2, events: [] })))
  const result = await timeline.loadTail({ scroll: false })
  assert.equal(result, true)
  assert.equal(node().hidden, true)
  assert.equal(element("bar-conn")?.textContent === "重连中", false)
  assert.equal(state.rows.length, 2, "a successful refresh leaves the loaded rows in place")
})

test("the retry button asks again through the wired recovery callback", () => {
  reset()
  loadedWithRows()
  boot.revealTimelineStatus()
  boot.showTimelineProblem(fail("HTTP 503", 503))
  resetRequests()
  click(retry())
  assert.equal(node().dataset.phase, "retrying")
  assert.equal(status().textContent, "正在重新连接…")
  assert.equal(requests.length, 0, "the retry schedules the immediate poll instead of issuing a parallel tail read")
})

test("offline shows the offline copy and online returns to retrying without clearing content", () => {
  reset()
  loadedWithRows()
  boot.revealTimelineStatus()
  boot.setLoadOnline(false)
  assert.equal(node().hidden, false)
  assert.equal(node().dataset.phase, "offline")
  assert.equal(status().textContent, "网络已断开，恢复网络后会自动重连")
  assert.equal(node().getAttribute("role"), "status")
  assert.equal(element("bar-conn")?.textContent, "已离线")
  assert.equal(state.rows.length, 2)
  boot.setLoadOnline(true)
  assert.equal(node().dataset.phase, "retrying")
  assert.equal(status().textContent, "正在重新连接…")
  assert.equal(element("bar-conn")?.textContent, "重连中")
})

test("unauthorized hides the load state, names the lock in the status bar and keeps the auth drawer", () => {
  reset()
  boot.lockForAuth()
  assert.equal(state.auth.locked, true)
  assert.equal(node().hidden, true, "the unlock gate owns this state, not a connection error")
  assert.equal(element("body")?.getAttribute("data-load"), "unauthorized")
  assert.equal(element("bar-conn")?.textContent, "需要解锁")
  assert.equal(element("auth-drawer")?.hidden, false)
  boot.unlockForAuth()
  assert.equal(state.auth.locked, false)
  assert.equal(node().hidden, true)
})

test("a first-frame failure passes its cause to the connection state instead of swallowing it", () => {
  const firstPaint = moduleSlice("app.js", "async function tryLoadAgent", "function submitComposer")
  assert.match(firstPaint, /catch \(error\) \{\s*setConnected\(false, undefined, error\)/, "the first failed read paints the recovery state with its cause")
  api.setConnected(false, undefined, fail("HTTP 503", 503))
  assert.equal(element("bar-conn")?.textContent, "重连中")
})
