import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const app = moduleText("app.js")
const timeline = moduleText("timeline.js")
const source = moduleText("timeline-earlier.js")
const html = moduleText("index.html")
const styles = moduleText("styles.css")
const revamp = moduleText("revamp.css")
const store = moduleText("store.js")
const constants = moduleText("constants.js")

const NEAR_TOP_PX = Number(/const NEAR_TOP_PX = (\d+)/.exec(constants)?.[1])
const TAIL = Number(/const TAIL = (\d+)/.exec(constants)?.[1])

type Rect = { top: number; bottom: number; height: number }

type RowNode = {
  classList: { contains: (name: string) => boolean; add: (name: string) => void }
  dataset: { seq: string }
  isConnected: boolean
  getBoundingClientRect: () => Rect
}

type FakeTimeline = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  style: { scrollBehavior: string }
  getBoundingClientRect: () => Rect
  addEventListener: (type: string, handler: (event: unknown) => void, options?: unknown) => void
}

type EarlierState = {
  loaded: boolean
  oldest: number | null
  exhausted: boolean
  loadingEarlier: boolean
  eventCount: number
  stickToBottom?: boolean
}

type Listener = { type: string; handler: (event: unknown) => void; options: unknown }

type Server = {
  answer: (path: string) => Promise<unknown>
  pageHeight: number
  movesCursor: boolean
}

type Harness = {
  els: { timeline: FakeTimeline; rows: { children: RowNode[] } }
  state: EarlierState
  server: Server
  calls: string[]
  paths: string[]
  listeners: Listener[]
  docListeners: Listener[]
  frames: Map<number, () => void>
  timers: Map<number, { ms: number; run: () => void }>
  anchor: RowNode | null
  loadEarlier: () => Promise<boolean>
  cancelEarlier: () => void
  schedule: () => void
  wire?: () => void
  scroll: () => void
  lastSignal: () => AbortSignal | null
  prependedSeqs: () => number[][]
  pagehide: () => void
  writes: Array<{ top: number; behavior: string }>
  key: (key: string, target?: unknown) => void
  flushFrames: () => void
  nextTimer: () => { id: number; ms: number } | null
  fireTimer: (id: number) => void
  timerDelays: () => number[]
  backoff: () => number
}

function moduleBody(): string {
  const lines = source.split("\n").filter((line) => !line.startsWith("import ") && !line.startsWith("export {"))
  return `${lines.join("\n")}\nreturn { loadEarlier, scheduleEarlierCheck, wireEarlier, cancelEarlier, maybeLoadEarlier, nearTimelineTop, canLoadEarlier, backoff: () => backoffMs, retryTimer: () => retryTimer }`
}

function makeDom(options: {
  timeline?: Partial<Pick<FakeTimeline, "scrollTop" | "scrollHeight" | "clientHeight">>
  rows?: Array<{ top: number; height: number; sep?: boolean }>
}) {
  const size = {
    scrollHeight: options.timeline?.scrollHeight ?? 3000,
    clientHeight: options.timeline?.clientHeight ?? 641,
    ...options.timeline,
  }
  let scrollTop = options.timeline?.scrollTop ?? 0
  const viewport = { addedHeight: 0 }
  const rows = {
    children: (options.rows ?? []).map((spec, index): RowNode => {
      const classes = new Set<string>(spec.sep === true ? ["sep"] : ["row"])
      return {
        classList: { contains: (name: string) => classes.has(name), add: (name: string) => { classes.add(name) } },
        dataset: { seq: String(index + 1) },
        isConnected: true,
        getBoundingClientRect: () => {
          const top = spec.top + viewport.addedHeight - scrollTop
          return { top, bottom: top + spec.height, height: spec.height }
        },
      }
    }),
  }
  const listeners: Listener[] = []
  const docListeners: Listener[] = []
  const viewListeners: Listener[] = []
  const style = { scrollBehavior: "smooth" }
  const writes: Array<{ top: number; behavior: string }> = []
  const timeline: FakeTimeline = {
    style,
    get scrollTop() {
      return scrollTop
    },
    set scrollTop(value: number) {
      scrollTop = value
      writes.push({ top: value, behavior: style.scrollBehavior })
    },
    get scrollHeight() {
      return size.scrollHeight
    },
    set scrollHeight(value: number) {
      size.scrollHeight = value
    },
    get clientHeight() {
      return size.clientHeight
    },
    getBoundingClientRect: () => ({ top: 0, bottom: size.clientHeight, height: size.clientHeight }),
    addEventListener: (type, handler, listenerOptions) => {
      listeners.push({ type, handler, options: listenerOptions })
    },
  }
  const document = {
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      docListeners.push({ type, handler, options: undefined })
    },
  }
  return { size, viewport, timeline, rows, listeners, docListeners, viewListeners, document, writes }
}

