import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { appSources, moduleSlice, webDir } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()
const html = readFileSync(path.join(webDir, "index.html"), "utf8")
const styles = readFileSync(path.join(webDir, "styles.css"), "utf8")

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

const constantsSource = ["RESTICK_GAP_PX", "STICK_POLL_MS", "STICK_SLACK_PX", "JUMP_PILL_MIN_ROWS"].map(constantOf).join("\n")
const scrollerSource = moduleSlice("scroll.js", "let stickObserver", "\nexport {")
const appendSource = `${sliceFrom("function appendEvents", "function prependEvents")}\n${sliceFrom("function claimOptimisticUser(", "function buildPartial()")}`
const headSource = sliceFrom("function updateHead", "function updateEmpty")

const countTextLine = (/const countText = [^\n]+/.exec(appJs) ?? [""])[0]
assert.ok(countTextLine.startsWith("const countText"), "app.js needs the shared counter guard that updateHead calls")

type Rect = { top: number; height: number; bottom: number }

type Timeline = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  getBoundingClientRect?: () => Rect
}

type NodeSpec = { top?: number; height?: number; classes?: string[] }

type FakeNode = {
  top: number
  height: number
  classes: string[]
  parentNode: unknown
  dataset: Record<string, string>
  classList: { contains: (name: string) => boolean }
  getBoundingClientRect: () => Rect
  remove: () => void
}

type Row = { day: string | null; date: string; el: FakeNode }

type State = {
  stickToBottom: boolean
  lastTimelineScrollTop: number
  pendingNewCount: number
  jumpPillFrame: number
  pillAnchorTop: number | null
  jobCards: unknown[]
  rows: Row[]
  pendingEl: FakeNode | null
  partialEl: { row: FakeNode } | null
  thinkingEl: { row: FakeNode } | null
  eventCount: number
  loaded: boolean
}

type TextNode = { textContent: string }

type Pill = { hidden: boolean; readonly textContent: string }

type RowsEl = {
  appendChild: (node: unknown) => void
  addEventListener: (type: string, handler: () => void, capture?: boolean) => void
}

type TimelineEls = {
  timeline: Timeline
  rows: RowsEl
  jumpPill: Pill
  jumpPillCount: TextNode
}

type Switch = { className: string; title: string; classList: { toggle: (name: string, force: boolean) => void } }

function switchNode(): Switch {
  const names = new Set(["side-row", "side-dev"])
  return {
    title: "",
    classList: {
      toggle(name: string, force: boolean) {
        if (force) names.add(name)
        else names.delete(name)
      },
    },
    get className() {
      return [...names].join(" ")
    },
    set className(value: string) {
      names.clear()
      for (const name of value.split(/\s+/)) if (name !== "") names.add(name)
    },
  }
}

