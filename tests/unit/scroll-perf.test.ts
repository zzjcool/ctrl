import assert from "node:assert/strict"
import { test } from "node:test"
import { appSources, moduleSlice } from "./app-source.ts"

const appJs = appSources()

function constantOf(name: string): string {
  const found = new RegExp(`const ${name} = [^\\n]+`).exec(appJs)
  assert.ok(found, `app.js is missing the ${name} constant`)
  return found[0]
}

const scrollerSource = moduleSlice("scroll.js", "let stickObserver", "\nexport {")
const constantsSource = ["RESTICK_GAP_PX", "STICK_POLL_MS", "STICK_SLACK_PX", "JUMP_PILL_MIN_ROWS"].map(constantOf).join("\n")

type HarnessOptions = {
  timeline?: Record<string, unknown>
  state?: Record<string, unknown>
}

function harness(options: HarnessOptions = {}) {
  const frames = new Map<number, () => void>()
  let nextId = 1
  const measure = { calls: 0 }
  const fit = { calls: 0 }
  const window = {
    requestAnimationFrame: (callback: () => void) => { const id = nextId++; frames.set(id, callback); return id },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
  }
  const timeline = options.timeline ?? { scrollTop: 0, scrollHeight: 641, clientHeight: 641 }
  const els = { timeline, rows: { appendChild: (_node: unknown) => {} } }
  const state = { stickToBottom: true, lastTimelineScrollTop: 0, pendingNewCount: 0, jobCards: [], rows: [], ...(options.state || {}) }
  const body = [
    constantsSource,
    scrollerSource,
    "booting = false",
    "return { scrollToBottom, noteTimelineScroll, onViewportResize, watchTimelineFrame, scheduleStickToBottom }",
  ].join("\n")
  const factory = new Function("els", "state", "window", "ResizeObserver", "scheduleTaskMeasure", "settingsNotesFit", body) as (
    els: object,
    state: object,
    window: object,
    ResizeObserver: unknown,
    scheduleTaskMeasure: () => void,
    settingsNotesFit: () => void,
  ) => {
    scrollToBottom: () => void
    noteTimelineScroll: () => void
    onViewportResize: () => void
    watchTimelineFrame: () => void
    scheduleStickToBottom: () => void
  }
  let observer: { callback: () => void } | null = null
  class Observer {
    callback: () => void
    constructor(callback: () => void) {
      this.callback = callback
      observer = this
    }
    observe() {}
    disconnect() {}
  }
  const api = factory(
    els,
    state,
    window,
    Observer,
    () => {
      measure.calls += 1
    },
    () => {
      fit.calls += 1
    },
  )
  const flush = () => {
    for (let guard = 0; guard < 10 && frames.size > 0; guard += 1) {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback()
    }
  }
  return {
    els,
    state,
    window,
    frames,
    measure,
    fit,
    api,
    flush,
    observer: () => observer,
  }
}

test("scrollToBottom reads geometry before the write and records the target without a layout readback", () => {
  const h = harness()
  const timeline = h.els.timeline as Record<string, unknown>
  let top = 0
  let wrote = false
  let writes = 0
  let readsAfterWrite = 0
  const order: string[] = []
  Object.defineProperty(timeline, "scrollTop", {
    configurable: true,
    get: () => {
      if (wrote) readsAfterWrite += 1
      return top
    },
    set: (value: number) => {
      writes += 1
      top = value
      wrote = true
      order.push("write")
    },
  })
  timeline.scrollHeight = 9000
  timeline.clientHeight = 641
  const programmatic = h.window as Record<string, unknown>
  programmatic.__ctrlReadingProgrammatic = (value: number) => {
    order.push(`programmatic:${value}`)
  }
  h.api.scrollToBottom()
  assert.equal(writes, 1, "one scrollTop write")
  assert.equal(readsAfterWrite, 0, "no scrollTop read after the write")
  assert.equal(top, 9000)
  assert.equal(h.state.lastTimelineScrollTop, 9000, "the target is recorded without reading it back")
  assert.deepEqual(order, ["programmatic:8359", "write"], "the reading-position hook receives the clamped target before the write")
})

test("scroll events coalesce into one frame and perform no geometry reads until the frame runs", () => {
  const reads = { count: 0 }
  let top = 8359
  const timeline = {
    get scrollTop() {
      reads.count += 1
      return top
    },
    set scrollTop(value: number) {
      top = value
    },
    get scrollHeight() {
      reads.count += 1
      return 9000
    },
    get clientHeight() {
      reads.count += 1
      return 641
    },
  }
  const h = harness({
    timeline,
    state: { stickToBottom: true, lastTimelineScrollTop: 8359 },
  })
  for (let step = 0; step < 5; step += 1) {
    top = 8300 - step * 10
    h.api.noteTimelineScroll()
  }
  assert.equal(h.frames.size, 1, "five scroll events share one animation frame")
  assert.equal(reads.count, 0, "no geometry is touched before the frame")
  assert.equal(h.state.lastTimelineScrollTop, 8359, "the anchor waits for the frame")
  h.flush()
  assert.equal(h.frames.size, 0)
  assert.ok(reads.count > 0, "the frame samples geometry once")
  assert.equal(h.state.lastTimelineScrollTop, 8260)
  assert.equal(h.state.stickToBottom, false)
})

test("resize events coalesce into one frame and defer measuring job cards and settings notes", () => {
  const h = harness({ state: { jobCards: [{}] } })
  for (let index = 0; index < 5; index += 1) h.api.onViewportResize()
  assert.equal(h.frames.size, 1, "five resize events share one animation frame")
  assert.equal(h.measure.calls, 0, "job card measurement waits for the frame")
  assert.equal(h.fit.calls, 0, "settings note fit waits for the frame")
  h.flush()
  assert.equal(h.frames.size, 0)
  assert.equal(h.measure.calls, 1)
  assert.equal(h.fit.calls, 1)
})

test("timeline frame growth keeps the bottom pinned before paint", () => {
  const h = harness({ timeline: { scrollTop: 0, scrollHeight: 9000, clientHeight: 641 } })
  h.api.watchTimelineFrame()
  const observer = h.observer()
  assert.ok(observer, "a ResizeObserver watches the timeline")
  observer.callback()
  assert.equal(h.els.timeline.scrollTop, 9000)
  assert.equal(h.frames.size, 0)
})