function makeClock() {
  const frames = new Map<number, () => void>()
  const timers = new Map<number, { ms: number; run: () => void }>()
  const viewListeners: Listener[] = []
  let nextId = 1
  const window = {
    requestAnimationFrame: (callback: () => void) => {
      const id = nextId++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      frames.delete(id)
    },
    setTimeout: (callback: () => void, ms?: number) => {
      const id = nextId++
      timers.set(id, { ms: ms ?? 0, run: callback })
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
    addEventListener: (type: string, handler: (event: unknown) => void, listenerOptions?: unknown) => {
      viewListeners.push({ type, handler, options: listenerOptions })
    },
  }
  const flushFrames = (): void => {
    for (let guard = 0; guard < 20 && frames.size > 0; guard += 1) {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback()
    }
  }
  const nextTimer = (): { id: number; ms: number } | null => {
    const first = timers.entries().next()
    return first.done ? null : { id: first.value[0], ms: first.value[1].ms }
  }
  const fireTimer = (id: number): void => {
    const found = timers.get(id)
    if (!found) return
    timers.delete(id)
    found.run()
  }
  return { frames, timers, window, flushFrames, nextTimer, fireTimer, viewListeners, timerDelays: () => [...timers.values()].map((entry) => entry.ms) }
}

function makePrepend(
  dom: ReturnType<typeof makeDom>,
  server: Server,
  state: EarlierState,
  calls: string[],
  prependedSeqs: number[][],
) {
  return (events: unknown[], opts?: { preserveScroll?: boolean }): number => {
    const list = Array.isArray(events) ? events : []
    calls.push(`prepend:${list.length}:${opts && opts.preserveScroll === true ? "preserve" : "stick"}`)
    if (!list.length) return 0
    const seqs = list
      .map((event) => (event && typeof event === "object" ? Number((event as { seq?: unknown }).seq) : Number.NaN))
      .filter((seq) => Number.isFinite(seq))
    prependedSeqs.push(seqs)
    dom.viewport.addedHeight += server.pageHeight
    dom.size.scrollHeight += server.pageHeight
    if (!server.movesCursor) return list.length
    if (seqs.length > 0) state.oldest = Math.min(state.oldest ?? Number.POSITIVE_INFINITY, ...seqs)
    return list.length
  }
}

function harness(options: {
  timeline?: Partial<Pick<FakeTimeline, "scrollTop" | "scrollHeight" | "clientHeight">>
  state?: Partial<EarlierState>
  rows?: Array<{ top: number; height: number; sep?: boolean }>
  server?: Partial<Server>
} = {}): Harness {
  const dom = makeDom(options)
  const clock = makeClock()
  const state: EarlierState = { loaded: true, oldest: 41, exhausted: false, loadingEarlier: false, eventCount: 12, ...options.state }
  const calls: string[] = []
  const paths: string[] = []
  const prependedSeqs: number[][] = []
  let lastSignal: AbortSignal | null = null
  const server: Server = { answer: async () => ({ total: 90, events: [{ seq: 40 }] }), pageHeight: 400, movesCursor: true, ...options.server }
  const prepend = makePrepend(dom, server, state, calls, prependedSeqs)
  const api = (path: string, apiOptions?: { signal?: AbortSignal }): Promise<unknown> => {
    paths.push(path)
    lastSignal = apiOptions && apiOptions.signal ? apiOptions.signal : null
    return server.answer(path)
  }
  const numberOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)
  let headUpdates = 0
  const updateHead = (): void => {
    headUpdates += 1
  }
  const factory = new Function("state", "els", "api", "numberOf", "TAIL", "NEAR_TOP_PX", "window", "document", moduleBody()) as (
    state: EarlierState,
    els: { timeline: FakeTimeline; rows: { children: RowNode[] } },
    api: (path: string, options?: { signal?: AbortSignal }) => Promise<unknown>,
    numberOf: (value: unknown) => number | null,
    TAIL: number,
    NEAR_TOP_PX: number,
    window: object,
    document: object,
  ) => {
    loadEarlier: () => Promise<boolean>
    scheduleEarlierCheck: () => void
    wireEarlier: (deps: Record<string, unknown>) => void
    cancelEarlier: () => void
    backoff: () => number
  }
  const controller = factory(state, { timeline: dom.timeline, rows: dom.rows }, api, numberOf, TAIL, NEAR_TOP_PX, clock.window, dom.document)
  controller.wireEarlier({ prependEvents: prepend, updateHead, document: dom.document })
  const scrollListener = dom.listeners.find((entry) => entry.type === "scroll")
  const keyListener = dom.docListeners.find((entry) => entry.type === "keydown")
  const hideListener = clock.viewListeners.find((entry) => entry.type === "pagehide")
  return {
    els: { timeline: dom.timeline, rows: dom.rows },
    state,
    server,
    calls,
    paths,
    listeners: dom.listeners,
    docListeners: dom.docListeners,
    frames: clock.frames,
    timers: clock.timers,
    anchor: dom.rows.children[1] ?? dom.rows.children[0] ?? null,
    loadEarlier: controller.loadEarlier,
    cancelEarlier: controller.cancelEarlier,
    lastSignal: () => lastSignal,
    prependedSeqs: () => prependedSeqs,
    pagehide: () => {
      if (hideListener) hideListener.handler({ type: "pagehide" })
    },
    schedule: controller.scheduleEarlierCheck,
    scroll: () => {
      if (scrollListener) scrollListener.handler({ type: "scroll" })
    },
    writes: dom.writes,
    key: (key: string, target?: unknown) => {
      if (keyListener) keyListener.handler({ key, target })
    },
    flushFrames: clock.flushFrames,
    nextTimer: clock.nextTimer,
    fireTimer: clock.fireTimer,
    timerDelays: clock.timerDelays,
    backoff: controller.backoff,
  }
}

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise<void>((resolve) => setImmediate(resolve))
}