type HeadEls = {
  name: TextNode
  events: TextNode
  workers: TextNode & { title: string }
  last: TextNode & { title: string }
  resume: { hidden: boolean; title: string }
  devModeToggle: Switch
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

function makeTimeline(
  size: { scrollTop: number; scrollHeight: number; clientHeight: number },
  reads: { scrollTop: number; clientHeight: number },
  rects: { calls: number },
): Timeline {
  return {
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
    getBoundingClientRect: () => {
      rects.calls += 1
      return { top: 0, height: size.clientHeight, bottom: size.clientHeight }
    },
  }
}

type Fragment = { nodes: unknown[]; appendChild: (node: unknown) => void }

function timelineHarness(
  options: {
    timeline?: Partial<Timeline>
    state?: Partial<State>
    rows?: NodeSpec[]
    pending?: NodeSpec | null
    partial?: NodeSpec | null
    thinking?: NodeSpec | null
  } = {},
) {
  const count: TextNode = { textContent: "" }
  const label: TextNode = { textContent: "回到最新" }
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
  const rects = { calls: 0 }
  const nodes: FakeNode[] = []
  const next = { top: 0 }
  const timeline = makeTimeline(size, reads, rects)

  const rowsEl: RowsEl = {
    appendChild: (node: unknown) => {
      const list =
        node && typeof node === "object" && Array.isArray((node as { nodes?: unknown[] }).nodes)
          ? ((node as { nodes: unknown[] }).nodes as unknown[])
          : [node]
      for (const item of list) attach(item)
    },
    addEventListener: () => {},
  }

  function attach(node: unknown): void {
    if (!node || typeof node !== "object") return
    const candidate = node as { parentNode?: unknown }
    if (!("parentNode" in candidate)) return
    candidate.parentNode = rowsEl
  }

  function makeNode(spec: NodeSpec = {}): FakeNode {
    const top = spec.top ?? next.top
    const height = spec.height ?? 40
    const node: FakeNode = {
      top,
      height,
      classes: spec.classes ?? ["row", "row-agent"],
      parentNode: null,
      dataset: {},
      classList: { contains: (name: string) => node.classes.includes(name) },
      getBoundingClientRect: () => {
        rects.calls += 1
        const edge = node.top - size.scrollTop
        return { top: edge, height: node.height, bottom: edge + node.height }
      },
      remove: () => {
        node.parentNode = null
      },
    }
    next.top = top + height
    nodes.push(node)
    return node
  }

  function place(spec: NodeSpec = {}): FakeNode {
    const node = makeNode(spec)
    attach(node)
    return node
  }

  const seeded = (options.rows ?? []).map((spec) => place(spec))
  const pendingNode = options.pending ? place(options.pending) : null
  const partialNode = options.partial ? place(options.partial) : null
  const thinkingNode = options.thinking ? place(options.thinking) : null

  const els: TimelineEls = { timeline, rows: rowsEl, jumpPill: pill, jumpPillCount: count }
  const state: State = {
    stickToBottom: true,
    lastTimelineScrollTop: 0,
    pendingNewCount: 0,
    jumpPillFrame: 0,
    pillAnchorTop: null,
    jobCards: [],
    rows: seeded.map((node) => ({ day: "2026-11-21", date: "2026-11-21", el: node })),
    pendingEl: pendingNode,
    partialEl: partialNode ? { row: partialNode } : null,
    thinkingEl: thinkingNode ? { row: thinkingNode } : null,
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

  const fakeDocument = {
    createDocumentFragment: (): Fragment => {
      const fragment: Fragment = { nodes: [], appendChild: (node: unknown) => fragment.nodes.push(node) }
      return fragment
    },
  }

  type Api = {
    appendEvents: (events: unknown[]) => void
    updateJumpPill: () => void
    noteTimelineScroll: () => void
    stopStickToBottom: () => void
    scrollToBottom: () => void
    jumpToLatest: () => void
    scheduleStickToBottom: () => void
    watchTimelineGrowth: () => void
    scheduleJumpPill: () => void
    onViewportResize: () => void
    watchViewportSize: () => void
    onRowToggle: () => void
    invalidatePillAnchor: () => void
    pillRowCount: () => number
    pillAnchorRow: () => FakeNode | null
    pillAnchorTop: (scrollTop: number) => number | null
    jumpPillWanted: () => boolean
  }

  const body = [
    constantsSource,
    scrollerSource,
    appendSource,
    "return { appendEvents, updateJumpPill, noteTimelineScroll, stopStickToBottom, scrollToBottom, jumpToLatest, scheduleStickToBottom, watchTimelineGrowth, scheduleJumpPill, onViewportResize, watchViewportSize, onRowToggle, invalidatePillAnchor, pillRowCount, pillAnchorRow, pillAnchorTop, jumpPillWanted }",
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
    () => ({ day: "2026-11-21", date: "2026-11-21", el: place() }),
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
    rects,
    measure,
    nodes,
    size,
    window: fakeWindow,
    windowListeners,
    visualListeners,
    fireWindow: (type: string) => fire(windowListeners, type),
    fireVisual: (type: string) => fire(visualListeners, type),
    place,
    api,
    view: (overrides: Partial<Timeline> = {}) => {
      if (overrides.scrollTop !== undefined) size.scrollTop = overrides.scrollTop
      if (overrides.scrollHeight !== undefined) size.scrollHeight = overrides.scrollHeight
      if (overrides.clientHeight !== undefined) size.clientHeight = overrides.clientHeight
      return makeTimeline(size, reads, rects)
    },
  }
}

function headHarness() {
  const els: HeadEls = {
    name: { textContent: "" },
    events: { textContent: "" },
    workers: { textContent: "", title: "" },
    last: { textContent: "", title: "" },
    resume: { hidden: true, title: "" },
    devModeToggle: switchNode(),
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
    `${countTextLine}\n${headSource}\nreturn updateHead`,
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
  assert.match(markup, /回到最新/)

  const harness = timelineHarness()
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "a fresh page must not show the pill")

  harness.api.appendEvents([{}, {}])
  assert.equal(harness.pill.hidden, true, "appending while stuck to the bottom must not reveal the pill")
  assert.equal(harness.state.pendingNewCount, 0, "following the newest row leaves nothing pending")
  assert.equal(harness.pill.textContent, "回到最新")
})

test("a manual upward swipe reveals the pill once the newest message is gone", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 4000, scrollHeight: 9000 },
    state: { lastTimelineScrollTop: 5000 },
    rows: [
      { top: 4200, height: 600 },
      { top: 4800, height: 600 },
    ],
  })
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.state.stickToBottom, false)
  assert.equal(harness.pill.hidden, false, "reading above the newest message must surface the jump pill")
  assert.equal(harness.pill.textContent, "回到最新")
  assert.equal(harness.state.pillAnchorTop, 4800, "the anchor is the newest row's top edge in content coordinates")
})

