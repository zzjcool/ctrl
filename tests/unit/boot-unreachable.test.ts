import assert from "node:assert/strict"
import { test } from "node:test"
import { element, ensureElement, flatText, loadApp, reply, requests, resetRequests, respondWith } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"
import { moduleSlice } from "./app-source.ts"

const app = await loadApp()

const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>

const boot = (await import(new URL("../../src/web/public/boot-skeleton.js", import.meta.url).href)) as Record<string, any>

const timeline = (await import(new URL("../../src/web/public/timeline.js", import.meta.url).href)) as Record<string, any>

const api = (await import(new URL("../../src/web/public/api.js", import.meta.url).href)) as Record<string, any>

const state = store.state as Record<string, any>

function node(): FakeElement {
  return ensureElement("timeline")
}

function notes(): FakeElement[] {
  return node().querySelectorAll(".boot-note") as FakeElement[]
}

function retries(): FakeElement[] {
  return node().querySelectorAll(".ui-retry") as FakeElement[]
}

function click(button: FakeElement): void {
  for (const handler of button.handlers.get("click") ?? []) handler({ target: button })
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function reset(): void {
  state.loaded = true
  boot.revealTimelineStatus()
  boot.clearTimelineProblem()
  state.loaded = false
  state.eventCount = 0
  state.oldest = null
  state.stickToBottom = false
  resetRequests()
  respondWith(null)
}

test("the boot retry line counts attempts and waited seconds", () => {
  const loop = moduleSlice("app.js", "while (!state.loaded)", "schedulePoll(")
  assert.match(loop, /showTimelineProblem\(/, "each failed boot attempt keeps a standing line on the timeline")
  assert.match(loop, /第 \$\{attempt\} 次/, "the line says which attempt is running")
  assert.match(loop, /已等待 \$\{/, "the line says how long the panel has been waiting")
})

test("an unreachable cold start leaves a standing alert and a retry, not a blank timeline", () => {
  reset()
  const timelineEl = node()
  timelineEl.classList.add("is-booting")

  app.revealTimeline()

  assert.equal(timelineEl.classList.contains("is-booting"), false, "the veil still lifts")
  const found = notes()
  assert.equal(found.length, 1, "the lifted veil says why the timeline is empty")
  assert.equal(found[0].getAttribute("role"), "alert", "a standing fault is announced, not hidden in a polite log")
  assert.match(flatText(found[0]), /会话还没读出来/, "it names the read, not the connection channel")
  const retry = retries()
  assert.equal(retry.length, 1, "the line carries one way back")
  assert.equal(retry[0].tagName, "BUTTON", "the retry is a button, so it is keyboard reachable")
  assert.equal(retry[0].textContent, "重试")
})

test("a timeline that loaded reveals with no error line", () => {
  reset()
  state.loaded = true

  app.revealTimeline()

  assert.deepEqual(notes(), [], "a good load is never reported as a fault")
  assert.deepEqual(retries(), [])
})

test("the reveal keeps a standing read problem after a load that landed", () => {
  reset()
  state.loaded = true
  boot.showTimelineProblem("拉不到会话：请求超时")

  app.revealTimeline()

  assert.equal(notes().length, 1, "the region failed, so the reveal must not paint over it")
})

test("the retry reads the tail again and the line leaves when the read lands", async () => {
  reset()
  state.loaded = true
  boot.showTimelineProblem("拉不到会话：请求超时")
  respondWith(() => Promise.resolve(reply({ total: 0, events: [] })))

  click(retries()[0])
  assert.equal(notes().length, 1, "the line stays while the fresh read is in flight")

  await settle()
  await settle()

  assert.equal(notes().length, 0, "the line goes when the region succeeds")
  assert.ok(
    requests.some((call) => call.path.includes("/events?tail=")),
    "the retry asks the server for the tail again",
  )
})

test("a failed tail read keeps a standing line instead of only a toast that fades", async () => {
  reset()
  state.loaded = true
  respondWith(() => Promise.reject(new Error("离线")))

  await timeline.loadTail({ scroll: false })

  const found = notes()
  assert.equal(found.length, 1, "the failure is still on screen after the toast would have left")
  assert.match(flatText(found[0]), /会话加载失败：离线/)
  assert.equal(found[0].getAttribute("role"), "alert")
  const toast = element("toast")
  assert.ok(toast)
  assert.deepEqual(toast.children, [], "one failure is drawn on one channel")
})

test("a tail read that lands clears the line a previous failure left", async () => {
  reset()
  state.loaded = true
  boot.showTimelineProblem("拉不到会话：离线")
  respondWith(() => Promise.resolve(reply({ total: 2, events: [] })))

  await timeline.loadTail({ scroll: false })

  assert.deepEqual(notes(), [])
})

test("a first-frame failure drops the connection indicator instead of faking a healthy one", () => {
  const firstPaint = moduleSlice("app.js", "async function tryLoadAgent", "function submitComposer")
  assert.match(firstPaint, /catch\s*\{\s*setConnected\(false\)/, "the first failed read must paint the offline state")

  api.setConnected(false)

  assert.equal(element("conn-dot")?.className, "dot dot-fail")
  assert.equal(element("conn-text")?.textContent, "已断开")
  assert.equal(element("body")?.getAttribute("data-conn"), "down")
  assert.equal(element("body")?.classList.contains("is-conn-fail"), true)
})