test("the load-earlier button, end line and its styles are gone from the timeline", () => {
  assert.equal(NEAR_TOP_PX, 320, "the near-top band is a comfortable scroll distance above the fold")
  const main = html.slice(html.indexOf('<main class="timeline'), html.indexOf("</main>", html.indexOf('<main class="timeline')))
  assert.ok(main.length > 0, "index.html still carries the timeline region")
  assert.doesNotMatch(main, /加载更早|已经是最早的记录/u, "no button or end copy sits at the top of the timeline")
  assert.doesNotMatch(html, /load-earlier|load-earlier-wrap|load-earlier-end/u)
  assert.doesNotMatch(styles, /\.load-earlier|\.load-earlier-pending|\.btn-load/u)
  assert.doesNotMatch(store, /loadWrap|loadBtn|loadEnd/u)
  assert.doesNotMatch(app, /loadBtn|loadEarlier\b|updateLoadEarlier/u)
  assert.doesNotMatch(source, /toast|加载更早|已经是最早的记录/u)
  assert.match(styles, /\.timeline \{[\s\S]*?overflow-anchor:\s*none/u, "the scroller opts out of browser anchoring so compensation is exact")
  assert.match(styles, /\.row\.is-history \{[\s\S]*?animation:\s*none/u, "older history rows do not play the rise transform while anchoring")
  assert.match(revamp, /\.timeline \{[\s\S]*?scroll-behavior:\s*auto/u, "the timeline overrides global smooth scrolling for exact compensations")
  const prepend = timeline.slice(timeline.indexOf("export function prependEvents"), timeline.indexOf("export function trimTimeline"))
  assert.ok(prepend.includes("options.preserveScroll !== true"), "auto-load prepends do not schedule a stick frame")
  assert.ok(prepend.includes("record.reused === true"), "an existing node is never re-parented or duplicated")
  assert.match(prepend, /recordOf\(event, \{ historical: true \}\)/, "older events are built as history, not live stream placeholders")
  assert.doesNotMatch(prepend, /replaceChildren|innerHTML|\.remove\(\)|textContent\s*=/u, "prepending only inserts new nodes")
  assert.match(timeline, /appendEvents\(events, \{ history: true \}\)/, "initial tail history rows skip the rise animation")
  const trim = timeline.slice(timeline.indexOf("export function trimTimeline"), timeline.indexOf("export function revealTimeline"))
  assert.match(trim, /state\.stickToBottom === false \|\| state\.loadingEarlier === true/u, "the window never trims away rows while the reader is up in history or a page is landing")
})

test("approaching the top triggers one silent page request per frame, with no loading widget", async () => {
  const h = harness({ timeline: { scrollTop: NEAR_TOP_PX } })
  assert.deepEqual(h.paths, [])
  h.scroll()
  h.scroll()
  h.scroll()
  assert.equal(h.frames.size, 1, "three scroll events share one queued frame")
  assert.equal(h.listeners[0]?.options && (h.listeners[0].options as { passive?: boolean }).passive, true)
  h.flushFrames()
  await settle()
  assert.deepEqual(h.paths, ["/events?before=41&tail=100&view=conversation"])
  assert.deepEqual(h.calls, ["prepend:1:preserve"])
  assert.equal(h.state.loadingEarlier, false)
  assert.equal(h.state.exhausted, false)
  assert.equal(h.state.eventCount, 90)
  assert.equal(h.els.timeline.scrollTop, NEAR_TOP_PX + 400)
})

test("scrolling stops the trigger above the band and resumes at its edge", async () => {
  const outside = harness({ timeline: { scrollTop: NEAR_TOP_PX + 1 } })
  outside.scroll()
  outside.flushFrames()
  await settle()
  assert.deepEqual(outside.paths, [], "one pixel outside the band does not fetch")

  const edge = harness({ timeline: { scrollTop: NEAR_TOP_PX } })
  edge.scroll()
  edge.flushFrames()
  await settle()
  assert.equal(edge.paths.length, 1, "the band edge triggers the page")
})

test("prepending anchors the same first visible row at zero viewport displacement", async () => {
  const h = harness({
    timeline: { scrollTop: 200, scrollHeight: 3000, clientHeight: 641 },
    rows: [
      { top: 0, height: 150 },
      { top: 150, height: 300 },
      { top: 450, height: 300 },
    ],
    server: { pageHeight: 400 },
  })
  const anchor = h.anchor
  assert.ok(anchor, "the fixture carries an anchor row")
  const before = anchor.getBoundingClientRect().top
  assert.equal(before, -50, "the second row starts above the fold")
  h.scroll()
  h.flushFrames()
  await settle()
  assert.equal(h.els.timeline.scrollTop, 600, "scrollTop moved by exactly the inserted height")
  assert.equal(h.els.timeline.scrollHeight, 3400)
  assert.equal(anchor.getBoundingClientRect().top, before, "the anchored row did not move by a pixel")
  assert.deepEqual(h.calls, ["prepend:1:preserve"])
})

test("a scroller without a visible row falls back to the inserted height", async () => {
  const h = harness({ timeline: { scrollTop: 200, scrollHeight: 9000, clientHeight: 641 }, rows: [] })
  await h.loadEarlier()
  assert.equal(h.els.timeline.scrollTop, 600, "the amount added above is the amount scrolled down")
})

test("there is no earlier cursor to ask for", async () => {
  for (const oldest of [0, null]) {
    const h = harness({ state: { oldest } })
    assert.equal(await h.loadEarlier(), false)
    h.scroll()
    h.flushFrames()
    await settle()
    assert.deepEqual(h.paths, [])
    assert.deepEqual(h.calls, [])
    assert.equal(h.els.timeline.scrollTop, 0)
    assert.equal(h.state.loadingEarlier, false)
  }
})

test("a page in flight deduplicates every trigger", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  let release: (value: unknown) => void = () => {}
  h.server.answer = () =>
    new Promise<unknown>((resolve) => {
      release = resolve
    })
  const first = h.loadEarlier()
  const second = h.loadEarlier()
  assert.equal(await second, false, "the second call returns before touching the network")
  h.scroll()
  h.flushFrames()
  assert.equal(h.paths.length, 1)
  assert.equal(h.state.loadingEarlier, true)
  assert.deepEqual(h.calls, [], "no skeleton or placeholder is mounted while the page flies")
  release({ total: 90, events: [{ seq: 40 }] })
  assert.equal(await first, true)
  assert.equal(h.paths.length, 1)
  assert.deepEqual(h.calls, ["prepend:1:preserve"])
  assert.equal(h.state.loadingEarlier, false)
})

test("an empty page ends the walk and never requests again from the top", async () => {
  const h = harness({ timeline: { scrollTop: 1200 } })
  h.server.answer = async () => ({ total: 41, events: [] })
  await h.loadEarlier()
  assert.equal(h.state.exhausted, true)
  assert.deepEqual(h.calls, [])
  assert.equal(h.els.timeline.scrollTop, 1200)
  h.els.timeline.scrollTop = 0
  h.scroll()
  h.flushFrames()
  await settle()
  assert.equal(h.paths.length, 1, "the end of history is not polled again")
  assert.equal(h.els.timeline.scrollTop, 0, "sitting at the oldest history moves nothing")
  assert.equal(h.timerDelays().length, 0)
})

test("a response outside the cursor is discarded and backed off", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  h.server.answer = async () => ({ total: 90, events: [{ seq: 41 }] })
  assert.equal(await h.loadEarlier(), false)
  assert.deepEqual(h.calls, [], "a page that does not move before the cursor is never painted")
  assert.equal(h.state.oldest, 41, "the cursor does not move")
  assert.equal(h.state.loadingEarlier, false)
  assert.equal(h.state.exhausted, false)
  assert.deepEqual(h.timerDelays(), [800], "a protocol error backs off instead of busy-looping")
  h.scroll()
  h.flushFrames()
  await settle()
  assert.equal(h.paths.length, 1, "a scroll during backoff does not trigger another request")
})

test("failures stay silent, keep the viewport still and back off exponentially", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  h.server.answer = async () => {
    throw new Error("网络断了")
  }
  assert.equal(await h.loadEarlier(), false)
  assert.equal(h.paths.length, 1)
  assert.deepEqual(h.calls, [], "nothing is inserted on a failed page")
  assert.equal(h.els.timeline.scrollTop, 100)
  assert.equal(h.state.loadingEarlier, false)
  assert.equal(h.state.exhausted, false)
  assert.deepEqual(h.timerDelays(), [800])
  h.scroll()
  h.flushFrames()
  await settle()
  assert.equal(h.paths.length, 1, "a scroll while the retry timer is armed does not bypass the backoff")
  const delays: number[] = []
  for (let step = 0; step < 5; step += 1) {
    const timer = h.nextTimer()
    assert.ok(timer, "a retry timer stays armed after a failure")
    delays.push(timer.ms)
    h.fireTimer(timer.id)
    await settle()
  }
  assert.deepEqual(delays, [800, 1600, 3200, 6400, 8000], "the backoff doubles and caps at eight seconds")
  assert.equal(h.paths.length, 6)
  assert.equal(h.backoff(), 8000)
  h.server.answer = async () => ({ total: 90, events: [{ seq: 40 }] })
  const finalTimer = h.nextTimer()
  assert.ok(finalTimer)
  h.fireTimer(finalTimer.id)
  await settle()
  assert.equal(h.paths.length, 7)
  assert.equal(h.backoff(), 0, "a landed page resets the backoff")
  assert.equal(h.state.loadingEarlier, false)
  assert.equal(h.calls.some((call) => call === "prepend:1:preserve"), true)
})