test("new rows that land while reading history stack up in the pill", () => {
  const harness = timelineHarness({ timeline: { scrollTop: 4000 }, state: { lastTimelineScrollTop: 5000 } })
  harness.api.noteTimelineScroll(); harness.flush()
  harness.api.appendEvents([{}, {}, {}])
  assert.equal(harness.state.pendingNewCount, 3)
  assert.equal(harness.pill.textContent, "3 条新消息 · 回到最新")

  harness.api.appendEvents([{}, {}])
  assert.equal(harness.state.pendingNewCount, 5)
  assert.equal(harness.pill.textContent, "5 条新消息 · 回到最新")

  harness.api.appendEvents([])
  assert.equal(harness.state.pendingNewCount, 5, "an empty poll must not bump the counter")
})

test("jumping to the latest message clears the counter and hides the pill", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 4000, scrollHeight: 9000 },
    state: { lastTimelineScrollTop: 5000 },
    rows: [
      { top: 4000, height: 600 },
      { top: 4600, height: 600 },
    ],
  })
  harness.api.noteTimelineScroll(); harness.flush()
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.pill.hidden, false, "two rows land below a viewport that no longer reaches the newest one")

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
  assert.equal(harness.pill.textContent, "2 条新消息 · 回到最新")

  harness.els.timeline.scrollTop = 8400
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.state.stickToBottom, true)
  assert.equal(harness.state.pendingNewCount, 0)
  assert.equal(harness.pill.hidden, true)
})

test("a slight scroll that breaks the stick does not surface the pill", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 40, scrollHeight: 9000 },
    state: { lastTimelineScrollTop: 500 },
    rows: [
      { top: 0, height: 641 },
      { top: 641, height: 641 },
    ],
  })
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.state.stickToBottom, false, "the swipe still breaks the stick")
  assert.equal(harness.pill.hidden, true, "40px up still shows the newest message, so the pill stays down")
  assert.equal(harness.pill.textContent, "回到最新", "a hidden pill must not print a count")
})

test("the pill waits until the newest message has left the viewport", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 400, scrollHeight: 9000 },
    state: { lastTimelineScrollTop: 900 },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 400 },
    ],
  })
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.state.stickToBottom, false)
  assert.equal(harness.pill.hidden, true, "400 + 641 still reaches into the newest message")
  assert.equal(harness.pill.textContent, "回到最新", "the pill must not print a count while it is down")

  harness.els.timeline.scrollTop = 359
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.pill.hidden, false, "the newest message's top edge now sits on the viewport edge")
  assert.equal(harness.pill.textContent, "回到最新")
})

test("the threshold sits on the newest row's top edge, one pixel either way", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 360, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 400 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "one pixel of the newest message is still on screen")

  harness.els.timeline.scrollTop = 359
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "the top edge touching the viewport edge means nothing of it is left")

  harness.els.timeline.scrollTop = 358
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "two pixels further up must keep the pill up")
})

