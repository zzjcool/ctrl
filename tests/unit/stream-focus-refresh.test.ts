import assert from "node:assert/strict"
import { test } from "node:test"
import { POLL_CATCHUP_MS } from "../../src/web/public/constants.js"
import { startStream, stopStream, wireStream } from "../../src/web/public/stream.js"
import { loadApp, reply, resetRequests, respondWith } from "./app-module.ts"

class FakeEventSource {
  static open: FakeEventSource[] = []
  url: string
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  listeners = new Map<string, Array<(event: { data: string }) => void>>()
  constructor(url: string) {
    this.url = url
    FakeEventSource.open.push(this)
  }
  addEventListener(topic: string, listener: (event: { data: string }) => void): void {
    const bucket = this.listeners.get(topic) ?? []
    bucket.push(listener)
    this.listeners.set(topic, bucket)
  }
  emit(topic: string, raw: string): void {
    for (const listener of this.listeners.get(topic) ?? []) listener({ data: raw })
  }
  close(): void {
    this.closed = true
  }
}

test("multiple focus.update frames coalesce into one catch-up poll after the debounce window", () => {
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  const polls: Array<{ delay: number; urgent: boolean | undefined }> = []
  const timers: Array<{ id: number; wait: number; run: () => void; cleared: boolean }> = []
  let nextId = 1
  const fakeDocument = { readyState: "complete", visibilityState: "visible", addEventListener: () => undefined }
  const fakeWindow = {
    EventSource: FakeEventSource,
    setTimeout: (run: () => void, wait: number) => {
      const entry = { id: nextId, wait, run, cleared: false }
      nextId += 1
      timers.push(entry)
      return entry.id
    },
    clearTimeout: (id: number) => {
      const found = timers.find((entry) => entry.id === id)
      if (found) found.cleared = true
    },
  }
  FakeEventSource.open = []
  scope.window = fakeWindow
  scope.document = fakeDocument
  try {
    wireStream({ state: { streamLive: false, turn: null, errors: 0 }, setConnected: () => undefined, syncRunPanel: () => undefined, schedulePoll: (delay: number, urgent?: boolean) => polls.push({ delay, urgent }) })
    assert.notEqual(startStream(), null)
    const source = FakeEventSource.open[0]
    assert.ok(source)
    source.onopen?.()
    polls.length = 0
    source.emit("focus.update", JSON.stringify({ id: "foc-1" }))
    source.emit("focus.update", JSON.stringify({ id: "foc-2" }))
    source.emit("focus.update", JSON.stringify({ id: "foc-3" }))
    assert.deepEqual(polls, [], "focus.update is debounced instead of polling immediately")
    const focusTimers = timers.filter((entry) => !entry.cleared)
    assert.equal(focusTimers.length, 1, "all frames in the window share one timer")
    assert.equal(focusTimers[0]?.wait, 600)
    focusTimers[0]?.run()
    assert.deepEqual(polls, [{ delay: POLL_CATCHUP_MS, urgent: true }], "three frames produce one catch-up poll that also refreshes counts and the open detail")
    source.emit("focus.update", JSON.stringify({ id: "foc-4" }))
    const next = timers.filter((entry) => !entry.cleared && entry.run !== focusTimers[0]?.run)[0]
    assert.ok(next, "a later frame opens a fresh window")
    next.run()
    assert.equal(polls.length, 2)
    source.emit("job.update", JSON.stringify({ id: "job-1" }))
    assert.deepEqual(polls.at(-1), { delay: POLL_CATCHUP_MS, urgent: true }, "other topics keep the catch-up poll")
  } finally {
    stopStream()
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})

test("focus.update without window timers still schedules one catch-up poll without throwing", async () => {
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  const previousSetTimeout = scope.setTimeout
  const fresh = (await import(new URL("../../src/web/public/stream.js?no-timers", import.meta.url).href)) as Record<string, any>
  const polls: number[] = []
  const fakeDocument = { readyState: "complete", visibilityState: "visible", addEventListener: () => undefined }
  const fakeWindow = { EventSource: FakeEventSource }
  FakeEventSource.open = []
  scope.window = fakeWindow
  scope.document = fakeDocument
  scope.setTimeout = undefined
  try {
    fresh.wireStream({ state: { streamLive: false, turn: null, errors: 0 }, setConnected: () => undefined, schedulePoll: (delay: number) => polls.push(delay) })
    fresh.startStream()
    const source = FakeEventSource.open[0]
    assert.ok(source)
    source.onopen?.()
    polls.length = 0
    source.emit("focus.update", JSON.stringify({ id: "foc-square" }))
    assert.deepEqual(polls, [POLL_CATCHUP_MS])
  } finally {
    fresh.stopStream()
    scope.setTimeout = previousSetTimeout
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})


test("focus.update with a focus refresher reloads the panel without a full catch-up poll", async () => {
  const fresh = (await import(new URL("../../src/web/public/stream.js?focus-light", import.meta.url).href)) as Record<string, any>
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  const polls: unknown[] = []
  const refreshes: number[] = []
  const timers: Array<{ id: number; wait: number; run: () => void; cleared: boolean }> = []
  let nextId = 1
  const fakeDocument = { readyState: "complete", visibilityState: "visible", addEventListener: () => undefined }
  const fakeWindow = {
    EventSource: FakeEventSource,
    setTimeout: (run: () => void, wait: number) => {
      const entry = { id: nextId, wait, run, cleared: false }
      nextId += 1
      timers.push(entry)
      return entry.id
    },
    clearTimeout: (id: number) => {
      const found = timers.find((entry) => entry.id === id)
      if (found) found.cleared = true
    },
  }
  FakeEventSource.open = []
  scope.window = fakeWindow
  scope.document = fakeDocument
  try {
    fresh.wireStream({ state: { streamLive: false, turn: null, errors: 0 }, setConnected: () => undefined, schedulePoll: (delay: number) => polls.push(delay), refreshFocus: () => refreshes.push(1), refreshCounts: () => undefined })
    assert.notEqual(fresh.startStream(), null)
    const source = FakeEventSource.open[0]
    assert.ok(source)
    source.onopen?.()
    polls.length = 0
    source.emit("focus.update", JSON.stringify({ id: "foc-light" }))
    const timer = timers.filter((entry) => !entry.cleared).at(-1)
    assert.equal(timer?.wait, 600)
    timer?.run()
    assert.equal(refreshes.length, 1)
    assert.deepEqual(polls, [], "a state change refreshes the focus panel instead of the whole poll group")
  } finally {
    fresh.stopStream()
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})

test("the focus list refresh hook runs after a successful list update and ignores callback errors", async () => {
  const app = await loadApp()
  const focus = (await import(new URL("../../src/web/public/focus.js", import.meta.url).href)) as Record<string, any>
  const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
  let calls = 0
  let loadedAtCall = false
  focus.setFocusListRefreshHook(() => {
    calls += 1
    loadedAtCall = store.state.focusLoaded === true
    throw new Error("hook failure is ignored")
  })
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: [], total: 0, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [], unreadCount: 0, finishedTotal: 0 })
    return reply({})
  })
  const ok = await (app.refreshFocus() as Promise<boolean>)
  assert.equal(ok, true, "a throwing hook does not change the refresh result")
  assert.equal(calls, 1, "the hook runs once after state.focus and state.focusLoaded update")
  assert.equal(loadedAtCall, true)
  assert.equal(store.state.focusLoaded, true)
  focus.setFocusListRefreshHook("not a function")
  resetRequests()
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  assert.equal(calls, 1, "a non-function clears the hook")
  focus.setFocusListRefreshHook(() => undefined)
})