test("a retry timer that fires away from the top waits for the reader to return", async () => {
  const h = harness({ timeline: { scrollTop: 1200 } })
  let fails = true
  h.server.answer = async () => {
    if (fails) throw new Error("offline")
    return { total: 90, events: [{ seq: 40 }] }
  }
  await h.loadEarlier()
  const timer = h.nextTimer()
  assert.ok(timer)
  h.els.timeline.scrollTop = 5000
  h.fireTimer(timer.id)
  await settle()
  assert.equal(h.paths.length, 1, "the retry does not fetch while the reader is far from the top")
  fails = false
  h.els.timeline.scrollTop = 100
  h.scroll()
  h.flushFrames()
  await settle()
  assert.equal(h.paths.length, 2)
  assert.equal(h.state.loadingEarlier, false)
})

test("keyboard Home and PageUp trigger the same check, editing fields do not", async () => {
  for (const key of ["Home", "PageUp"]) {
    const h = harness({ timeline: { scrollTop: 300 } })
    h.key(key, { closest: () => null })
    assert.equal(h.frames.size, 1)
    h.flushFrames()
    await settle()
    assert.deepEqual(h.paths, ["/events?before=41&tail=100&view=conversation"], `${key} asks for the older page`)
  }
  const editing = harness({ timeline: { scrollTop: 300 } })
  editing.key("Home", { closest: (selector: string) => (selector.includes("input") ? {} : null) })
  assert.equal(editing.frames.size, 0, "Home inside an input belongs to the input")
})