test("the newest-row predicate is a pure comparison of the top edge against the viewport", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 0, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 400 },
    ],
  })
  const seen: number[] = []
  for (let scrollTop = 350; scrollTop <= 370; scrollTop += 1) {
    harness.els.timeline.scrollTop = scrollTop
    if (harness.api.jumpPillWanted()) seen.push(scrollTop)
  }
  assert.deepEqual(
    seen,
    [350, 351, 352, 353, 354, 355, 356, 357, 358, 359],
    "every position whose viewport bottom stays at or above the top edge answers true, and nothing else",
  )
  assert.equal(harness.api.pillAnchorTop(0), 1000, "the predicate reads the newest row's top edge, not its height")
  assert.equal(harness.state.pillAnchorTop, 1000, "and it keeps the measured value instead of reading geometry again")
})

test("the pill closes on the same scroll event that lands back on the bottom", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 1200, scrollHeight: 9000 },
    state: { stickToBottom: false, pendingNewCount: 2 },
    rows: [
      { top: 8920, height: 40 },
      { top: 8960, height: 40 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "the newest message is far below this viewport")
  assert.equal(harness.pill.textContent, "2 条新消息 · 回到最新")

  harness.els.timeline.scrollTop = 9000 - 641
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.state.stickToBottom, true, "landing on the bottom re-arms the stick")
  assert.equal(harness.state.pendingNewCount, 0, "coming back to the bottom hands the pending rows over")
  assert.equal(harness.pill.hidden, true, "the pill must go on the same event that reaches the bottom")
})

test("the pill stays up for every position above the newest message", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 2000, scrollHeight: 9000 },
    state: { stickToBottom: false, lastTimelineScrollTop: 2000 },
    rows: [
      { top: 0, height: 2800 },
      { top: 2800, height: 6000 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "2000px sits above the newest message's top edge at 2800px")

  for (let top = 1980; top >= 640; top -= 20) {
    harness.els.timeline.scrollTop = top
    harness.api.noteTimelineScroll(); harness.flush()
    assert.equal(harness.pill.hidden, false, `the pill must stay up at ${top}`)
  }
  assert.equal(harness.els.timeline.scrollTop, 640)
  assert.equal(
    harness.state.stickToBottom,
    false,
    "a creep of upward drift only ever detaches, and a 8000px gap is nowhere near RESTICK_GAP_PX",
  )
  assert.equal(harness.pill.hidden, false, "the newest message is still off screen at 640px, so the pill stays")

  harness.els.timeline.scrollTop = 0
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.pill.hidden, false, "the very top of a long log still offers the way back")
})

test("rows that land while the pill is down are counted, then handed over once the newest row goes by", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 1500, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 560, height: 640 },
      { top: 1200, height: 640 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "1500 + 641 still reaches into the second message")

  harness.api.appendEvents([{}, {}, {}])
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.state.pendingNewCount, 5, "the counter keeps growing while the pill is hidden")
  assert.equal(harness.pill.hidden, true, "five rows below the viewport still leave the newest one on screen")
  assert.equal(harness.pill.textContent, "5 条新消息 · 回到最新")

  harness.els.timeline.scrollTop = 1359
  harness.api.noteTimelineScroll(); harness.flush()
  assert.equal(harness.pill.hidden, false, "the newest row's top edge is on the viewport edge here")
  assert.equal(harness.pill.textContent, "5 条新消息 · 回到最新", "the pill must inherit the rows counted while hidden")
})

test("a timeline shorter than the viewport never offers the jump", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641 },
    state: { stickToBottom: false },
    rows: [
      { top: 300, height: 100 },
      { top: 400, height: 100 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.api.pillAnchorTop(0), 400, "the newest row's top edge is measured anyway")
  assert.equal(harness.pill.hidden, true, "with no scroll room there is nothing above to read")

  harness.api.appendEvents([{}, {}])
  assert.equal(harness.state.pendingNewCount, 2)
  harness.api.appendEvents([{}, {}])
  assert.equal(harness.state.pendingNewCount, 4)
  assert.equal(harness.pill.hidden, true, "a short log has no history to climb into")
})

test("sitting on the bottom always wins over the edge comparison", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 359, scrollHeight: 1000, clientHeight: 641 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 0 },
    ],
  })
  assert.equal(harness.api.pillAnchorTop(359), 1000, "the top edge sits exactly on the viewport edge")
  assert.equal(harness.api.jumpPillWanted(), false, "a gap of zero to the bottom hides the pill regardless")
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true)
})

