import assert from "node:assert/strict"
import { test } from "node:test"
import { appSources, moduleSlice, moduleText, webModuleSource } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end).replace(/^export /gm, "")
}

function constantOf(name: string): string {
  const found = new RegExp(`const ${name} = [^\\n]+`).exec(appJs)
  assert.ok(found, `app.js is missing the ${name} constant`)
  return found[0]
}

const scrollerSource = moduleSlice("scroll.js", "let stickObserver", "\nexport {")
const setBootingSource = moduleSlice("scroll.js", "function setBooting", "\nexport function wireScroll")
const appendSource = `${webModuleSource("timeline-order.js")}\n${sliceFrom("function appendEvents", "function prependEvents")}\n${sliceFrom("function claimOptimisticUser(", "function buildPartial()")}`
const tailSource = sliceFrom("async function loadTail", "export function separator")
const bootSource = sliceFrom("async function tryLoadAgent", "function bind")
const bootFnSource = sliceFrom("async function boot", "void boot()")
const constantsSource = ["RESTICK_GAP_PX", "STICK_POLL_MS", "STICK_SLACK_PX"].map(constantOf).join("\n")
const bootConstantsSource = ["POLL_RUNNING_MS", "POLL_IDLE_MS", "BOOT_REVEAL_FALLBACK_MS"].map(constantOf).join("\n")

type Timeline = { scrollTop: number; scrollHeight: number; clientHeight: number }

type State = {
  stickToBottom: boolean
  lastTimelineScrollTop: number
  eventCount?: number
  loaded?: boolean
  pendingNewCount?: number
  pendingEl?: unknown
  rows?: { day: string | null; date: string; el: object }[]
  auth?: { locked: boolean; required?: boolean; checked?: boolean; busy?: boolean }
}

type FakeResizeObserver = {
  callback: () => void
  disconnected: boolean
  target: unknown
  observe: (target: unknown) => void
  disconnect: () => void
  fire: () => void
}

type Observed = {
  els: { timeline: Timeline; rows: { appendChild: (node: unknown) => void } }
  state: State
  frames: Map<number, () => void>
  timeouts: Map<number, () => void>
  intervals: Map<number, () => void>
  observers: FakeResizeObserver[]
  runTimeouts: () => void
  runIntervals: () => void
  flushFrames: () => void
}

type ScrollerApi = {
  scrollToBottom: () => void
  stopStickToBottom: () => void
  stickOnce: () => void
  scheduleStickToBottom: () => void
  noteTimelineScroll: () => void
  watchTimelineGrowth: () => void
  setBooting: (value: boolean) => void
  isBooting: () => boolean
}

type Scroller = Observed & ScrollerApi

function fakes(options: { timeline?: Partial<Timeline>; state?: Partial<State> }) {
  const frames = new Map<number, () => void>()
  const timeouts = new Map<number, () => void>()
  const intervals = new Map<number, () => void>()
  const observers: FakeResizeObserver[] = []
  let nextId = 1

  class Observer implements FakeResizeObserver {
    callback: () => void
    disconnected = false
    target: unknown = null
    constructor(callback: () => void) {
      this.callback = callback
      observers.push(this)
    }
    observe(target: unknown) {
      this.target = target
    }
    disconnect() {
      this.disconnected = true
    }
    fire() {
      if (!this.disconnected) this.callback()
    }
  }

  const fakeWindow = {
    requestAnimationFrame: (callback: () => void) => {
      const id = nextId++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      frames.delete(id)
    },
    setTimeout: (callback: () => void) => {
      const id = nextId++
      timeouts.set(id, callback)
      return id
    },
    clearTimeout: (id: number) => {
      timeouts.delete(id)
    },
    setInterval: (callback: () => void) => {
      const id = nextId++
      intervals.set(id, callback)
      return id
    },
    clearInterval: (id: number) => {
      intervals.delete(id)
    },
  }

  const els = {
    timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641, ...(options.timeline || {}) },
    rows: { appendChild: (_node: unknown) => {} },
  }
  const state: State = {
    stickToBottom: true,
    lastTimelineScrollTop: 0,
    pendingNewCount: 0,
    rows: [],
    auth: { locked: false },
    ...(options.state || {}),
  }

  const observed: Observed = {
    els,
    state,
    frames,
    timeouts,
    intervals,
    observers,
    runTimeouts: () => {
      const pending = [...timeouts.values()]
      timeouts.clear()
      for (const callback of pending) callback()
    },
    runIntervals: () => {
      for (const callback of [...intervals.values()]) callback()
    },
    flushFrames: () => {
      for (let guard = 0; guard < 10 && frames.size > 0; guard += 1) {
        const pending = [...frames.values()]
        frames.clear()
        for (const callback of pending) callback()
      }
    },
  }

  return { observed, fakeWindow, Observer }
}