test("an exhausted history never schedules a request or moves the scrollbar", async () => {
  const h = harness({ timeline: { scrollTop: 0 }, state: { exhausted: true } })
  h.scroll()
  h.key("Home", { closest: () => null })
  h.flushFrames()
  await settle()
  assert.deepEqual(h.paths, [])
  assert.equal(h.els.timeline.scrollTop, 0)
  assert.equal(h.timerDelays().length, 0)
})

test("the initial smooth scroll to the latest message never triggers older loading", async () => {
  const h = harness({ timeline: { scrollTop: 0 }, state: { stickToBottom: true } })
  h.scroll()
  h.key("Home", { closest: () => null })
  h.flushFrames()
  await settle()
  assert.deepEqual(h.paths, [], "staying pinned to the latest message does not pull history during boot")
  h.state.stickToBottom = false
  h.scroll()
  h.flushFrames()
  await settle()
  assert.equal(h.paths.length, 1, "once the reader leaves the bottom the earlier page loads")
})

test("anchor compensation jumps instantly even when the timeline scrolls smoothly", async () => {
  const h = harness({
    timeline: { scrollTop: 200, scrollHeight: 3000, clientHeight: 641 },
    rows: [
      { top: 0, height: 150 },
      { top: 150, height: 300 },
    ],
    server: { pageHeight: 400 },
  })
  await h.loadEarlier()
  assert.equal(h.els.timeline.scrollTop, 600)
  assert.equal(h.writes.at(-1)?.behavior, "auto", "the compensation write runs with instant scrolling")
  assert.equal(h.els.timeline.style.scrollBehavior, "smooth", "the CSS smooth behavior is restored afterwards")
})