test("a viewport that measures zero, a scroller without geometry, or a missing scroller keeps the pill hidden", () => {
  const flat = timelineHarness({
    timeline: { scrollTop: 5000, clientHeight: 0 },
    state: { stickToBottom: false },
    rows: [
      { top: 5600, height: 40 },
      { top: 5640, height: 40 },
    ],
  })
  flat.api.updateJumpPill()
  assert.equal(flat.pill.hidden, true, "clientHeight 0 means there is no viewport to leave")

  const harness = timelineHarness({
    timeline: { scrollTop: 5000, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 5700, height: 40 },
      { top: 5740, height: 40 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "a real viewport 5000px down must still show the pill")

  const els = harness.els as { timeline?: Timeline }
  els.timeline = { scrollTop: 5000, scrollHeight: 9000, clientHeight: 641 }
  harness.api.invalidatePillAnchor()
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "a scroller without geometry cannot place the newest row")

  els.timeline = harness.view({ scrollTop: 5000, scrollHeight: 9000, clientHeight: 641 })
  harness.api.invalidatePillAnchor()
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "geometry coming back restores the pill")

  els.timeline = undefined
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "a missing scroller hides the pill instead of throwing")
})

test("jumping to the latest hides the pill even when the newest message is off screen", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 300, scrollHeight: 9000 },
    state: { stickToBottom: false, pendingNewCount: 4 },
    rows: [
      { top: 400, height: 600 },
      { top: 1000, height: 700 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "300 + 641 clears the newest row's top edge at 1000")

  harness.api.jumpToLatest()
  assert.equal(harness.state.stickToBottom, true)
  assert.equal(harness.state.pendingNewCount, 0)
  assert.equal(harness.pill.hidden, true)
  assert.equal(harness.els.timeline.scrollTop, 9000)
})

test("a taller viewport hides the pill without a single scroll event", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 700, clientHeight: 620, scrollHeight: 9000 },
    state: { stickToBottom: false, lastTimelineScrollTop: 700 },
    rows: [
      { top: 900, height: 500 },
      { top: 1400, height: 500 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "700 + 620 clears the newest row's top edge at 1400")
  const readsAtShow = harness.reads.scrollTop
  const rectsAtShow = harness.rects.calls

  harness.els.timeline.clientHeight = 900
  harness.api.onViewportResize()
  assert.equal(harness.state.pillAnchorTop, null, "a viewport change drops the cached anchor"); harness.flush()

  assert.equal(harness.els.timeline.clientHeight, 900)
  assert.equal(harness.pill.hidden, true, "the keyboard going away left a stale pill on a 900px viewport")
  assert.equal(harness.reads.scrollTop, readsAtShow + 1, "only the pill predicate read scrollTop, so no scroll handler ran")
  assert.equal(harness.rects.calls, rectsAtShow + 2, "the frame re-measured the newest row exactly once")
  assert.equal(harness.state.lastTimelineScrollTop, 700, "noteTimelineScroll would have rewritten the scroll anchor")
  assert.equal(harness.windowListeners.has("scroll"), false, "the fix must not need a scroll event to land")
})

test("a shorter viewport reveals the pill without waiting for a scroll", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 700, clientHeight: 900, scrollHeight: 9000 },
    state: { stickToBottom: false, lastTimelineScrollTop: 700 },
    rows: [
      { top: 900, height: 500 },
      { top: 1400, height: 500 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "700 + 900 still reaches into the newest row")
  const readsAtHide = harness.reads.scrollTop

  harness.els.timeline.clientHeight = 620
  harness.api.onViewportResize(); harness.flush()

  assert.equal(harness.pill.hidden, false, "a 620px viewport leaves the newest row above the edge, so the pill comes up")
  assert.equal(harness.reads.scrollTop, readsAtHide + 1, "the flip came from the size change alone")
  assert.equal(harness.state.lastTimelineScrollTop, 700, "no scroll handler touched the anchor")
})