function harness(options: {
  resizeObserver: boolean
  booting?: boolean
  timeline?: Partial<Timeline>
  state?: Partial<State>
}): Scroller {
  const { observed, fakeWindow, Observer } = fakes(options)
  const body = [
    constantsSource,
    scrollerSource,
    `booting = ${options.booting === true ? "true" : "false"}`,
    "return { scrollToBottom, stopStickToBottom, stickOnce, scheduleStickToBottom, noteTimelineScroll, watchTimelineGrowth, setBooting: (value) => { booting = value }, isBooting: () => booting }",
  ].join("\n")

  const factory = new Function("els", "state", "window", "ResizeObserver", body) as (
    els: Observed["els"],
    state: State,
    window: object,
    ResizeObserver: unknown,
  ) => ScrollerApi

  const api = factory(observed.els, observed.state, fakeWindow, options.resizeObserver ? Observer : undefined)
  return { ...observed, ...api }
}

function tailHarness(options: { timeline?: Partial<Timeline>; state?: Partial<State> }) {
  const { observed, fakeWindow, Observer } = fakes(options)
  const calls: string[] = []
  const body = [constantsSource, scrollerSource, tailSource, "return { loadTail }"].join("\n")

  const factory = new Function(
    "els",
    "state",
    "window",
    "ResizeObserver",
    "api",
    "numberOf",
    "appendEvents",
    "toast",
    "messageOf",
    "showProblem",
    "clearProblem",
    "cancelEarlier",
    "TAIL",
    body,
  ) as (
    els: Observed["els"],
    state: State,
    window: object,
    ResizeObserver: unknown,
    api: (path: string) => Promise<unknown>,
    numberOf: (value: unknown) => number | null,
    appendEvents: (events: unknown) => void,
    toast: (message: string) => void,
    messageOf: (error: unknown) => string,
    showProblem: (message: string) => void,
    clearProblem: () => void,
    cancelEarlier: () => void,
    TAIL: number,
  ) => { loadTail: (options?: { scroll?: boolean }) => Promise<void> }

  const api = factory(
    observed.els,
    observed.state,
    fakeWindow,
    Observer,
    async () => ({ total: 3, events: [{ id: 1 }] }),
    (value) => (typeof value === "number" ? value : null),
    (events) => {
      calls.push("appendEvents")
      if (Array.isArray(events) && events.length) observed.els.timeline.scrollHeight = 14468
    },
    (message) => calls.push(`toast:${message}`),
    (error) => String(error),
    () => undefined,
    () => undefined,
    () => undefined,
    100,
  )
  return { ...observed, ...api, calls }
}

function appendHarness(options: { timeline?: Partial<Timeline>; state?: Partial<State> }) {
  const { observed, fakeWindow, Observer } = fakes(options)
  const body = [constantsSource, scrollerSource, appendSource, "return { appendEvents, noteTimelineScroll }"].join("\n")

  const factory = new Function(
    "els",
    "state",
    "window",
    "ResizeObserver",
    "document",
    "recordOf",
    "separator",
    "noteCursors",
    "scheduleTaskMeasure",
    "clearPartial",
    body,
  ) as (
    els: Observed["els"],
    state: State,
    window: object,
    ResizeObserver: unknown,
    document: object,
    recordOf: (event: unknown) => unknown,
    separator: (date: string, day: string | null) => unknown,
    noteCursors: (events: unknown[]) => void,
    scheduleTaskMeasure: () => void,
    clearPartial: () => void,
  ) => { appendEvents: (events: unknown[]) => void; noteTimelineScroll: () => void }

  const api = factory(
    observed.els,
    observed.state,
    fakeWindow,
    Observer,
    { createDocumentFragment: () => ({ appendChild: (_node: unknown) => {} }) },
    () => ({ day: null, date: "2026-11-23", el: {} }),
    () => ({}),
    () => {},
    () => {},
    () => {},
  )
  return { ...observed, ...api }
}