test("out-of-order and duplicate events are sorted and deduplicated before prepend", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  h.server.answer = async () => ({
    total: 90,
    events: [{ seq: 39 }, { seq: 40 }, { seq: 39 }, { seq: 38 }],
  })
  assert.equal(await h.loadEarlier(), true)
  assert.deepEqual(h.prependedSeqs(), [[38, 39, 40]], "the page is painted in increasing seq order once each")
  assert.equal(h.state.oldest, 38)
  assert.equal(h.els.timeline.scrollTop, 500)
})

test("a duplicate-only or malformed page never reaches the timeline", async () => {
  for (const answer of [
    { total: 90, events: [{ seq: 40 }, { seq: 40 }] },
    { total: 90, events: [{ seq: "bad" }] },
    { total: 90, events: null },
    { total: 90, events: [{ seq: 99 }] },
  ]) {
    const h = harness({ timeline: { scrollTop: 100 }, state: { oldest: 40 } })
    h.server.answer = async () => answer
    assert.equal(await h.loadEarlier(), false)
    assert.deepEqual(h.calls, [])
    assert.equal(h.state.oldest, 40)
    assert.notEqual(h.backoff(), 0)
  }
})

test("hasMore false ends the walk after painting the final page", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  h.server.answer = async () => ({ total: 90, events: [{ seq: 40 }], hasMore: false })
  assert.equal(await h.loadEarlier(), true)
  assert.equal(h.state.exhausted, true)
  assert.equal(h.calls.length, 1)
  h.scroll()
  h.flushFrames()
  await settle()
  assert.equal(h.paths.length, 1)
})