test("a burst of viewport events in one frame re-evaluates the pill exactly once", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 700, clientHeight: 620, scrollHeight: 9000 },
    state: { stickToBottom: false, lastTimelineScrollTop: 700 },
    rows: [
      { top: 900, height: 500 },
      { top: 1400, height: 500 },
    ],
  })
  const readsBefore = harness.reads.scrollTop
  const rectsBefore = harness.rects.calls

  for (let index = 0; index < 5; index += 1) harness.api.onViewportResize()
  assert.equal(harness.frames.size, 1, "five resize events in one frame must share a single animation frame")
  assert.equal(harness.reads.scrollTop, readsBefore, "nothing is measured until the frame runs")
  assert.equal(harness.rects.calls, rectsBefore, "and no geometry is touched until then either")

  harness.flush()
  assert.equal(harness.reads.scrollTop, readsBefore + 1, "five events, one updateJumpPill")
  assert.equal(harness.rects.calls, rectsBefore + 2, "five events, one anchor measurement")
  assert.equal(harness.frames.size, 0)
  assert.equal(harness.pill.hidden, false)

  harness.els.timeline.clientHeight = 900
  harness.api.watchViewportSize()
  for (let index = 0; index < 3; index += 1) harness.fireVisual("resize")
  for (let index = 0; index < 3; index += 1) harness.fireWindow("orientationchange")
  assert.equal(harness.frames.size, 1, "keyboard and rotation events still collapse into one frame"); harness.flush()
  assert.equal(harness.reads.scrollTop, readsBefore + 2, "one re-evaluation for the whole burst")
  assert.equal(harness.rects.calls, rectsBefore + 4, "and one re-measurement for it")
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
  assert.equal(harness.measure.calls, 0, "resize work waits for the frame")
  assert.equal(harness.frames.size, 1, "and still schedules exactly one pill re-check"); harness.flush()
  assert.equal(harness.measure.calls, 1, "the frame keeps measuring job cards")

  const bare = timelineHarness()
  bare.api.onViewportResize()
  assert.equal(bare.measure.calls, 0, "an empty card list has nothing to measure")
  assert.equal(bare.frames.size, 1)
  bare.flush()
  assert.equal(bare.measure.calls, 0)
})

test("three messages: seeing the second one keeps the pill down", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 60, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 300 },
      { top: 300, height: 400 },
      { top: 700, height: 40 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.state.pillAnchorTop, 700, "the newest row is the third message")
  assert.equal(
    harness.pill.hidden,
    true,
    "the second message fills the screen and one pixel of the third still sits on the bottom edge",
  )

  harness.els.timeline.scrollTop = 59
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "the third message's top edge has reached the viewport edge")
})

test("three messages: the newest one leaving the viewport is enough, however tall it is", () => {
  const short = timelineHarness({
    timeline: { scrollTop: 5000, scrollHeight: 12000 },
    state: { stickToBottom: false },
    rows: [
      { top: 3000, height: 1000 },
      { top: 4000, height: 590 },
      { top: 4590, height: 40 },
    ],
  })
  short.api.updateJumpPill()
  assert.equal(short.pill.hidden, true, "5000 + 641 is far above the third message")

  short.els.timeline.scrollTop = 3949
  short.api.updateJumpPill()
  assert.equal(short.pill.hidden, false, "the third message is gone, so only the second one is left on screen")

  const tall = timelineHarness({
    timeline: { scrollTop: 5000, scrollHeight: 12000 },
    state: { stickToBottom: false },
    rows: [
      { top: 3000, height: 1000 },
      { top: 4000, height: 590 },
      { top: 4590, height: 3000 },
    ],
  })
  tall.api.updateJumpPill()
  assert.equal(tall.pill.hidden, true, "a 3000px third message is hidden at the same position")
  assert.equal(tall.state.pillAnchorTop, 4590, "a 3000px newest row is judged by its top edge alone")

  tall.els.timeline.scrollTop = 3949
  tall.api.updateJumpPill()
  assert.equal(tall.pill.hidden, false, "the same position flips the pill for the 3000px row too")

  tall.els.timeline.scrollTop = 3950
  tall.api.updateJumpPill()
  assert.equal(tall.pill.hidden, true, "one pixel back down and the tall row is on screen again")
})

