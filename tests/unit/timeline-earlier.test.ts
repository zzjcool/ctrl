import assert from "node:assert/strict"
import { test } from "node:test"
import { appSources } from "./app-source.ts"

const appJs = appSources()

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `the web modules are missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `the web modules are missing ${until} after ${marker}`)
  return appJs.slice(start, end).replace(/^export /gm, "")
}

const earlierSource = sliceFrom("async function loadEarlier()", "export function separator")
const loadEarlierButtonSource = sliceFrom("export function updateLoadEarlier", "export function trimTimeline")

const PAGE_HEIGHT = 400

type Timeline = { scrollTop: number; scrollHeight: number; clientHeight: number; insertBefore?: (node: unknown, ref: unknown) => unknown }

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
  loadEarlier: () => Promise<void>; skeleton: () => unknown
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

function earlierHarness(options: { timeline?: Partial<Timeline>; state?: Partial<EarlierState> }): Earlier {
  const timeline: Timeline = { scrollTop: 0, scrollHeight: 641, clientHeight: 641, ...(options.timeline || {}) }
  const loadWrap = { hidden: true }; const loadEnd = { hidden: true }
  const loadBtn = button()
  const els = { timeline, loadWrap, loadBtn, loadEnd }
  const state: EarlierState = {
    oldest: 41,
    exhausted: false,
    loadingEarlier: false,
    loaded: true,
    eventCount: 12,
    ...(options.state || {}),
  }
  const calls: string[] = []
  let insertedSkeleton: unknown = null
  Object.assign(timeline, { insertBefore: (node: unknown) => { insertedSkeleton = node; return node } })
  const toasts: string[] = []
  const paths: string[] = []
  const server: Server = {
    answer: async () => ({ total: 90, events: [{ id: 1 }] }),
    pageHeight: PAGE_HEIGHT,
    movesCursor: true,
  }
  const request = (path: string) => {
    paths.push(path)
    return server.answer(path)
  }
  const numberOf = (value: unknown) => (typeof value === "number" ? value : null)
  const prependEvents = (events: unknown[]) => {
    calls.push(`prepend:${events.length}`)
    if (!events.length) return
    timeline.scrollHeight += server.pageHeight
    if (!server.movesCursor) return
    state.oldest = Math.max(0, (state.oldest ?? 0) - events.length)
  }
  const toast = (message: string) => toasts.push(message)
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const setBusy = (target: Button, busy: boolean) => {
    const on = busy === true
    target.disabled = on
    target.classList.toggle("is-busy", on)
    target.setAttribute("aria-busy", on ? "true" : "false")
  }
  const updateHead = () => calls.push("updateHead")
  const fakeEl = (tagName: string, className: string) => { const node = { tagName, className, children: [] as unknown[], removed: false, appendChild(child: unknown) { node.children.push(child) }, remove() { node.removed = true } }; return node }
  const el = (tagName: string, className: string) => fakeEl(tagName, className)
  const skeletonBox = () => fakeEl("div", "skeleton-lines")
  const body = [earlierSource, loadEarlierButtonSource, "return { loadEarlier }"].join("\n")
  const factory = new Function(
    "els",
    "state",
    "api",
    "numberOf",
    "prependEvents",
    "toast",
    "messageOf",
    "setBusy",
    "TAIL",
    "updateHead", "el", "skeletonBox",
    body,
  ) as (
    els: Earlier["els"],
    state: EarlierState,
    api: (path: string) => Promise<unknown>,
    numberOf: (value: unknown) => number | null,
    prependEvents: (events: unknown[]) => void,
    toast: (message: string) => void,
    messageOf: (error: unknown) => string,
    setBusy: (target: Button, busy: boolean) => void,
    tail: number,
    updateHead: () => void, el: unknown, skeletonBox: unknown,
  ) => { loadEarlier: () => Promise<void> }

  const painted = factory(els, state, request, numberOf, prependEvents, toast, messageOf, setBusy, 100, updateHead, el, skeletonBox)
  return { els, state, calls, toasts, paths, server, loadEarlier: () => painted.loadEarlier(), skeleton: () => insertedSkeleton }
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
  assert.equal(earlier.els.loadWrap.hidden, false, "there is still older history, so the control stays offered")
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
  assert.equal(earlier.els.loadWrap.hidden, false, "the wrap stays on screen")
  assert.equal(earlier.els.loadBtn.hidden, true, "the button gives way to the end line")
  assert.equal(earlier.els.loadEnd.hidden, false, "已经是最早的记录 is the visible end of the walk")
  assert.equal(earlier.els.timeline.scrollTop, 1200, "an empty page must not move the reader")
})

test("a server that hands back the same cursor ends the walk instead of looping", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 } })
  earlier.server.movesCursor = false
  await earlier.loadEarlier()
  assert.deepEqual(earlier.calls.filter((call) => call.startsWith("prepend:")), ["prepend:1"], "the page was painted")
  assert.equal(earlier.state.oldest, 41, "the rows came back without moving the cursor")
  assert.equal(earlier.state.exhausted, true, "a cursor standing still is the signal the log ends here")
  assert.equal(earlier.els.loadWrap.hidden, false, "so the end line takes the wrap")
  assert.equal(earlier.els.loadBtn.hidden, true)
  assert.equal(earlier.els.loadEnd.hidden, false)
})

test("a failed page keeps the reader where they were and says so", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 } })
  earlier.server.answer = async () => {
    throw new Error("网络断了")
  }
  await earlier.loadEarlier()
  assert.deepEqual(earlier.toasts, ["加载更早失败：网络断了"], "the failure is spoken, not swallowed")
  assert.deepEqual(earlier.calls.filter((call) => call.startsWith("prepend:")), [], "nothing was inserted")
  assert.equal(earlier.els.timeline.scrollTop, 1200, "a failed page must not move the reader")
  assert.equal(earlier.state.exhausted, false, "a failure is not the end of the log")
  assert.equal(earlier.state.loadingEarlier, false, "the flag is released on the failure path too")
  assert.equal(earlier.els.loadBtn.textContent, "加载更早", "the control is usable again")
  assert.equal(earlier.els.loadBtn.disabled, false)
  assert.equal(earlier.els.loadWrap.hidden, false, "the reader may try again")
  assert.equal(earlier.els.loadBtn.hidden, false)
  assert.equal(earlier.els.loadEnd.hidden, true, "a failure is not dressed as the end of the log")
  const failed = earlier.skeleton() as { removed: boolean }
  assert.equal(failed.removed, true, "the skeleton leaves on the failure path too")
  assert.equal(earlier.calls.filter((call) => call === "updateHead").length, 1, "the header is refreshed once, on the way out")
})

test("a landed page leaves the button offered so the walk can page again", async () => {
  const earlier = earlierHarness({ timeline: { scrollTop: 1200, scrollHeight: 9000 } })
  await earlier.loadEarlier()
  assert.equal(earlier.els.loadBtn.hidden, false)
  await earlier.loadEarlier()
  assert.deepEqual(earlier.paths, [
    "/events?before=41&tail=100&view=conversation",
    "/events?before=40&tail=100&view=conversation",
  ], "the second click asks before the new oldest cursor")
  assert.equal(earlier.state.exhausted, false)
})
