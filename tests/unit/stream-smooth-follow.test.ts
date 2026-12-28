import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleSlice, moduleText } from "./app-source.ts"

const constantsAndFollow = moduleSlice("scroll.js", "const RESTICK_GAP_PX", "\nexport {")
const bootSlice = moduleSlice("scroll.js", "function setBooting", "\nexport function wireScroll")
const wireTail = moduleText("scroll.js").slice(moduleText("scroll.js").indexOf("export function wireScroll"))
const scrollerSource = constantsAndFollow + "\n" + bootSlice + "\n" + wireTail.replace(/^export /gm, "")

type Frame = (stamp: number) => void

type HarnessOptions = {
  reduced?: boolean
  hidden?: boolean
  top?: number
  height?: number
  client?: number
  state?: Record<string, unknown>
}

function makeTimeline(options: HarnessOptions, listeners: Map<string, Set<(event: Record<string, unknown>) => void>>) {
  let top = options.top ?? 480
  let reads = 0
  let writes = 0
  const timeline: Record<string, unknown> = {
    get scrollTop() {
      reads += 1
      return top
    },
    set scrollTop(value: number) {
      writes += 1
      top = Math.max(0, Math.min(Number(value) || 0, Number(timeline.scrollHeight) - Number(timeline.clientHeight)))
    },
    scrollHeight: options.height ?? 1000,
    clientHeight: options.client ?? 500,
    addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
      const set = listeners.get(type) ?? new Set()
      set.add(handler)
      listeners.set(type, set)
    },
  }
  return { timeline, top: () => top, reads: () => reads, writes: () => writes }
}

function makeRuntime(options: HarnessOptions, frames: Map<number, Frame>) {
  let nextId = 1
  const docListeners = new Map<string, Set<(event: Record<string, unknown>) => void>>()
  const fakeWindow: Record<string, unknown> = {
    requestAnimationFrame: (callback: Frame) => {
      const id = nextId++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      frames.delete(id)
    },
    matchMedia: (query: string) => ({ matches: options.reduced === true, media: query }),
    getSelection: () => null,
    __ctrlReadingProgrammatic: () => {},
  }
  const fakeDocument: Record<string, unknown> = {
    hidden: options.hidden === true,
    body: null,
    getElementById: () => null,
    querySelector: () => null,
    addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
      const set = docListeners.get(type) ?? new Set()
      set.add(handler)
      docListeners.set(type, set)
    },
  }
  return { fakeWindow, fakeDocument, docListeners }
}

function makeFactory() {
  const body = [
    "const JUMP_PILL_MIN_ROWS = 2",
    "const STICK_POLL_MS = 450",
    "let settingsNotesFit = () => {}",
    "let scheduleTaskMeasure = () => {}",
    scrollerSource,
    "booting = false",
    "return { scheduleStickToBottom, noteTimelineScroll, noteSmoothSettle, scrollToBottom, stopStickToBottom, setBooting, wireScroll }",
  ].join("\n")
  return new Function("els", "state", "window", "document", "ResizeObserver", body) as (
    els: Record<string, unknown>,
    state: Record<string, unknown>,
    window: Record<string, unknown>,
    document: Record<string, unknown>,
    ResizeObserver: unknown,
  ) => {
    scheduleStickToBottom: () => void
    noteTimelineScroll: () => void
    noteSmoothSettle: (ms?: number) => void
    scrollToBottom: () => void
    stopStickToBottom: () => void
    setBooting: (value: boolean) => void
    wireScroll: (deps: Record<string, unknown>) => void
  }
}

function harness(options: HarnessOptions = {}) {
  const frames = new Map<number, Frame>()
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>()
  const time = makeTimeline(options, listeners)
  const runtime = makeRuntime(options, frames)
  const rows = { style: { transform: "", willChange: "" }, appendChild() {} }
  const state: Record<string, unknown> = {
    stickToBottom: true,
    lastTimelineScrollTop: 0,
    pendingNewCount: 0,
    jobCards: [],
    rows: [],
    partialEl: { row: {} },
    turn: { running: true },
    ...(options.state || {}),
  }
  const api = makeFactory()({ timeline: time.timeline, rows }, state, runtime.fakeWindow, runtime.fakeDocument, undefined)
  const pump = (stamp: number) => {
    const pending = [...frames.entries()]
    frames.clear()
    for (const [, callback] of pending) callback(stamp)
    return pending.length
  }
  const effective = () => time.top() - parseTranslate(rows.style.transform)
  const dispatch = (type: string, event: Record<string, unknown>) => {
    for (const handler of listeners.get(type) ?? []) handler(event)
  }
  return {
    api,
    timeline: time.timeline,
    rows,
    state,
    frames,
    document: runtime.fakeDocument,
    window: runtime.fakeWindow,
    pump,
    effective,
    dispatch,
    top: time.top,
    reads: time.reads,
    writes: time.writes,
  }
}