function bootHarness(options: { timeline?: Partial<Timeline>; state?: Partial<State> }) {
  const { observed, fakeWindow, Observer } = fakes(options)
  const calls: string[] = []
  const body = [constantsSource, scrollerSource, bootSource, "return { tryLoadAgent }"].join("\n")

  const stubbed = [
    "api",
    "applyAgent",
    "loadTail",
    "refreshJobs",
    "refreshDevMode",
    "refreshProposals",
    "refreshFocus",
    "refreshQuestions",
    "renderDream",
    "updateHead",
    "updateEmpty",
    "scheduleEarlierCheck",
    "syncRunPanel",
    "updateComposer",
    "setConnected",
    "countsRail",
  ]
  const factory = new Function(
    "els",
    "state",
    "window",
    "ResizeObserver",
    ...stubbed,
    body,
  ) as (
    els: Observed["els"],
    state: State,
    window: object,
    ResizeObserver: unknown,
    ...stubs: unknown[]
  ) => { tryLoadAgent: () => Promise<boolean> }

  const stubs = [
    async () => ({}),
    () => calls.push("applyAgent"),
    async () => {
      calls.push("loadTail")
      return true
    },
    async () => calls.push("refreshJobs"),
    async () => calls.push("refreshDevMode"),
    async () => calls.push("refreshProposals"),
    () => calls.push("refreshFocus"),
    () => calls.push("refreshQuestions"),
    () => calls.push("renderDream"),
    () => calls.push("updateHead"),
    () => calls.push("updateEmpty"),
    () => calls.push("scheduleEarlierCheck"),
    () => calls.push("syncRunPanel"),
    () => calls.push("updateComposer"),
    () => calls.push("setConnected"),
    { refreshCounts: () => calls.push("refreshCounts") },
  ]

  const api = factory(observed.els, observed.state, fakeWindow, Observer, ...stubs)
  return { ...observed, ...api, calls }
}

function bootFlowHarness(options: { timeline?: Partial<Timeline>; state?: Partial<State>; attempts: boolean[] }) {
  const { observed, fakeWindow, Observer } = fakes(options)
  const calls: string[] = []
  const attempts = [...options.attempts]
  let bootingProbe: () => boolean = () => true
  const body = [constantsSource, bootConstantsSource, scrollerSource, setBootingSource, bootFnSource, "return { boot, scheduleStickToBottom, isBooting: () => booting }"].join(
    "\n",
  )

  const stubbed = [
    "bind", "mountBootSkeleton", "autosize", "renderFocus", "renderWorkers", "renderProposals", "renderDream", "renderAutonomy",
    "renderAuth", "refreshAuth", "updateHead", "updateEmpty", "scheduleEarlierCheck", "updateComposer", "tryLoadAgent", "toast",
    "showTimelineProblem", "bootPause", "schedulePoll", "revealTimeline", "revealSealBoot", "noteSlowBoot", "beginLoadRecovery",
    "loadSettings", "loadUpdateStatus", "clearTimelineProblem", "refreshInbox", "refreshFocus", "refreshDevMode", "wireAddress", "applyAddress",
  ]
  const factory = new Function("els", "state", "window", "ResizeObserver", ...stubbed, body) as (
    els: Observed["els"],
    state: State,
    window: object,
    ResizeObserver: unknown,
    ...stubs: unknown[]
  ) => { boot: () => Promise<void>; scheduleStickToBottom: () => void; isBooting: () => boolean }

  const stubs = [
    () => calls.push("bind"), () => calls.push("mountBootSkeleton"), () => calls.push("autosize"), () => calls.push("renderFocus"),
    () => calls.push("renderWorkers"), () => calls.push("renderProposals"), () => calls.push("renderDream"), () => calls.push("renderAutonomy"),
    () => calls.push("renderAuth"), async () => calls.push("refreshAuth"), () => calls.push("updateHead"), () => calls.push("updateEmpty"),
    () => calls.push("scheduleEarlierCheck"), () => calls.push("updateComposer"),
    async () => {
      const ok = attempts.length > 0 ? attempts.shift() : true
      calls.push(`tryLoadAgent:${ok ? "ok" : "fail"}:booting=${bootingProbe()}`)
      if (ok) { observed.state.loaded = true; observed.els.timeline.scrollHeight = 9000 }
      return ok
    },
    () => calls.push("toast"), (text: string) => calls.push("showTimelineProblem:" + text), async () => calls.push("bootPause"),
    (ms: number) => calls.push(`schedulePoll:${ms}`), () => calls.push("revealTimeline"), () => calls.push("revealSealBoot"),
    () => calls.push("noteSlowBoot"), () => calls.push("beginLoadRecovery"), async () => calls.push("loadSettings"), () => calls.push("loadUpdateStatus"),
    () => calls.push("clearTimelineProblem"), () => calls.push("refreshInbox"), () => calls.push("refreshFocus"), async () => calls.push("refreshDevMode"),
    () => calls.push("wireAddress"), async () => calls.push("applyAddress"),
  ]

  const api = factory(observed.els, observed.state, fakeWindow, Observer, ...stubs)
  bootingProbe = api.isBooting
  return { ...observed, ...api, calls, attempts }
}