test("cancelling an in-flight load aborts it and drops the stale response", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  let release: (value: unknown) => void = () => {}
  h.server.answer = () =>
    new Promise<unknown>((resolve) => {
      release = resolve
    })
  const flight = h.loadEarlier()
  const signal = h.lastSignal()
  assert.ok(signal, "the request receives an abort signal")
  h.cancelEarlier()
  assert.equal(signal?.aborted, true)
  assert.equal(h.state.loadingEarlier, false)
  release({ total: 90, events: [{ seq: 40 }] })
  assert.equal(await flight, false)
  assert.deepEqual(h.calls, [], "a cancelled response never inserts or moves the cursor")
  assert.deepEqual(h.timerDelays(), [], "cancellation is not a failure and schedules no retry")
})

test("returning to the bottom aborts a page in flight without a state change", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  let release: (value: unknown) => void = () => {}
  h.server.answer = () =>
    new Promise<unknown>((resolve) => {
      release = resolve
    })
  const flight = h.loadEarlier()
  const signal = h.lastSignal()
  h.state.stickToBottom = true
  h.scroll()
  assert.equal(signal?.aborted, true)
  assert.equal(h.state.loadingEarlier, false)
  release({ total: 90, events: [{ seq: 40 }] })
  assert.equal(await flight, false)
  assert.deepEqual(h.calls, [])
})

test("pagehide cancels timers and does not apply a late response", async () => {
  const h = harness({ timeline: { scrollTop: 100 } })
  let release: (value: unknown) => void = () => {}
  h.server.answer = () =>
    new Promise<unknown>((resolve) => {
      release = resolve
    })
  const flight = h.loadEarlier()
  h.pagehide()
  assert.equal(h.state.loadingEarlier, false)
  release({ total: 90, events: [{ seq: 40 }] })
  assert.equal(await flight, false)
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.timerDelays(), [])
})