function parseTranslate(value: string): number {
  const matched = /translate3d\(0,(-?[0-9.]+)px,0\)/.exec(value)
  return matched ? Number(matched[1]) : 0
}

test("smooth follow advances in bounded subpixel steps without jumping lines", () => {
  const h = harness({ top: 480, height: 1000, client: 500 })
  h.api.scheduleStickToBottom()
  assert.equal(h.frames.size, 1, "one follow frame is scheduled")
  h.pump(1000)
  const afterFirst = h.top()
  const moved = h.effective() - 480
  assert.ok(moved > 0 && moved <= 19.01, `first frame moved ${moved}px`)
  assert.ok(afterFirst <= 500, "follow never passes the bottom target")
  assert.ok(h.rows.style.transform.startsWith("translate3d(0,-"), "subpixel remainder is painted with translate3d")
  const second = h.effective()
  h.pump(1016.7)
  const delta = h.effective() - second
  assert.ok(delta > 0 && delta <= 19.01, `second frame moved ${delta}px`)
  assert.ok(h.frames.size === 1, "follow keeps one frame in flight while streaming")
})

test("smooth follow caps fast growth at 19px per frame", () => {
  const h = harness({ top: 0, height: 4000, client: 500 })
  h.api.scheduleStickToBottom()
  let previous = 0
  for (let index = 0; index < 8; index += 1) {
    h.timeline.scrollHeight = 4000 + index * 80
    h.pump(1000 + index * 16.7)
    const now = h.effective()
    const step = now - previous
    assert.ok(step > 0 && step <= 19.01, `frame ${index} stepped ${step}px`)
    previous = now
  }
  assert.ok(h.frames.size === 1, "streaming keeps the follow loop alive")
})

test("smooth follow settles to exact bottom and clears transform when streaming completes", () => {
  const h = harness({ top: 420, height: 1000, client: 500 })
  h.api.scheduleStickToBottom()
  h.pump(1000)
  h.state.partialEl = null
  h.state.turn = { running: false }
  h.api.scheduleStickToBottom()
  let guard = 0
  while (h.frames.size > 0 && guard < 120) {
    h.pump(1016.7 * (guard + 1))
    guard += 1
  }
  assert.equal(h.frames.size, 0, "follow rAF stops after convergence")
  assert.equal(h.top(), 500, "settles on the bottom target")
  assert.equal(h.rows.style.transform, "", "transform compensation is cleared")
  assert.equal(h.rows.style.willChange, "", "will-change is cleared")
})

test("sending and optimistic rows use smooth follow instead of snapping on insert", () => {
  const sending = harness({ top: 480, height: 1000, client: 500, state: { partialEl: null, turn: null, sending: true } })
  sending.api.scheduleStickToBottom()
  assert.equal(sending.frames.size, 1, "sending schedules a follow frame")
  sending.pump(1000)
  const moved = sending.effective() - 480
  assert.ok(moved > 0 && moved <= 19.01, `sending follow moved ${moved}px, not a full jump`)
  assert.ok(sending.top() <= 500, "sending follow never passes the bottom target")
  const optimistic = harness({ top: 480, height: 1000, client: 500, state: { partialEl: null, turn: null, sending: false, optimisticRows: [{ id: "pending" }] } })
  optimistic.api.scheduleStickToBottom()
  assert.equal(optimistic.frames.size, 1, "an optimistic row keeps smooth follow after the send promise settles")
  optimistic.pump(1000)
  const optimisticMoved = optimistic.effective() - 480
  assert.ok(optimisticMoved > 0 && optimisticMoved <= 19.01, `optimistic follow moved ${optimisticMoved}px, not a full jump`)
})