test("a single message never lights the pill", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 0, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [{ top: 8960, height: 40 }],
  })
  assert.equal(harness.api.pillAnchorRow(), null, "one message leaves nothing to jump back over")
  assert.equal(harness.api.jumpPillWanted(), false)
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "the pill must not cover a log that holds a single message")

  harness.api.appendEvents([{}])
  assert.equal(harness.api.pillRowCount(), 2, "the second message makes the jump meaningful")
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false)
})

test("two messages pinned to the bottom keep the pill down", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 9000 - 641, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 8920, height: 40 },
      { top: 8960, height: 40 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.api.pillAnchorTop(8359), 8960, "both messages are measured")
  assert.equal(harness.pill.hidden, true, "the newest message is on screen, so there is nothing to jump to")
})

test("a running placeholder is not the newest message", () => {
  const placeholder = { top: 700, height: 40, classes: ["row", "row-pending"] }
  const harness = timelineHarness({
    timeline: { scrollTop: 20, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [{ top: 0, height: 300 }, { top: 300, height: 400 }, placeholder],
    pending: placeholder,
  })
  harness.api.updateJumpPill()
  assert.equal(harness.state.pillAnchorTop, 300, "the anchor skips the placeholder and lands on the newest message")
  assert.equal(harness.pill.hidden, true, "20px up is nowhere near the newest message")

  const separate = timelineHarness({
    timeline: { scrollTop: 20, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [{ top: 0, height: 300 }, { top: 300, height: 400 }],
    pending: placeholder,
  })
  separate.api.updateJumpPill()
  assert.equal(separate.state.pillAnchorTop, 300, "a placeholder that lives outside the row list cannot be the anchor")
  assert.equal(separate.pill.hidden, true)

  const degraded = timelineHarness({
    timeline: { scrollTop: 20, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [{ top: 0, height: 300 }, { top: 300, height: 400 }, { top: 700, height: 40 }],
  })
  degraded.api.updateJumpPill()
  assert.equal(degraded.state.pillAnchorTop, 700, "a real third message would move the anchor to 700")
  assert.equal(
    degraded.pill.hidden,
    false,
    "anchoring on a 40px placeholder at the bottom would light the pill after a 20px swipe, which is the old bug",
  )
})

test("the streaming partial row counts as the newest message", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 60, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 300 },
      { top: 300, height: 400 },
    ],
    partial: { top: 700, height: 120 },
  })
  assert.equal(harness.api.pillRowCount(), 3, "the streaming row counts as a message")
  assert.equal(harness.api.pillAnchorRow(), harness.state.partialEl?.row, "the streaming row is the newest one")
  harness.api.updateJumpPill()
  assert.equal(harness.state.pillAnchorTop, 700, "the partial row's top edge is the threshold")
  assert.equal(harness.pill.hidden, true, "60 + 641 still reaches the partial row")

  harness.els.timeline.scrollTop = 59
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false)

  const lone = timelineHarness({
    timeline: { scrollTop: 59, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [{ top: 0, height: 700 }],
    partial: { top: 700, height: 120 },
  })
  lone.api.updateJumpPill()
  assert.equal(lone.api.pillRowCount(), 2, "one message plus the streaming row is two")
  assert.equal(lone.pill.hidden, false, "a streaming answer keeps the jump usable")
})

test("a thinking block below the newest message is real reading height", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 50, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 300 },
      { top: 300, height: 400 },
    ],
    thinking: { top: 700, height: 200, classes: ["row", "row-agent", "row-thinking"] },
  })
  harness.api.updateJumpPill()
  assert.equal(harness.state.pillAnchorTop, 700, "the thinking block is the newest content on screen")
  assert.equal(harness.pill.hidden, false, "50 + 641 clears the thinking block's top edge")
})

test("a row growing word by word never re-measures the anchor", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 400, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 400 },
    ],
  })
  harness.api.updateJumpPill()
  const rectsAfterMeasure = harness.rects.calls
  const hiddenAtStart = harness.pill.hidden

  const growing = harness.nodes[harness.nodes.length - 1]
  for (let step = 0; step < 50; step += 1) {
    growing.height += 40
    harness.api.updateJumpPill()
  }
  assert.equal(harness.rects.calls, rectsAfterMeasure, "the newest row's top edge never moves, so nothing is measured again")
  assert.equal(harness.pill.hidden, hiddenAtStart, "2000px of new text must not change the threshold")
  assert.equal(harness.state.pillAnchorTop, 1000)
})

