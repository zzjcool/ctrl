import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

function constantOf(name: string): string {
  const found = new RegExp(`const ${name} = [^\\n]+`).exec(appJs)
  assert.ok(found, `app.js is missing the ${name} constant`)
  return found[0]
}

function blockOf(selector: string): string {
  const pattern = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`)
  const found = pattern.exec(styles)
  assert.ok(found, `styles.css is missing the ${selector} rule`)
  return String(found[1]).replace(/\s+/g, " ").trim()
}

function pxOf(block: string, property: string): number | undefined {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(block)
  const px = match?.[1] === undefined ? null : /(-?\d+(?:\.\d+)?)px/.exec(match[1])
  return px?.[1] === undefined ? undefined : Number(px[1])
}

function paddingBottomOf(block: string): number {
  const longhand = pxOf(block, "padding-bottom")
  if (longhand !== undefined) return longhand
  const shorthand = /(?:^|;)\s*padding\s*:\s*([^;]+)/.exec(block)
  assert.ok(shorthand?.[1] !== undefined, `rule has no padding: ${block}`)
  const parts = String(shorthand[1])
    .trim()
    .split(/\s+/)
    .map((part) => {
      const px = /(-?\d+(?:\.\d+)?)px/.exec(part)
      return px?.[1] === undefined ? 0 : Number(px[1])
    })
  assert.ok(parts.length > 0, `padding shorthand is empty: ${shorthand[1]}`)
  if (parts.length === 1) return parts[0]
  if (parts.length === 2) return parts[0]
  return parts[2]
}

function pillHeightFrom(block: string): number {
  const padding = /(?:^|;)\s*padding\s*:\s*([^;]+)/.exec(block)?.[1] ?? ""
  const numbers = [...padding.matchAll(/(\d+(?:\.\d+)?)px/g)].map((entry) => Number(entry[1]))
  const vertical = numbers.length >= 2 ? numbers[0] * 2 : (numbers[0] ?? 0) * 2
  const fontSize = pxOf(block, "font-size") ?? 12
  const lineHeight = pxOf(block, "line-height")
  const ratio = Number(/(?:^|;)\s*line-height\s*:\s*([\d.]+)(?:\s*;|\s*$)/.exec(block)?.[1] ?? 1.4)
  const lineBox = lineHeight ?? ratio * fontSize
  const border = pxOf(block, "border") ?? 0
  return Math.ceil(vertical + lineBox + border * 2)
}

const constantsSource = ["RESTICK_GAP_PX", "STICK_POLL_MS", "STICK_UP_PX"].map(constantOf).join("\n")
const scrollerSource = sliceFrom("let stickObserver", "function updateLoadEarlier")
const appendSource = sliceFrom("function appendEvents", "function prependEvents")
const headSource = sliceFrom("function updateHead", "function updateEmpty")

type Timeline = { scrollTop: number; scrollHeight: number; clientHeight: number }

type Row = { day: string | null; date: string; el: object }

type State = {
  stickToBottom: boolean
  lastTimelineScrollTop: number
  pendingNewCount: number
  jumpPillFrame: number
  jobCards: unknown[]
  rows: Row[]
  pendingEl: object | null
  eventCount: number
  loaded: boolean
}

type TextNode = { textContent: string }

type Pill = { hidden: boolean; readonly textContent: string }

type TimelineEls = {
  timeline: Timeline
  rows: { appendChild: (node: unknown) => void }
  jumpPill: Pill
  jumpPillCount: TextNode
}

type HeadEls = {
  name: TextNode
  events: TextNode
  workers: TextNode & { title: string }
  last: TextNode & { title: string }
  resume: { hidden: boolean; title: string }
  devModeToggle: { className: string; title: string }
  devModeValue: TextNode
  proposalBlock: { hidden: boolean }
  memoryItem: { hidden: boolean }
  memoryValue: TextNode
  memoryBtnCount: TextNode
  memoryBtn: { title: string }
  windowItem: { hidden: boolean; title: string }
  windowValue: TextNode
  selfEditItem: { hidden: boolean; title: string }
  selfEditValue: TextNode
  proposalsItem: { hidden: boolean; title: string }
  proposalsValue: TextNode
}

type HeadState = {
  name: string
  eventCount: number
  lastActivity: string
  workerCount: number
  resumePoint: unknown
  memoryCount: number | null
  windowChars: number | null
  windowStart: number | null
  selfEdit: unknown
  proposalOpen: number | null
  workersMax: number | null
  devMode: boolean
  loaded: boolean
}

function timelineHarness(options: { timeline?: Partial<Timeline>; state?: Partial<State> } = {}) {
  const count: TextNode = { textContent: "" }
  const label: TextNode = { textContent: "回到最新 ↓" }
  const pill: Pill = {
    hidden: true,
    get textContent() {
      return `${count.textContent}${label.textContent}`
    },
  }
  const size = {
    scrollTop: options.timeline?.scrollTop ?? 0,
    scrollHeight: options.timeline?.scrollHeight ?? 9000,
    clientHeight: options.timeline?.clientHeight ?? 641,
  }
  const reads = { scrollTop: 0, clientHeight: 0 }
  const timeline: Timeline = {
    get scrollTop() {
      reads.scrollTop += 1
      return size.scrollTop
    },
    set scrollTop(value: number) {
      size.scrollTop = value
    },
    get scrollHeight() {
      return size.scrollHeight
    },
    set scrollHeight(value: number) {
      size.scrollHeight = value
    },
    get clientHeight() {
      reads.clientHeight += 1
      return size.clientHeight
    },
    set clientHeight(value: number) {
      size.clientHeight = value
    },
  }
  const els: TimelineEls = {
    timeline,
    rows: { appendChild: (_node: unknown) => {} },
    jumpPill: pill,
    jumpPillCount: count,
  }
  const state: State = {
    stickToBottom: true,
    lastTimelineScrollTop: 0,
    pendingNewCount: 0,
    jumpPillFrame: 0,
    jobCards: [],
    rows: [],
    pendingEl: null,
    eventCount: 0,
    loaded: true,
    ...(options.state || {}),
  }

  const frames = new Map<number, () => void>()
  let nextId = 1
  const windowListeners = new Map<string, Array<() => void>>()
  const visualListeners = new Map<string, Array<() => void>>()

  function listen(into: Map<string, Array<() => void>>, type: string, listener: () => void) {
    const bucket = into.get(type) ?? []
    bucket.push(listener)
    into.set(type, bucket)
  }

  function fire(into: Map<string, Array<() => void>>, type: string) {
    for (const listener of into.get(type) ?? []) listener()
  }

  function flush() {
    const pending = [...frames.values()]
    frames.clear()
    for (const callback of pending) callback()
  }

  const measure = { calls: 0 }

  const fakeWindow = {
    requestAnimationFrame: (callback: () => void) => {
      const id = nextId++
      frames.set(id, callback)
      return id
    },
    addEventListener: (type: string, listener: () => void) => listen(windowListeners, type, listener),
    removeEventListener: () => {},
    visualViewport: {
      addEventListener: (type: string, listener: () => void) => listen(visualListeners, type, listener),
    } as { addEventListener: (type: string, listener: () => void) => void } | undefined,
    cancelAnimationFrame: (id: number) => {
      frames.delete(id)
    },
    setInterval: () => {
      nextId += 1
      return nextId
    },
    clearInterval: () => {},
    setTimeout: () => {
      nextId += 1
      return nextId
    },
    clearTimeout: () => {},
  }

  class Observer {
    observe() {}
    disconnect() {}
  }

  const fakeDocument = { createDocumentFragment: () => ({ appendChild: (_node: unknown) => {} }) }

  type Api = {
    appendEvents: (events: unknown[]) => void
    updateJumpPill: () => void
    noteTimelineScroll: () => void
    stopStickToBottom: () => void
    scrollToBottom: () => void
    jumpToLatest: () => void
    scheduleStickToBottom: () => void
    watchTimelineGrowth: () => void
    pastFirstScreen: (scrollTop: number, clientHeight: number) => boolean
    scrolledPastFirstScreen: () => boolean
    scheduleJumpPill: () => void
    onViewportResize: () => void
    watchViewportSize: () => void
  }

  const body = [
    constantsSource,
    scrollerSource,
    appendSource,
    "return { appendEvents, updateJumpPill, noteTimelineScroll, stopStickToBottom, scrollToBottom, jumpToLatest, scheduleStickToBottom, watchTimelineGrowth, pastFirstScreen, scrolledPastFirstScreen, scheduleJumpPill, onViewportResize, watchViewportSize }",
  ].join("\n")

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
    body,
  ) as (
    els: TimelineEls,
    state: State,
    window: object,
    ResizeObserver: unknown,
    document: object,
    recordOf: (event: unknown) => unknown,
    separator: (date: string, day: string | null) => unknown,
    noteCursors: (events: unknown[]) => void,
    scheduleTaskMeasure: () => void,
  ) => Api

  const api = factory(
    els,
    state,
    fakeWindow,
    Observer,
    fakeDocument,
    () => ({ day: "2026-11-21", date: "2026-11-21", el: {} }),
    () => ({}),
    () => {},
    () => {
      measure.calls += 1
    },
  )

  return {
    els,
    state,
    pill,
    count,
    frames,
    flush,
    reads,
    measure,
    window: fakeWindow,
    windowListeners,
    visualListeners,
    fireWindow: (type: string) => fire(windowListeners, type),
    fireVisual: (type: string) => fire(visualListeners, type),
    api,
  }
}

function headHarness() {
  const els: HeadEls = {
    name: { textContent: "" },
    events: { textContent: "" },
    workers: { textContent: "", title: "" },
    last: { textContent: "", title: "" },
    resume: { hidden: true, title: "" },
    devModeToggle: { className: "status-item status-switch", title: "" },
    devModeValue: { textContent: "" },
    proposalBlock: { hidden: true },
    memoryItem: { hidden: true },
    memoryValue: { textContent: "" },
    memoryBtnCount: { textContent: "" },
    memoryBtn: { title: "" },
    windowItem: { hidden: true, title: "" },
    windowValue: { textContent: "" },
    selfEditItem: { hidden: true, title: "" },
    selfEditValue: { textContent: "" },
    proposalsItem: { hidden: true, title: "" },
    proposalsValue: { textContent: "" },
  }
  const state: HeadState = {
    name: "",
    eventCount: 42,
    lastActivity: "",
    workerCount: 0,
    resumePoint: null,
    memoryCount: null,
    windowChars: null,
    windowStart: null,
    selfEdit: null,
    proposalOpen: null,
    workersMax: null,
    devMode: true,
    loaded: false,
  }
  const fakeDocument = { title: "" }

  const factory = new Function(
    "els",
    "state",
    "document",
    "resumeKind",
    "timeAgo",
    "absoluteTime",
    `${headSource}\nreturn updateHead`,
  ) as (
    els: HeadEls,
    state: HeadState,
    document: { title: string },
    resumeKind: () => string,
    timeAgo: (when: string) => string,
    absoluteTime: (when: string) => string,
  ) => () => void

  const updateHead = factory(els, state, fakeDocument, () => "", (when) => when, (when) => when)
  return { els, state, updateHead }
}

test("the jump pill ships hidden and stays hidden while the timeline is stuck to the bottom", () => {
  const anchor = html.indexOf('id="jump-pill"')
  assert.ok(anchor > 0, "index.html must contain the jump pill")
  const open = html.lastIndexOf("<button", anchor)
  const close = html.indexOf("</button>", anchor)
  assert.ok(open >= 0 && close > open, "the jump pill must be a button")
  const markup = html.slice(open, close)
  assert.match(markup, /type="button"/)
  assert.match(markup, /hidden/)
  assert.match(markup, /aria-live="polite"/)
  assert.match(markup, /回到最新 ↓/)

  const harness = timelineHarness()
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "a fresh page must not show the pill")

  harness.api.appendEvents([{}, {}])
  assert.equal(harness.pill.hidden, true, "appending while stuck to the bottom must not reveal the pill")
  assert.equal(harness.state.pendingNewCount, 0, "following the newest row leaves nothing pending")
  assert.equal(harness.pill.textContent, "回到最新 ↓")
})

test("a manual upward swipe reveals the pill with no count yet", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 4000 }, state: { lastTimelineScrollTop: 5000 } })
  harness.api.noteTimelineScroll()
  assert.equal(harness.state.stickToBottom, false)
  assert.equal(harness.pill.hidden, false, "reading history must surface the jump pill")
  assert.equal(harness.pill.textContent, "回到最新 ↓")
})

test("new rows that land while reading history stack up in the pill", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 4000 }, state: { lastTimelineScrollTop: 5000 } })
  harness.api.noteTimelineScroll()
  harness.api.appendEvents([{}, {}, {}])
  assert.equal(harness.state.pendingNewCount, 3)
  assert.equal(harness.pill.textContent, "3 条新消息 · 回到最新 ↓")

  harness.api.appendEvents([{}, {}])
  assert.equal(harness.state.pendingNewCount, 5)
  assert.equal(harness.pill.textContent, "5 条新消息 · 回到最新 ↓")

  harness.api.appendEvents([])
  assert.equal(harness.state.pendingNewCount, 5, "an empty poll must not bump the counter")
})

test("jumping to the latest message clears the counter and hides the pill", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 4000 }, state: { lastTimelineScrollTop: 5000 } })
  harness.api.noteTimelineScroll()
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.pill.hidden, false)

  harness.api.jumpToLatest()
  assert.equal(harness.state.stickToBottom, true)
  assert.equal(harness.state.pendingNewCount, 0)
  assert.equal(harness.pill.hidden, true)
  assert.equal(harness.els.timeline.scrollTop, 9000, "the jump must land on the newest row")
})

test("scrolling back to the bottom by hand clears the pill without a jump", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 4000 }, state: { lastTimelineScrollTop: 4000 } })
  harness.api.stopStickToBottom()
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.pill.textContent, "2 条新消息 · 回到最新 ↓")

  harness.els.timeline.scrollTop = 8400
  harness.api.noteTimelineScroll()
  assert.equal(harness.state.stickToBottom, true)
  assert.equal(harness.state.pendingNewCount, 0)
  assert.equal(harness.pill.hidden, true)
})

test("a slight scroll that breaks the stick does not surface the pill", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 40 }, state: { lastTimelineScrollTop: 100 } })
  harness.api.noteTimelineScroll()
  assert.equal(harness.state.stickToBottom, false, "the swipe still breaks the stick")
  assert.equal(harness.pill.hidden, true, "40px into a 641px viewport is nowhere near the first screen")
  assert.equal(harness.pill.textContent, "回到最新 ↓", "a hidden pill must not print a count")
})

test("the pill waits until the first screen has been scrolled away", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 700 }, state: { lastTimelineScrollTop: 800 } })
  harness.api.noteTimelineScroll()
  assert.equal(harness.state.stickToBottom, false)
  assert.equal(harness.pill.hidden, false, "one full screen of history is enough to offer the jump")
  assert.equal(harness.pill.textContent, "回到最新 ↓")
})

test("the first-screen threshold is exclusive: the pill needs one pixel past the viewport", () => {
  const atScreen = timelineHarness({ timeline: { scrollTop: 641 }, state: { lastTimelineScrollTop: 700 } })
  atScreen.api.noteTimelineScroll()
  assert.equal(
    atScreen.pill.hidden,
    true,
    "scrollTop === clientHeight still fills the viewport with the first screen, so the pill stays down",
  )

  const pastScreen = timelineHarness({ timeline: { scrollTop: 642 }, state: { lastTimelineScrollTop: 700 } })
  pastScreen.api.noteTimelineScroll()
  assert.equal(pastScreen.state.stickToBottom, false, "scrolling up still breaks the stick one pixel past the screen")
  assert.equal(pastScreen.pill.hidden, false, "scrollTop === clientHeight + 1 clears the first screen exactly")
})

test("the first-screen predicate is a pure strict-greater comparison", () => {
  const { api } = timelineHarness()
  assert.equal(api.pastFirstScreen(0, 641), false, "a view at the very top is inside the first screen")
  assert.equal(api.pastFirstScreen(641, 641), false, "one full viewport of scroll is still not past the first screen")
  assert.equal(api.pastFirstScreen(642, 641), true, "one pixel beyond the viewport is past the first screen")
  assert.equal(api.pastFirstScreen(5000, 0), false, "a collapsed panel has no first screen to leave behind")
  assert.equal(api.pastFirstScreen(0, 0), false, "a zero-height viewport must not throw or claim progress")
})

test("the pill vanishes on the same scroll event that returns to the very top", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 1200 }, state: { lastTimelineScrollTop: 1200 } })
  harness.api.stopStickToBottom()
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.pill.hidden, false, "well past the first screen the pill is up")
  assert.equal(harness.pill.textContent, "2 条新消息 · 回到最新 ↓")

  harness.els.timeline.scrollTop = 0
  harness.api.noteTimelineScroll()
  assert.equal(harness.state.stickToBottom, false, "the top of a long log is nowhere near the bottom")
  assert.equal(
    harness.pill.hidden,
    true,
    "scrollTop 0 must hide the pill inside the scroll handler, with no trailing frame or delay",
  )
})

test("the pill leaves the screen again when the view climbs back above the first screen", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 2000 }, state: { lastTimelineScrollTop: 2000 } })
  harness.api.stopStickToBottom()
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.pill.hidden, false, "2000px into a 641px viewport must show the pill")

  for (let top = 1998; top >= 640; top -= 2) {
    harness.els.timeline.scrollTop = top
    harness.api.noteTimelineScroll()
  }
  assert.equal(harness.els.timeline.scrollTop, 640)
  assert.equal(
    harness.state.stickToBottom,
    false,
    "a creep of upward drift only ever detaches, and a 3700px gap is nowhere near RESTICK_GAP_PX",
  )
  assert.equal(
    harness.pill.hidden,
    true,
    "the pill stayed stuck on screen after the view climbed back above the first screen",
  )

  harness.els.timeline.scrollTop = 500
  harness.api.noteTimelineScroll()
  assert.equal(harness.pill.hidden, true, "walking back to 500px must keep the pill off screen")
})

test("rows that land below the threshold are counted, then handed over once the first screen goes by", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 300 }, state: { lastTimelineScrollTop: 300 } })
  harness.api.stopStickToBottom()
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "300px of a 641px viewport is still the first screen")

  harness.api.appendEvents([{}, {}, {}])
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.state.pendingNewCount, 5, "the counter keeps growing while the pill is hidden")
  assert.equal(harness.pill.hidden, true)

  harness.els.timeline.scrollTop = 700
  harness.api.noteTimelineScroll()
  assert.equal(harness.pill.hidden, false, "crossing the first screen surfaces the pill")
  assert.equal(harness.pill.textContent, "5 条新消息 · 回到最新 ↓", "the pill must inherit the rows counted while hidden")
})

test("a timeline shorter than the viewport never offers the jump", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641 },
    state: { stickToBottom: false },
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "with nothing to scroll past, scrollTop can never reach clientHeight")

  harness.api.appendEvents([{}, {}])
  assert.equal(harness.state.pendingNewCount, 2)
  assert.equal(harness.pill.hidden, true, "a short log has no first screen to leave behind")
})

test("a viewport that measures zero, or a missing scroller, keeps the pill hidden", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 5000, clientHeight: 0 }, state: { stickToBottom: false } })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "clientHeight 0 means no screen has gone by")

  const els = harness.els as { timeline?: Timeline }
  els.timeline = { scrollTop: 5000, scrollHeight: 9000, clientHeight: 641 }
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "a real viewport at 5000px must still show the pill")

  els.timeline = undefined
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "a missing scroller hides the pill instead of throwing")
})

test("jumping to the latest hides the pill even just past the first screen", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 700 },
    state: { stickToBottom: false, pendingNewCount: 4 },
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false)

  harness.api.jumpToLatest()
  assert.equal(harness.state.stickToBottom, true)
  assert.equal(harness.state.pendingNewCount, 0)
  assert.equal(harness.pill.hidden, true)
  assert.equal(harness.els.timeline.scrollTop, 9000)
})

test("a taller viewport hides the pill without a single scroll event", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 700, clientHeight: 620 },
    state: { stickToBottom: false, lastTimelineScrollTop: 700 },
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "700px past a 620px viewport offers the jump")
  const readsAtShow = harness.reads.scrollTop

  harness.els.timeline.clientHeight = 900
  harness.api.onViewportResize()
  harness.flush()

  assert.equal(harness.els.timeline.clientHeight, 900)
  assert.equal(harness.pill.hidden, true, "the keyboard going away left a stale pill on a 900px viewport")
  assert.equal(harness.reads.scrollTop, readsAtShow + 1, "only the pill predicate read scrollTop, so no scroll handler ran")
  assert.equal(harness.state.lastTimelineScrollTop, 700, "noteTimelineScroll would have rewritten the scroll anchor")
  assert.equal(harness.windowListeners.has("scroll"), false, "the fix must not need a scroll event to land")
})

test("a shorter viewport reveals the pill without waiting for a scroll", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 700, clientHeight: 900 },
    state: { stickToBottom: false, lastTimelineScrollTop: 700 },
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "700px inside a 900px viewport is still the first screen")
  const readsAtHide = harness.reads.scrollTop

  harness.els.timeline.clientHeight = 620
  harness.api.onViewportResize()
  harness.flush()

  assert.equal(harness.pill.hidden, false, "a 620px viewport leaves 700px of history above, so the pill must come up")
  assert.equal(harness.reads.scrollTop, readsAtHide + 1, "the flip came from the size change alone")
  assert.equal(harness.state.lastTimelineScrollTop, 700, "no scroll handler touched the anchor")
})

test("a burst of viewport events in one frame re-evaluates the pill exactly once", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 700, clientHeight: 620 },
    state: { stickToBottom: false, lastTimelineScrollTop: 700 },
  })
  const readsBefore = harness.reads.scrollTop

  for (let index = 0; index < 5; index += 1) harness.api.onViewportResize()
  assert.equal(harness.frames.size, 1, "five resize events in one frame must share a single animation frame")
  assert.equal(harness.reads.scrollTop, readsBefore, "nothing is measured until the frame runs")

  harness.flush()
  assert.equal(harness.reads.scrollTop, readsBefore + 1, "five events, one updateJumpPill")
  assert.equal(harness.frames.size, 0)
  assert.equal(harness.pill.hidden, false)

  harness.els.timeline.clientHeight = 900
  harness.api.watchViewportSize()
  for (let index = 0; index < 3; index += 1) harness.fireVisual("resize")
  for (let index = 0; index < 3; index += 1) harness.fireWindow("orientationchange")
  assert.equal(harness.frames.size, 1, "keyboard and rotation events still collapse into one frame")
  harness.flush()
  assert.equal(harness.reads.scrollTop, readsBefore + 2, "one re-evaluation for the whole burst")
  assert.equal(harness.pill.hidden, true, "the taller viewport hides the pill after the burst")
})

test("a browser without visualViewport is wired up without throwing", () => {
  const harness = timelineHarness()
  harness.window.visualViewport = undefined
  assert.doesNotThrow(() => harness.api.watchViewportSize(), "a missing visualViewport must be skipped silently")
  assert.deepEqual([...harness.windowListeners.keys()], ["orientationchange"], "rotation is watched without visualViewport")
  assert.equal(harness.visualListeners.size, 0, "no visualViewport listener can exist when there is no visualViewport")
  assert.doesNotThrow(() => harness.fireWindow("resize"), "a resize with nothing registered must not throw")

  const full = timelineHarness()
  assert.doesNotThrow(() => full.api.watchViewportSize())
  assert.deepEqual([...full.windowListeners.keys()], ["orientationchange"])
  assert.deepEqual([...full.visualListeners.keys()], ["resize"], "a real visualViewport must be watched")
})

test("a window resize still measures job cards while it re-checks the pill", () => {
  const harness = timelineHarness({ state: { jobCards: [{}] } })
  harness.api.onViewportResize()
  assert.equal(harness.measure.calls, 1, "resize must keep measuring job cards")
  assert.equal(harness.frames.size, 1, "and still schedule exactly one pill re-check")

  const bare = timelineHarness()
  bare.api.onViewportResize()
  assert.equal(bare.measure.calls, 0, "an empty card list has nothing to measure")
  assert.equal(bare.frames.size, 1)
})

test("the status bar shows — until the agent snapshot lands, and a real zero still reads 0", () => {
  const initial = /id="status-events"[^>]*>([^<]*)</.exec(html)
  assert.ok(initial, "index.html must keep the #status-events element")
  assert.equal(initial[1], "—", "the first paint must not claim 0 events")

  const head = headHarness()
  head.state.eventCount = 42
  head.updateHead()
  assert.equal(head.els.events.textContent, "—", "an unloaded snapshot must not print a number")

  head.state.loaded = true
  head.updateHead()
  assert.equal(head.els.events.textContent, "42")

  head.state.eventCount = 0
  head.updateHead()
  assert.equal(head.els.events.textContent, "0", "a real empty log must still read 0")
})

test("the newest content can be scrolled clear of the jump pill instead of under it", () => {
  const rowsPadding = paddingBottomOf(blockOf(".rows"))
  const timelinePadding = paddingBottomOf(blockOf(".timeline"))
  const pill = blockOf(".jump-pill")
  const dock = blockOf(".jump-dock")
  const bound = (pxOf(dock, "bottom") ?? 0) + pillHeightFrom(pill)

  assert.equal(
    timelinePadding,
    0,
    `.timeline keeps ${timelinePadding}px of bottom padding, which lifts the sticky dock by that much and squeezes the pill into the text`,
  )
  assert.ok(
    rowsPadding >= bound,
    `the scroller reserves ${rowsPadding}px below the rows but the pill needs ${bound}px: content would still land behind it`,
  )
  assert.ok(rowsPadding >= 56, `the reserved band shrank to ${rowsPadding}px, below the 56px the pill needs on a phone`)
  assert.ok(
    rowsPadding - bound <= 24,
    `the reserved band grew to ${rowsPadding}px against a ${bound}px pill, adding dead space above the composer`,
  )
})

test("the jump dock stays a non-interactive sticky anchor while the pill stays clickable", () => {
  const dock = blockOf(".jump-dock")
  assert.match(dock, /position:\s*sticky/, `the dock must stay sticky, got: ${dock}`)
  assert.match(dock, /pointer-events:\s*none/, `the zero-height dock must not eat clicks, got: ${dock}`)
  assert.match(blockOf(".jump-pill"), /pointer-events:\s*auto/, "the pill must opt back into clicks")
})