function initialState(): Record<string, unknown> {
  const storeJs = moduleText("store.js")
  const start = storeJs.indexOf("const state = {")
  assert.ok(start >= 0, "store.js must declare the state object")
  const end = storeJs.indexOf("\n}\n", start)
  assert.ok(end > start, "store.js must close the state object")
  return new Function(`${storeJs.slice(start, end + 2)}\nreturn state`)() as Record<string, unknown>
}

test("refresh always jumps to the newest message because scroll restoration is manual", () => {
  const guard = /try \{\s*if \("scrollRestoration" in history\) history\.scrollRestoration = "manual"\s*\} catch \{\}/.exec(appJs)
  assert.ok(guard, 'app.js must set history.scrollRestoration = "manual" behind a feature test inside try/catch')

  const modern: { scrollRestoration?: string } = { scrollRestoration: "auto" }
  new Function("history", guard[0])(modern)
  assert.equal(modern.scrollRestoration, "manual", "modern browsers must turn off scroll restoration")

  const legacy: { scrollRestoration?: string } = {}
  assert.doesNotThrow(() => new Function("history", guard[0])(legacy), "old browsers must not throw")
  assert.equal(legacy.scrollRestoration, undefined, "old browsers must be left alone")
})

test("the timeline write side lives in timeline.js, not app.js", () => {
  const app = moduleText("app.js")
  const timeline = moduleText("timeline.js")
  for (const name of ["separator", "userLine", "paintMessage", "buildRow", "recordOf", "noteCursors", "appendEvents", "prependEvents", "trimTimeline", "revealTimeline"]) {
    assert.equal(app.includes("function " + name + "("), false, name + " still lives in app.js")
    assert.equal(timeline.includes("function " + name + "("), true, name + " is missing from timeline.js")
  }
})

test("the stick flag starts on and only the reader may turn it off", () => {
  const initial = initialState()
  assert.equal(initial.stickToBottom, true, "an untouched timeline follows the newest message")
  assert.equal("nearBottom" in initial, false, "there is only one flag: nearBottom must not come back")
  assert.equal(appJs.includes("nearBottom"), false, "no code may read or write nearBottom anymore")
  assert.equal(appJs.includes("STICK_WINDOW_MS"), false, "the 2s stick window must be gone")
})

test("slow data that lands after 9s still snaps to the bottom because the stick never expires", () => {
  const scroller = harness({ resizeObserver: true })
  scroller.watchTimelineGrowth()
  assert.equal(scroller.observers.length, 1, "a ResizeObserver must watch for layout growth")
  assert.equal(scroller.observers[0].target, scroller.els.rows, "the observer must watch rows, not the timeline")
  assert.equal(scroller.timeouts.size, 0, "no expiry timer may be armed")

  scroller.els.timeline.scrollTop = 0
  assert.equal(
    scroller.els.timeline.scrollHeight,
    scroller.els.timeline.clientHeight,
    "the empty container is already at the bottom",
  )

  scroller.runTimeouts()
  assert.equal(scroller.observers[0].disconnected, false, "no timeout may ever disconnect the observer")
  assert.equal(scroller.state.stickToBottom, true, "waiting for data must not drop the stick")

  scroller.els.timeline.scrollHeight = 14468
  scroller.observers[0].fire()
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 14468, "rows that grow after 9s must still be followed to the bottom")
  assert.equal(scroller.state.stickToBottom, true, "late growth keeps the stick on")
  assert.equal(scroller.observers[0].disconnected, false, "the observer stays alive for the next growth")
})

