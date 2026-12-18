import assert from "node:assert/strict"
import { test } from "node:test"
import { appSources, moduleText } from "./app-source.ts"

const appJs = appSources()

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `the web modules are missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `the web modules are missing ${until} after ${marker}`)
  return appJs.slice(start, end).replace(/^export /gm, "")
}

const constants = moduleText("constants.js")
const styles = moduleText("styles.css")

function nearTopOf(source: string): number {
  const found = /const NEAR_TOP_PX = (\d+)/.exec(source)
  assert.ok(found, "constants.js is missing NEAR_TOP_PX")
  return Number(found[1])
}

const NEAR_TOP_PX = nearTopOf(constants)

const earlierSource = sliceFrom("async function loadEarlier()", "export function separator")
const loadEarlierButtonSource = sliceFrom("export function updateLoadEarlier", "export function trimTimeline")

const PAGE_HEIGHT = 400

type Timeline = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  insertBefore?: (node: unknown, ref: unknown) => unknown
  addEventListener?: (type: string, handler: () => void, options?: unknown) => void
}

type Listener = { type: string; handler: () => void; options: unknown }

type EarlierState = {
  oldest: number | null
  exhausted: boolean
  loadingEarlier: boolean
  loaded: boolean
  eventCount: number
}

type Button = {
  hidden: boolean
  textContent: string
  disabled: boolean
  attributes: Record<string, string>
  classes: Set<string>
  classList: { toggle: (name: string, on: boolean) => void; contains: (name: string) => boolean }
  setAttribute: (name: string, value: string) => void
}

type Server = { answer: (path: string) => Promise<unknown>; pageHeight: number; movesCursor: boolean }

type Earlier = {
  els: { timeline: Timeline; loadWrap: { hidden: boolean }; loadBtn: Button; loadEnd: { hidden: boolean } }
  state: EarlierState
  calls: string[]
  toasts: string[]
  paths: string[]
  server: Server
  listeners: Listener[]
  frames: Map<number, () => void>
  loadEarlier: () => Promise<void>
  updateLoadEarlier: () => void
  scroll: () => void
  flushFrames: () => void
  skeleton: () => unknown
}

function button(): Button {
  const classes = new Set<string>()
  const attributes: Record<string, string> = {}
  return {
    textContent: "加载更早",
    disabled: false, hidden: false,
    attributes,
    classes,
    classList: {
      toggle: (name: string, on: boolean) => {
        if (on) classes.add(name)
        else classes.delete(name)
      },
      contains: (name: string) => classes.has(name),
    },
    setAttribute: (name: string, value: string) => {
      attributes[name] = value
    },
  }
}

type Frames = {
  listeners: Listener[]
  frames: Map<number, () => void>
  fakeWindow: { requestAnimationFrame: (callback: () => void) => number; cancelAnimationFrame: (id: number) => void }
  flush: () => void
}

function frames(): Frames {
  const listeners: Listener[] = []
  const queued = new Map<number, () => void>()
  let seq = 1
  const fakeWindow = {
    requestAnimationFrame: (callback: () => void) => {
      const id = seq++
      queued.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      queued.delete(id)
    },
  }
  const flush = () => {
    for (let guard = 0; guard < 10 && queued.size > 0; guard += 1) {
      const pending = [...queued.values()]
      queued.clear()
      for (const callback of pending) callback()
    }
  }
  return { listeners, frames: queued, fakeWindow, flush }
}

type FakeNode = {
  tagName: string
  className: string
  children: unknown[]
  removed: boolean
  appendChild: (child: unknown) => void
  remove: () => void
}

function fakeEl(tagName: string, className: string): FakeNode {
  const node: FakeNode = {
    tagName,
    className,
    children: [],
    removed: false,
    appendChild(child: unknown) {
      node.children.push(child)
    },
    remove() {
      node.removed = true
    },
  }
  return node
}

function busyPulse(): (target: Button, busy: boolean) => void {
  return (target, busy) => {
    const on = busy === true
    target.disabled = on
    target.classList.toggle("is-busy", on)
    target.setAttribute("aria-busy", on ? "true" : "false")
  }
}

function pageInsert(timeline: Timeline, state: EarlierState, server: Server, calls: string[]): (events: unknown[]) => void {
  return (events) => {
    calls.push(`prepend:${events.length}`)
    if (!events.length) return
    timeline.scrollHeight += server.pageHeight
    if (!server.movesCursor) return
    state.oldest = Math.max(0, (state.oldest ?? 0) - events.length)
  }
}

type Painted = { loadEarlier: () => Promise<void>; updateLoadEarlier: () => void; watchLoadEarlier: () => void }

function earlierHarness(options: { timeline?: Partial<Timeline>; state?: Partial<EarlierState> }): Earlier {
  const timeline: Timeline = { scrollTop: 0, scrollHeight: 641, clientHeight: 641, ...(options.timeline || {}) }
  const loadWrap = { hidden: true }; const loadEnd = { hidden: true }
  const loadBtn = button()
  const els = { timeline, loadWrap, loadBtn, loadEnd }
  const state: EarlierState = { oldest: 41, exhausted: false, loadingEarlier: false, loaded: true, eventCount: 12, ...(options.state || {}) }
  const calls: string[] = []
  const sheets = frames()
  let insertedSkeleton: unknown = null
  Object.assign(timeline, {
    insertBefore: (node: unknown) => { insertedSkeleton = node; return node },
    addEventListener: (type: string, handler: () => void, options: unknown) => { sheets.listeners.push({ type, handler, options }) },
  })
  const toasts: string[] = []
  const paths: string[] = []
  const server: Server = { answer: async () => ({ total: 90, events: [{ id: 1 }] }), pageHeight: PAGE_HEIGHT, movesCursor: true }
  const request = (path: string) => { paths.push(path); return server.answer(path) }
  const numberOf = (value: unknown) => (typeof value === "number" ? value : null)
  const toast = (message: string) => toasts.push(message)
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const updateHead = () => calls.push("updateHead")
  const names = ["els", "state", "api", "numberOf", "prependEvents", "toast", "messageOf", "setBusy", "TAIL", "NEAR_TOP_PX", "window", "updateHead", "el", "skeletonBox"]
  const body = [earlierSource, loadEarlierButtonSource, "return { loadEarlier, updateLoadEarlier, watchLoadEarlier }"].join("\n")
  const factory = new Function(...names, body) as (...args: unknown[]) => Painted
  const painted = factory(
    els,
    state,
    request,
    numberOf,
    pageInsert(timeline, state, server, calls),
    toast,
    messageOf,
    busyPulse(),
    100,
    NEAR_TOP_PX,
    sheets.fakeWindow,
    updateHead,
    fakeEl,
    () => fakeEl("div", "skeleton-lines"),
  )
  painted.watchLoadEarlier()
  return {
    els, state, calls, toasts, paths, server,
    listeners: sheets.listeners,
    frames: sheets.frames,
    loadEarlier: () => painted.loadEarlier(),
    updateLoadEarlier: () => painted.updateLoadEarlier(),
    scroll: () => { for (const entry of sheets.listeners) entry.handler() },
    flushFrames: sheets.flush,
    skeleton: () => insertedSkeleton,
  }
}

test("a page that lands on top keeps the line the reader is looking at", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000, clientHeight: 641 } })
  await earlier.loadEarlier()
  assert.deepEqual(earlier.paths, ["/events?before=41&tail=100&view=conversation"], "the oldest cursor names the page in front of the tail")
  assert.deepEqual(earlier.calls.filter((call) => call.startsWith("prepend:")), ["prepend:1"], "the page is inserted above the rows already painted")
  assert.equal(earlier.els.timeline.scrollHeight, 9000 + PAGE_HEIGHT, "the log grew by the height of the inserted page")
  assert.equal(earlier.els.timeline.scrollTop, 1200 + PAGE_HEIGHT, "the reader keeps the same line, now a page lower")
  assert.equal(earlier.state.eventCount, 90, "the total the server reported is merged into the event count")
  assert.equal(earlier.state.oldest, 40, "the cursor walked back past the page that landed")
  assert.equal(earlier.state.loadingEarlier, false, "the control is released")
  assert.equal(earlier.els.loadWrap.hidden, true, "the reader landed a page below the top, so the control waits above them")
  earlier.els.timeline.scrollTop = 0
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "back at the top there is still older history, so the control is offered")
  assert.equal(earlier.els.loadBtn.hidden, false, "and the button itself stays pressable for the next page")
  assert.equal(earlier.els.loadEnd.hidden, true, "no end line while the walk can continue")
  const landed = earlier.skeleton() as { removed: boolean }
  assert.equal(landed.removed, true, "the skeleton leaves with the page")
  assert.deepEqual(earlier.toasts, [], "a page that landed says nothing")
})

test("the compensation is exactly the distance from the bottom, so a reader parked at the end stays there", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 8359, scrollHeight: 9000, clientHeight: 641 } })
  const before = { ...earlier.els.timeline }
  await earlier.loadEarlier()
  const after = earlier.els.timeline
  assert.equal(after.scrollHeight, before.scrollHeight + PAGE_HEIGHT, "the page grew the log")
  assert.equal(
    after.scrollTop,
    after.scrollHeight - (before.scrollHeight - before.scrollTop),
    "scrollTop = scrollHeight - (scrollHeight - scrollTop) measured before the page landed",
  )
  assert.equal(after.scrollHeight - after.clientHeight - after.scrollTop, 0, "gap 0 before the page is gap 0 after it")
})

test("the anchor is measured before the request, so a slow reply cannot skew it", () => {
  const measured = earlierSource.indexOf("const offset = els.timeline.scrollHeight - els.timeline.scrollTop")
  assert.ok(measured >= 0, "loadEarlier must measure the offset at all")
  assert.ok(measured < earlierSource.indexOf("await api("), "the offset must be captured before the page is requested")
  assert.ok(measured < earlierSource.indexOf("prependEvents(events)"), "the offset must be captured before the page is inserted")
  assert.match(
    earlierSource,
    /els\.timeline\.scrollTop = els\.timeline\.scrollHeight - offset/,
    "the compensation must be the new height minus the captured offset",
  )
})

test("with no oldest cursor there is no page to ask for", async () => {
  for (const oldest of [0, null]) {
    const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 }, state: { oldest } })
    await earlier.loadEarlier()
    assert.deepEqual(earlier.paths, [], `oldest=${oldest} must not hit the server`)
    assert.deepEqual(earlier.calls, [], `oldest=${oldest} must not paint anything`)
    assert.equal(earlier.els.timeline.scrollTop, 1200, `oldest=${oldest} must not move the scrollbar`)
    assert.equal(earlier.els.loadWrap.hidden, true, `oldest=${oldest} keeps the control hidden`)
    assert.equal(earlier.state.loadingEarlier, false, `oldest=${oldest} must not latch the loading flag`)
  }
})

test("a second click while the first page is flying asks the server only once", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 }, state: { oldest: 41 } })
  let release: (value: unknown) => void = () => {}
  earlier.server.answer = () =>
    new Promise<unknown>((resolve) => {
      release = resolve
    })
  const first = earlier.loadEarlier()
  const second = earlier.loadEarlier()
  const flying = earlier.skeleton() as { className: string; removed: boolean; children: { className: string }[] }
  assert.equal(flying.className, "load-earlier-pending", "a skeleton row is mounted above the button while the page flies")
  assert.equal(flying.children[0]?.className, "skeleton-lines", "the mounted row reuses the skeleton bars")
  assert.equal(flying.removed, false, "the skeleton stays until the page lands")
  assert.equal(earlier.paths.length, 1, "the page in flight blocks a second request")
  assert.equal(earlier.state.loadingEarlier, true, "the flag is on for the whole flight")
  assert.equal(earlier.els.loadBtn.textContent, "加载中…", "the control says the page is on its way")
  assert.equal(earlier.els.loadBtn.disabled, true, "and it cannot be pressed again")
  assert.equal(earlier.els.loadBtn.attributes["aria-busy"], "true", "the busy state is announced")
  assert.equal(earlier.els.loadBtn.classes.has("is-busy"), true, "the busy state is painted")
  assert.equal(earlier.els.loadWrap.hidden, false, "a page in flight keeps the control on screen")
  release({ total: 90, events: [{ id: 1 }] })
  await Promise.all([first, second])
  assert.equal(earlier.paths.length, 1, "still one request once the page landed")
  assert.deepEqual(earlier.calls.filter((call) => call.startsWith("prepend:")), ["prepend:1"], "one page, not two")
  assert.equal(earlier.els.loadBtn.textContent, "加载更早", "the label comes back")
  assert.equal(earlier.els.loadBtn.disabled, false, "so does the press")
  assert.equal(flying.removed, true, "the skeleton is removed once the page lands")
})

test("a page with nothing older ends the walk and leaves the end line", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 } })
  earlier.server.answer = async () => ({ total: 41, events: [] })
  await earlier.loadEarlier()
  assert.deepEqual(earlier.paths, ["/events?before=41&tail=100&view=conversation"])
  assert.deepEqual(earlier.calls.filter((call) => call.startsWith("prepend:")), [], "an empty page inserts nothing")
  assert.equal(earlier.state.exhausted, true, "the walk is over")
  assert.equal(earlier.els.timeline.scrollTop, 1200, "an empty page must not move the reader")
  assert.equal(earlier.els.loadWrap.hidden, true, "the end line waits at the top, not under the reader's eyes")
  earlier.els.timeline.scrollTop = 0
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "the wrap stays on screen at the top")
  assert.equal(earlier.els.loadBtn.hidden, true, "the button gives way to the end line")
  assert.equal(earlier.els.loadEnd.hidden, false, "已经是最早的记录 is the visible end of the walk")
})

test("a server that hands back the same cursor ends the walk instead of looping", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 } })
  earlier.server.movesCursor = false
  await earlier.loadEarlier()
  assert.deepEqual(earlier.calls.filter((call) => call.startsWith("prepend:")), ["prepend:1"], "the page was painted")
  assert.equal(earlier.state.oldest, 41, "the rows came back without moving the cursor")
  assert.equal(earlier.state.exhausted, true, "a cursor standing still is the signal the log ends here")
  assert.equal(earlier.els.loadWrap.hidden, true, "the end line is up top with the control")
  earlier.els.timeline.scrollTop = 0
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "so the end line takes the wrap at the top")
  assert.equal(earlier.els.loadBtn.hidden, true)
  assert.equal(earlier.els.loadEnd.hidden, false)
})

test("a failed page keeps the reader where they were and says so", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 } })
  earlier.server.answer = async () => {
    throw new Error("网络断了")
  }
  await earlier.loadEarlier()
  assert.deepEqual(earlier.toasts, ["加载更早的消息失败：网络断了"], "the failure is spoken, not swallowed")
  assert.deepEqual(earlier.calls.filter((call) => call.startsWith("prepend:")), [], "nothing was inserted")
  assert.equal(earlier.els.timeline.scrollTop, 1200, "a failed page must not move the reader")
  assert.equal(earlier.state.exhausted, false, "a failure is not the end of the log")
  assert.equal(earlier.state.loadingEarlier, false, "the flag is released on the failure path too")
  assert.equal(earlier.els.loadBtn.textContent, "加载更早", "the control is usable again")
  assert.equal(earlier.els.loadBtn.disabled, false)
  assert.equal(earlier.els.loadWrap.hidden, true, "the failed control waits at the top where it belongs")
  earlier.els.timeline.scrollTop = 0
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "the reader may try again once they are back at the top")
  assert.equal(earlier.els.loadBtn.hidden, false)
  assert.equal(earlier.els.loadEnd.hidden, true, "a failure is not dressed as the end of the log")
  const failed = earlier.skeleton() as { removed: boolean }
  assert.equal(failed.removed, true, "the skeleton leaves on the failure path too")
  assert.equal(earlier.calls.filter((call) => call === "updateHead").length, 1, "the header is refreshed once, on the way out")
})

test("a landed page leaves the button offered so the walk can page again", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 } })
  await earlier.loadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, true, "the control is above the reader until they climb back")
  earlier.els.timeline.scrollTop = 0
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadBtn.hidden, false)
  await earlier.loadEarlier()
  assert.deepEqual(earlier.paths, [
    "/events?before=41&tail=100&view=conversation",
    "/events?before=40&tail=100&view=conversation",
  ], "the second click asks before the new oldest cursor")
  assert.equal(earlier.state.exhausted, false)
})

test("the control only shows when the reader is parked at the top of the log", () => {
  assert.equal(NEAR_TOP_PX, 80, "the near-top band is one message line deep")
  const bands: Array<[number, boolean]> = [[0, false], [NEAR_TOP_PX - 1, false], [NEAR_TOP_PX, false], [NEAR_TOP_PX + 1, true], [1200, true]]
  for (const [scrollTop, hidden] of bands) {
    const earlier = earlierHarness({ timeline: { scrollTop, scrollHeight: 9000 } })
    earlier.updateLoadEarlier()
    assert.equal(earlier.els.loadWrap.hidden, hidden, `scrollTop=${scrollTop} decides whether the control is offered`)
    assert.equal(earlier.els.loadEnd.hidden, true, `scrollTop=${scrollTop} must not dress a walk that can continue as finished`)
  }
})

test("the end of the walk is announced at the top and nowhere else", () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 600, scrollHeight: 9000 }, state: { exhausted: true, oldest: 0 } })
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, true, "far from the top the end line stays above the viewport and out of the wrap")
  assert.equal(earlier.els.loadEnd.hidden, true, "and it is not painted inside a hidden wrap")
  earlier.els.timeline.scrollTop = 0
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "parked at the top the reader learns the walk is over")
  assert.equal(earlier.els.loadBtn.hidden, true, "and the button is not offered any more")
  assert.equal(earlier.els.loadEnd.hidden, false)
})

test("a timeline that fits on one screen is at the top by definition", () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641 } })
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "nothing can scroll, so the top of the log is on screen")
  assert.equal(earlier.els.loadBtn.hidden, false, "and the control stays pressable")
})

test("a page in flight keeps the control on screen wherever the reader is", () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 2400, scrollHeight: 9000 }, state: { loadingEarlier: true } })
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "a page in flight has to be able to say it is loading")
  assert.equal(earlier.els.loadBtn.textContent, "加载中…", "and it says exactly that")
  assert.equal(earlier.els.loadBtn.disabled, true, "the press stays locked while it flies")
  assert.equal(earlier.els.loadEnd.hidden, true, "a running walk never reads as finished")
})

test("scrolling re-evaluates the control once per frame, not once per event", () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 0, scrollHeight: 9000 } })
  const [listener] = earlier.listeners
  assert.ok(listener, "the timeline must carry a scroll listener for the control")
  assert.equal(listener.type, "scroll", "the control watches the timeline it sits in")
  assert.deepEqual(listener.options, { passive: true }, "the listener may not hold up the scroll")
  earlier.updateLoadEarlier()
  assert.equal(earlier.els.loadWrap.hidden, false, "the reader starts at the top, so the control shows")
  earlier.els.timeline.scrollTop = 900
  earlier.scroll()
  earlier.scroll()
  earlier.scroll()
  assert.equal(earlier.frames.size, 1, "three scroll events share one queued frame")
  assert.equal(earlier.els.loadWrap.hidden, false, "nothing is decided until the frame runs")
  earlier.flushFrames()
  assert.equal(earlier.els.loadWrap.hidden, true, "the frame reads the scroll position and hides the control")
  assert.equal(earlier.frames.size, 0, "the single-flight slot clears after the frame")
  earlier.els.timeline.scrollTop = 0
  earlier.scroll()
  earlier.flushFrames()
  assert.equal(earlier.els.loadWrap.hidden, false, "scrolling back to the top brings the control back")
})

test("the control rides in the flow instead of sticking to the top of the timeline", () => {
  const rule = /\.load-earlier \{([^}]*)\}/.exec(styles)
  assert.ok(rule, "styles.css is missing the .load-earlier rule")
  const body = String(rule[1])
  assert.doesNotMatch(body, /position:\s*sticky/, "a sticky control pins itself to the viewport at every scroll position")
  assert.doesNotMatch(body, /(^|[\s;])top:\s*0/, "a top offset only means something once the rule is positioned")
})