test("a settling turn keeps smooth follow after the run panel hides", () => {
  const h = harness({ top: 480, height: 1000, client: 500, state: { partialEl: null, turn: null, sending: false } })
  h.api.noteSmoothSettle(600)
  h.api.scheduleStickToBottom()
  assert.equal(h.frames.size, 1, "the settle window still schedules a follow frame")
  h.pump(1000)
  const moved = h.effective() - 480
  assert.ok(moved > 0 && moved <= 19.01, `settle follow moved ${moved}px, not a snap`)
})

test("reduced motion skips smooth interpolation and pins directly", () => {
  const h = harness({ reduced: true, top: 0, height: 1000, client: 500 })
  h.api.scheduleStickToBottom()
  assert.equal(h.frames.size, 1)
  h.pump(1000)
  assert.equal(h.top(), 500, "reduced motion lands at the bottom in one step")
  assert.equal(h.rows.style.transform, "", "no transform compensation under reduced motion")
  assert.equal(h.frames.size, 0, "no follow loop is left running")
  h.api.noteSmoothSettle(600)
  h.timeline.scrollTop = 0
  h.api.scheduleStickToBottom()
  assert.equal(h.frames.size, 1, "reduced motion still schedules one settle frame")
  h.pump(1000)
  assert.equal(h.top(), 500, "reduced motion settle pins to the bottom directly")
  assert.equal(h.rows.style.transform, "", "reduced motion settle writes no transform")
  assert.equal(h.frames.size, 0, "reduced motion settle stops its loop")
})

test("a genuine upward scroll detaches the follower and leaves the reader alone", () => {
  const h = harness({ top: 480, height: 1000, client: 500 })
  h.api.scheduleStickToBottom()
  h.pump(1000)
  const written = h.top()
  h.timeline.scrollTop = written - 60
  h.api.noteTimelineScroll()
  h.pump(1016.7)
  assert.equal(h.state.stickToBottom, false, "reader intent wins over auto-follow")
  assert.equal(h.rows.style.transform, "", "transform compensation is cleared on detach")
  assert.equal(h.frames.size, 0, "follow loop stops after detach")
  h.api.scheduleStickToBottom()
  assert.equal(h.frames.size, 0, "detached schedule does not re-arm")
  assert.equal(h.top(), written - 60, "reader position is preserved")
})

test("a browser clamp from shrinking content resyncs without detaching", () => {
  const h = harness({ top: 480, height: 1000, client: 500 })
  h.api.scheduleStickToBottom()
  h.pump(1000)
  const written = h.top()
  h.timeline.scrollHeight = written + 500 - 1
  h.timeline.scrollTop = written - 1
  h.api.scheduleStickToBottom()
  h.pump(1016.7)
  assert.equal(h.state.stickToBottom, true, "clamp shrink keeps the dock")
  assert.equal(h.frames.size, 1, "follow keeps running after a clamp")
})

test("trusted wheel and touch drag up interrupt follow while synthetic events do not", () => {
  const h = harness({ top: 480, height: 1000, client: 500 })
  h.api.wireScroll({ settingsNotesFit: () => {}, scheduleTaskMeasure: () => {} })
  h.api.scheduleStickToBottom()
  h.pump(1000)
  h.dispatch("wheel", { isTrusted: false, deltaY: -20 })
  assert.equal(h.state.stickToBottom, true, "synthetic events are ignored")
  h.dispatch("wheel", { isTrusted: true, deltaY: -20 })
  assert.equal(h.state.stickToBottom, false, "trusted wheel up detaches")
  h.state.stickToBottom = true
  h.dispatch("touchstart", { touches: [{ clientY: 200 }] })
  h.dispatch("touchmove", { isTrusted: true, touches: [{ clientY: 190 }] })
  assert.equal(h.state.stickToBottom, true, "dragging up must move the finger upward")
  h.dispatch("touchmove", { isTrusted: true, touches: [{ clientY: 230 }] })
  assert.equal(h.state.stickToBottom, false, "downward finger drag detaches")
})

test("a hidden page stops scheduling follow frames", () => {
  const h = harness({ top: 480, height: 1000, client: 500 })
  h.api.scheduleStickToBottom()
  h.document.hidden = true
  h.pump(1000)
  assert.equal(h.frames.size, 0, "hidden page schedules no follow frame")
  assert.equal(h.state.stickToBottom, true, "dock flag stays intact for return")
  assert.equal(h.rows.style.transform, "", "no stale transform is left behind while hidden")
})