test("a scroll event only compares numbers once the anchor is cached", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 400, scrollHeight: 12000 },
    state: { stickToBottom: false, lastTimelineScrollTop: 400 },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 9000 },
    ],
  })
  harness.api.updateJumpPill()
  const rectsAtStart = harness.rects.calls

  for (let step = 1; step <= 20; step += 1) {
    harness.els.timeline.scrollTop = 400 - step * 10
    harness.api.noteTimelineScroll(); harness.flush()
  }
  assert.equal(harness.els.timeline.scrollTop, 200)
  assert.equal(harness.rects.calls, rectsAtStart, "twenty scroll events read no geometry at all")
  assert.equal(harness.state.pillAnchorTop, 1000, "the cached anchor survived the whole scroll")
  assert.equal(harness.pill.hidden, false, "200 + 641 is above the newest row's top edge")
})

test("a new message drops the cached anchor, and the next check re-measures once", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 400, scrollHeight: 9000 },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 400 },
    ],
  })
  assert.equal(harness.api.pillAnchorTop(400), 1000, "the first check measures the newest row's top edge")
  assert.equal(harness.state.pillAnchorTop, 1000)
  const rectsAfterMeasure = harness.rects.calls

  harness.api.appendEvents([{}])
  assert.equal(harness.state.pillAnchorTop, null, "a new row invalidates the cached anchor")

  harness.els.timeline.scrollTop = 1000
  assert.equal(harness.api.pillAnchorTop(1000), 1400, "the new row became the anchor")
  assert.equal(harness.rects.calls, rectsAfterMeasure + 2, "exactly one re-measurement")
})

test("expanding a block above the newest row drops the cached anchor", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 400, scrollHeight: 9000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 400 },
    ],
  })
  harness.api.updateJumpPill()
  const rectsAfterMeasure = harness.rects.calls

  harness.api.onRowToggle()
  assert.equal(harness.state.pillAnchorTop, null, "a details toggle can move every row below it")
  assert.equal(harness.frames.size, 1, "and it re-checks the pill in one frame")

  harness.flush()
  assert.equal(harness.state.pillAnchorTop, 1000)
  assert.equal(harness.rects.calls, rectsAfterMeasure + 2)
})

test("every structural change to the rows drops the cached anchor", () => {
  assert.match(sliceFrom("function appendEvents", "function prependEvents"), /invalidatePillAnchor\(\)/)
  assert.match(sliceFrom("function prependEvents", "function trimTimeline"), /invalidatePillAnchor\(\)/)
  assert.match(sliceFrom("function clearPartial", "function partialText"), /invalidatePillAnchor\(\)/)
  assert.match(sliceFrom("function syncPartial()", "const REVEAL_RATE_WINDOW_MS"), /invalidatePillAnchor\(\)/)
  assert.match(sliceFrom("function syncThinking", "\nexport {"), /invalidatePillAnchor\(\)/)
  assert.match(sliceFrom("function applyJobToCard", "function fillJobCall"), /invalidatePillAnchor\(\)/, "job output resizes a row above the newest one")
  assert.match(sliceFrom("function setJobTask", "function outputIsTruncated"), /invalidatePillAnchor\(\)/, "job task text resizes a card")
  assert.match(sliceFrom("function onViewportResize", "function watchViewportSize"), /invalidatePillAnchor\(\)/)
  assert.match(appJs, /els\.rows\.addEventListener\("toggle", onRowToggle, true\)/, "a details toggle must invalidate too")
})

test("a 3000px newest message is judged by its top edge, not by how far the reader scrolls", () => {
  const harness = timelineHarness({
    timeline: { scrollTop: 2999, scrollHeight: 40000 },
    state: { stickToBottom: false },
    rows: [
      { top: 0, height: 1000 },
      { top: 1000, height: 3000 },
    ],
  })
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "2999 + 641 still reaches the top edge at 1000")

  harness.els.timeline.scrollTop = 360
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, true, "one pixel of the 3000px message is still on screen")

  harness.els.timeline.scrollTop = 359
  harness.api.updateJumpPill()
  assert.equal(harness.pill.hidden, false, "the whole 3000px message is gone, so the pill comes up")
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