test("a manual upward swipe drops the stick and later growth must not steal the scrollbar", () => {
  const scroller = harness({ resizeObserver: true, timeline: { scrollHeight: 5000 } })
  scroller.watchTimelineGrowth()
  scroller.scheduleStickToBottom()
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 5000)

  scroller.els.timeline.scrollTop = 4000
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "scrolling up must drop the stick flag")
  assert.equal(scroller.state.lastTimelineScrollTop, 4000, "the last seen position must be recorded")
  assert.equal(scroller.observers[0].disconnected, false, "the observer must stay alive, the flag decides instead")

  scroller.scheduleStickToBottom()
  assert.equal(scroller.frames.size, 0, "a dropped stick must not queue a scroll frame")

  scroller.els.timeline.scrollHeight = 9000
  scroller.observers[0].fire()
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 4000, "a dropped stick must never move the scrollbar again")
  assert.equal(scroller.state.stickToBottom, false)
})

test("scrolling back to the bottom re-arms the stick", () => {
  const scroller = harness({
    resizeObserver: true,
    timeline: { scrollTop: 4000, scrollHeight: 5000, clientHeight: 641 },
    state: { stickToBottom: false, lastTimelineScrollTop: 4000 },
  })
  scroller.watchTimelineGrowth()

  scroller.els.timeline.scrollTop = 4359
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "landing on the last pixel re-arms the stick")

  scroller.els.timeline.scrollHeight = 9000
  scroller.observers[0].fire()
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 9000, "the re-armed stick follows the next growth")
})

test("a single 20px upward scroll stays inside the slack, so the stick survives it", () => {
  const scroller = harness({
    resizeObserver: true,
    timeline: { scrollTop: 8359, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 8359 },
  })

  scroller.els.timeline.scrollTop = 8339
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "a 20px gap is still inside STICK_SLACK_PX")
  assert.equal(scroller.state.lastTimelineScrollTop, 8339, "the new position becomes the next anchor")
})

test("a slow 1px upward creep detaches exactly once the gap opens past the slack", () => {
  const scroller = harness({
    resizeObserver: true,
    timeline: { scrollTop: 8359, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 8359 },
  })
  const timeline = scroller.els.timeline

  for (let step = 0; step < 24; step += 1) {
    timeline.scrollTop -= 1
    scroller.noteTimelineScroll()
  scroller.flushFrames()
  }
  assert.equal(timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop, 24, "twenty-four 1px steps leave a 24px gap")
  assert.equal(scroller.state.stickToBottom, true, "a gap that has not passed STICK_SLACK_PX keeps following")

  timeline.scrollTop -= 1
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop, 25, "one more pixel opens the gap past the slack")
  assert.equal(scroller.state.stickToBottom, false, "a creep past STICK_SLACK_PX detaches the reader")
  assert.equal(scroller.state.lastTimelineScrollTop, 8334, "the new position becomes the next anchor")
})

test("a 75px gap left by four upward swipes is not re-armed by the next zero-delta scroll", () => {
  const scroller = harness({
    resizeObserver: true,
    timeline: { scrollTop: 4959, scrollHeight: 5600, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 4959 },
  })

  for (const step of [5, 10, 20, 40]) {
    scroller.els.timeline.scrollTop -= step
    scroller.noteTimelineScroll()
  scroller.flushFrames()
  }
  const timeline = scroller.els.timeline
  assert.equal(timeline.scrollTop, 4884, "the four swipes add up to 75px")
  assert.equal(timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop, 75, "the gap is 75px")
  assert.equal(scroller.state.stickToBottom, false, "75px of history is not the bottom")

  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "a delta=0 scroll event must not re-arm the stick")
  scroller.flushFrames()
  assert.equal(timeline.scrollTop, 4884, "nothing may drag the reader back to the bottom")
})

test("scrolling down inside history only re-arms the stick on the very last pixel", () => {
  const scroller = harness({
    resizeObserver: true,
    timeline: { scrollTop: 4959, scrollHeight: 5600, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 4959 },
  })

  scroller.els.timeline.scrollTop = 4859
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "100px up leaves the stick off")

  scroller.els.timeline.scrollTop = 4864
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "a 5px downward nudge still leaves a 95px gap")

  scroller.els.timeline.scrollTop = 4954
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "a 5px gap is still larger than RESTICK_GAP_PX")

  scroller.els.timeline.scrollTop = 4959
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "a downward delta landing on gap 0 re-arms the stick")
})

test("re-arming at the bottom clears the pending counter and starts following again", () => {
  const scroller = harness({
    resizeObserver: true,
    timeline: { scrollTop: 3995, scrollHeight: 4641, clientHeight: 641 },
    state: { stickToBottom: false, lastTimelineScrollTop: 3995, pendingNewCount: 3 },
  })

  scroller.els.timeline.scrollTop = 4000
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "gap 0 plus a downward delta re-arms the stick")
  assert.equal(scroller.state.pendingNewCount, 0, "re-arming hands the pending rows over")
  assert.equal(scroller.observers.length, 1, "re-arming re-subscribes to row growth")
  assert.equal(scroller.observers[0].target, scroller.els.rows, "the observer watches the rows container")
})

test("rows that land while the reader is detached only bump the counter, never the scrollbar", () => {
  const scroller = appendHarness({
    timeline: { scrollTop: 4000, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 4000 },
  })
  const timeline = scroller.els.timeline
  const writes: number[] = []
  let stored = timeline.scrollTop
  Object.defineProperty(timeline, "scrollTop", {
    configurable: true,
    get: () => stored,
    set: (value: number) => {
      writes.push(value)
      stored = value
    },
  })

  timeline.scrollTop = 3000
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "scrolling up detaches the reader")
  writes.length = 0

  scroller.appendEvents([{}, {}, {}])
  scroller.appendEvents([{}, {}])
  assert.equal(scroller.state.pendingNewCount, 5, "every new row stacks up in the counter")
  assert.deepEqual(writes, [], "appending must never write scrollTop for a detached reader")
  assert.equal(timeline.scrollTop, 3000, "the reader keeps the position they scrolled to")
  assert.equal(scroller.frames.size, 0, "a detached reader must not queue a stick frame")

  scroller.flushFrames()
  scroller.runIntervals()
  assert.deepEqual(writes, [], "no frame or poll may move a detached reader")
  assert.equal(timeline.scrollTop, 3000)
})

test("loadTail only pins while the stick is on, so a reader up the log is never dragged down", async () => {
  const stuck = tailHarness({
    timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 0 },
  })
  await stuck.loadTail()
  assert.deepEqual(stuck.calls, ["appendEvents"], "loadTail must render the tail before pinning")
  assert.equal(stuck.els.timeline.scrollTop, 14468, "a stuck reader still lands on the newest row")
  assert.equal(stuck.state.lastTimelineScrollTop, 14468, "the pin must record the new position")

  const free = tailHarness({
    timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641 },
    state: { stickToBottom: false, lastTimelineScrollTop: 0 },
  })
  await free.loadTail()
  assert.deepEqual(free.calls, ["appendEvents"], "the tail is still rendered for a detached reader")
  assert.equal(free.els.timeline.scrollTop, 0, "loadTail must never move a reader who scrolled up")
  assert.equal(free.state.lastTimelineScrollTop, 0, "a skipped pin must not rewrite the scroll anchor")
})

test("a slow boot must not resurrect the stick after the reader scrolled up", async () => {
  for (const stickToBottom of [true, false]) {
    const boot = bootHarness({
      timeline: { scrollTop: 4000, scrollHeight: 9000, clientHeight: 641 },
      state: { stickToBottom, lastTimelineScrollTop: 4000, eventCount: 5 },
    })
    assert.equal(await boot.tryLoadAgent(), true, "the boot load must report success")
    assert.ok(boot.calls.includes("loadTail"), "the boot must render the tail")
    assert.equal(boot.state.stickToBottom, stickToBottom, "boot must leave the reader's intent alone")

    boot.flushFrames()
    const expected = stickToBottom ? 9000 : 4000
    assert.equal(boot.els.timeline.scrollTop, expected, `boot must only pin when the stick is on (stick=${stickToBottom})`)
  }
})

test("without ResizeObserver the fallback poll runs until the reader scrolls up, then re-arms at the bottom", () => {
  const scroller = harness({ resizeObserver: false, timeline: { scrollHeight: 5000, clientHeight: 641 } })
  scroller.watchTimelineGrowth()
  assert.equal(scroller.observers.length, 0, "no ResizeObserver may be constructed when it is missing")
  assert.equal(scroller.intervals.size, 1, "the fallback must poll")
  assert.equal(scroller.timeouts.size, 0, "the fallback must not be killed by a timeout")

  scroller.els.timeline.scrollHeight = 5610
  scroller.runIntervals()
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 5610, "the fallback poll must pin the timeline to the bottom")
  assert.equal(scroller.intervals.size, 1, "the fallback keeps polling after growth")

  scroller.els.timeline.scrollTop = 4000
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false)
  assert.equal(scroller.intervals.size, 0, "scrolling up must stop the fallback poll")

  scroller.els.timeline.scrollTop = 4969
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "returning to the bottom must re-arm the flag")
  assert.equal(scroller.intervals.size, 1, "returning to the bottom must restart the fallback poll")
})

test("the first screen pins the timeline once, after the tail has landed", () => {
  const tailAt = bootSource.indexOf("await loadTail({ scroll: false })")
  assert.ok(tailAt >= 0, "boot fetches the tail before it pins")

  const pins = [...bootSource.matchAll(/scrollToBottom\(/g)]
  assert.equal(pins.length, 1, "boot must pin the timeline exactly once")
  const pin = pins[0].index ?? -1
  assert.ok(pin > tailAt, "the only pin must sit after the tail load, never inside it")
  assert.equal(/await loadTail\(\)/.test(bootSource), false, "boot must not let loadTail pin on its own")
  assert.equal(/await refreshJobs\(\)/.test(bootSource), false, "the job cards must not be awaited after the pin")
  assert.ok(bootSource.indexOf("state.loaded = true") > tailAt, "the panel counts as loaded only after the tail lands")
})

test("loadTail can be asked to skip its own pin so the first screen only pins once", async () => {
  const callsIn = (source: string): string[] =>
    [...source.matchAll(/(?<!function )\bloadTail\(([^)]*)\)/g)].map((match) => match[1].trim())
  assert.deepEqual(callsIn(appJs), ["{ scroll: false }"], "only the boot may call loadTail, and it must disable the inner pin")
  assert.deepEqual(callsIn(moduleText("app.js")), ["{ scroll: false }"], "the only caller in app.js is the boot, and it must disable the inner pin")
  assert.deepEqual(callsIn(moduleText("boot-skeleton.js")), [], "recovery retries go through the load state machine, not a second tail reader")

  const off = tailHarness({ timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641 } })
  await off.loadTail({ scroll: false })
  assert.deepEqual(off.calls, ["appendEvents"], "the tail must still be rendered")
  assert.equal(off.els.timeline.scrollTop, 0, "scroll:false must leave the scrollbar for the caller")
  assert.equal(off.state.lastTimelineScrollTop, 0, "skipping the pin must not record a new position")

  const on = tailHarness({ timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641 } })
  await on.loadTail()
  assert.equal(on.els.timeline.scrollTop, 14468, "the default must keep pinning for every other flow")
  assert.equal(on.state.lastTimelineScrollTop, 14468, "the default pin must record the new position")
})

test("no stick frame may be queued while the first screen is still booting", () => {
  const guard = /function scheduleStickToBottom\(\) \{\s*if \(booting \|\| !state\.stickToBottom \|\| stickFrame\) return/.exec(appJs)
  assert.ok(guard, "scheduleStickToBottom must bail out before queueing a frame while boot is running")

  const scroller = harness({ resizeObserver: true, booting: true, timeline: { scrollHeight: 14468 } })
  assert.equal(scroller.isBooting(), true, "the guard starts on so the empty first paint cannot pin")
  scroller.els.timeline.scrollTop = 0
  scroller.scheduleStickToBottom()
  assert.equal(scroller.frames.size, 0, "appendEvents must not be able to queue a stale pin during boot")
  assert.equal(scroller.els.timeline.scrollTop, 0, "the timeline must stay put before the data lands")

  scroller.setBooting(false)
  scroller.scheduleStickToBottom()
  assert.equal(scroller.frames.size, 1, "after boot the same call must queue a frame again")
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 14468, "late growth after boot still follows the newest message")
})

test("boot clears the guard after the retry loop and only re-pins when the stick is on", async () => {
  for (const stickToBottom of [true, false]) {
    const boot = bootFlowHarness({
      timeline: { scrollTop: 4000, scrollHeight: 9000, clientHeight: 641 },
      state: { stickToBottom, lastTimelineScrollTop: 4000 },
      attempts: [true],
    })
    await boot.boot()
    assert.equal(boot.isBooting(), false, "a finished boot must release the guard")
    assert.ok(boot.calls.includes("schedulePoll:2500"), "the idle poll must start only after the guard is released")
    assert.equal(boot.calls.filter((call) => call === "tryLoadAgent:ok:booting=true").length, 1, "the guard is on while boot loads")
    assert.equal(
      boot.els.timeline.scrollTop,
      stickToBottom ? 9000 : 4000,
      `boot must re-pin only when the stick is on (stick=${stickToBottom})`,
    )

    boot.els.timeline.scrollHeight = 9440
    boot.scheduleStickToBottom()
    assert.equal(boot.frames.size, stickToBottom ? 1 : 0, "after boot the guard must never block the normal stick path")
  }
})

test("boot keeps the guard on across a failed attempt and the tryLoadAgent pin ignores it", async () => {
  const retried = bootFlowHarness({
    timeline: { scrollTop: 4000, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 4000 },
    attempts: [false, true],
  })
  await retried.boot()
  assert.deepEqual(
    retried.calls.filter((call) => call.startsWith("tryLoadAgent:")),
    ["tryLoadAgent:fail:booting=true", "tryLoadAgent:ok:booting=true"],
    "a failed attempt must not release the guard before the retry runs",
  )
  assert.equal(retried.isBooting(), false, "the guard must be released once the retry loop ends")
  assert.equal(retried.els.timeline.scrollTop, 9000, "the first screen still lands on the bottom after a retry")
  assert.equal(retried.calls.filter((call) => call === "toast").length, 0, "the retry state stays on one channel")
  assert.ok(retried.calls.includes("bootPause"), "a failed attempt waits for the recovery timer or retry")

  assert.equal(bootSource.includes("booting"), false, "the one first-screen pin must not consult the boot guard")
  const pins = [...bootSource.matchAll(/scrollToBottom\(/g)]
  assert.equal(pins.length, 1, "tryLoadAgent still pins exactly once")
  assert.ok(
    bootSource.indexOf("scheduleStickToBottom()") > bootSource.indexOf("scrollToBottom("),
    "the scheduled pin must stay after the direct first-screen pin",
  )

  const boot = bootHarness({
    timeline: { scrollTop: 0, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true, lastTimelineScrollTop: 0, eventCount: 5 },
  })
  assert.equal(await boot.tryLoadAgent(), true)
  assert.equal(boot.els.timeline.scrollTop, 9000, "the first-screen pin must work while the guard is still on")
})

test("boot starts the recovery state and never paints its own retry line", async () => {
  const empty = bootFlowHarness({ state: { eventCount: 0 }, attempts: [false, true] })
  await empty.boot()
  assert.ok(empty.calls.includes("beginLoadRecovery"), "the state machine begins loading before the first attempt")
  assert.equal(empty.calls.some((call) => call.startsWith("showTimelineProblem:")), false, "boot does not paint a raw retry line into the timeline")
  assert.ok(empty.calls.includes("clearTimelineProblem"), "a boot that lands without a tail read still clears the recovery state")
  const tailed = bootFlowHarness({ state: { eventCount: 5 }, attempts: [false, true] })
  await tailed.boot()
  assert.equal(tailed.calls.includes("clearTimelineProblem"), false, "when the tail read owns the clear, boot must not clear a tail failure standing there")
})
