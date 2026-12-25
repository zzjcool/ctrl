import assert from "node:assert/strict"
import { test } from "node:test"
import { appSources, moduleSlice } from "./app-source.ts"

const appJs = appSources()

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

function guardedCondition(source: string, call: string): string {
  const callAt = source.indexOf(call)
  assert.ok(callAt >= 0, `the branch is missing ${call}`)
  const ifAt = source.lastIndexOf("if (", callAt)
  assert.ok(ifAt >= 0, `${call} must sit inside an if branch`)
  let depth = 0
  for (let index = ifAt + 3; index < source.length; index += 1) {
    const char = source[index]
    if (char === "(") depth += 1
    if (char === ")") {
      depth -= 1
      if (depth === 0) return source.slice(ifAt, index + 1)
    }
  }
  assert.fail(`${call} has an unbalanced condition`)
}

const noteSource = sliceFrom("function noteTimelineScroll", "function watchTimelineGrowth")
const scrollerSource = moduleSlice("scroll.js", "let stickObserver", "\nexport {")
const constantsSource = ["RESTICK_GAP_PX", "STICK_SLACK_PX"].map(constantOf).join("\n")

type Timeline = { scrollTop: number; scrollHeight: number; clientHeight: number }

type Scroller = {
  els: { timeline: Timeline; rows: { appendChild: (node: unknown) => void } }
  state: { stickToBottom: boolean; lastTimelineScrollTop: number; pendingNewCount: number }
  frames: Map<number, () => void>
  noteTimelineScroll: () => void
  scheduleStickToBottom: () => void
  flushFrames: () => void
  grow: (height: number) => void
}

function harness(options: { timeline: Partial<Timeline>; state?: { stickToBottom?: boolean; lastTimelineScrollTop?: number; pendingNewCount?: number } }): Scroller {
  const frames = new Map<number, () => void>()
  const observers: Array<() => void> = []
  let nextId = 1

  class Observer {
    callback: () => void
    constructor(callback: () => void) {
      this.callback = callback
      observers.push(() => callback())
    }
    observe() {}
    disconnect() {}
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
    setInterval: () => {
      nextId += 1
      return nextId
    },
    clearInterval: () => {},
  }

  const els = {
    timeline: { scrollTop: 0, scrollHeight: 641, clientHeight: 641, ...options.timeline },
    rows: { appendChild: (_node: unknown) => {} },
  }
  const state = {
    stickToBottom: options.state?.stickToBottom ?? true,
    lastTimelineScrollTop: options.state?.lastTimelineScrollTop ?? els.timeline.scrollTop,
    pendingNewCount: options.state?.pendingNewCount ?? 0,
    rows: [],
    jumpPillFrame: 0,
    pillAnchorTop: null,
  }

  const body = [
    constantsSource,
    scrollerSource,
    "booting = false",
    "return { noteTimelineScroll, scheduleStickToBottom, watchTimelineGrowth, stopStickToBottom }",
  ].join("\n")
  const factory = new Function("els", "state", "window", "ResizeObserver", body) as (
    els: object,
    state: object,
    window: object,
    ResizeObserver: unknown,
  ) => { noteTimelineScroll: () => void; scheduleStickToBottom: () => void; watchTimelineGrowth: () => void }

  const api = factory(els, state, fakeWindow, Observer)
  api.watchTimelineGrowth()

  const flushFrames = () => {
    for (let guard = 0; guard < 10 && frames.size > 0; guard += 1) {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback()
    }
  }

  return {
    els,
    state,
    frames,
    noteTimelineScroll: api.noteTimelineScroll,
    scheduleStickToBottom: api.scheduleStickToBottom,
    flushFrames,
    grow: (height: number) => {
      els.timeline.scrollHeight = height
      for (const fire of observers) fire()
    },
  }
}

test("the stick latch reads the gap, never a shrinking scrollTop", () => {
  assert.match(noteSource, /const gap = timelineGap\(\)/, "noteTimelineScroll must measure the distance to the bottom once")

  const detach = guardedCondition(noteSource, "stopStickToBottom()")
  assert.match(detach, /gap > STICK_SLACK_PX/, "detaching must be driven by the gap opening past the slack")
  assert.match(detach, /delta < 0/, "a scroll that did not move up must never detach the reader on its own")

  const rearm = guardedCondition(noteSource, "state.stickToBottom = true")
  assert.match(rearm, /gap <= RESTICK_GAP_PX/, "re-arming must only happen back at the bottom")
  assert.match(rearm, /delta > 0/, "a scroll that did not move down must never re-arm the stick")

  assert.equal(/upwardDrift/.test(appJs), false, "the accumulated drift counter must be gone, not merely unused")
  assert.equal(/STICK_UP_PX/.test(appJs), false, "the 2px scrollTop-delta constant must be gone, not merely unused")
})

test("the slack constant is declared once, near the other timeline constants, and stays inside the tolerated band", () => {
  const declaration = /^const STICK_SLACK_PX = (\d+)$/m.exec(appJs)
  assert.ok(declaration, "STICK_SLACK_PX must be a plain numeric constant on its own line")
  const slack = Number(declaration[1])
  assert.ok(slack >= 24 && slack <= 48, `a ${slack}px slack is outside the 24..48px band that tolerates streaming jitter`)
  assert.ok(Number(/^const RESTICK_GAP_PX = (\d+)$/m.exec(appJs)?.[1]) < slack, "re-arming must be tighter than detaching")

  const uses = [...appJs.matchAll(/STICK_SLACK_PX/g)].length
  assert.equal(uses, 2, "the constant is declared once and read once by the latch")
})

test("trimming the oldest rows above a stuck reader keeps the stick and the next growth is still followed", () => {
  const scroller = harness({
    timeline: { scrollTop: 8359, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true },
  })

  scroller.els.timeline.scrollHeight = 8700
  scroller.els.timeline.scrollTop = 8059
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "a 300px shrink that leaves the reader at the bottom must not detach them")
  assert.equal(scroller.els.timeline.scrollHeight - scroller.els.timeline.clientHeight - scroller.els.timeline.scrollTop, 0)

  scroller.grow(9600)
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 9600, "the surviving latch follows the next row that lands")
})

test("clearing a pending row below the fold keeps the stick", () => {
  const scroller = harness({
    timeline: { scrollTop: 8359, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true },
  })

  scroller.els.timeline.scrollHeight = 8880
  scroller.els.timeline.scrollTop = 8239
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "the browser clamping scrollTop down must not be read as a swipe up")
})

test("new rows landing below the fold open the gap without detaching the reader", () => {
  const scroller = harness({
    timeline: { scrollTop: 8359, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: true },
  })

  scroller.els.timeline.scrollHeight = 9600
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "a gap opened by our own rows is not a reader who left the bottom")

  scroller.els.timeline.scrollTop = 8369
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "a downward nudge inside the streamed tail keeps the stick")

  scroller.grow(10200)
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 10200, "the reader keeps landing on the newest row")
})

test("a reader up the log stays detached through every non-user shrink and is never re-armed by one", () => {
  const scroller = harness({
    timeline: { scrollTop: 1000, scrollHeight: 9000, clientHeight: 641 },
    state: { stickToBottom: false },
  })

  scroller.els.timeline.scrollTop = 700
  scroller.els.timeline.scrollHeight = 8700
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "an anchored trim keeps the reader detached")

  scroller.els.timeline.scrollTop = 640
  scroller.els.timeline.scrollHeight = 8300
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "a second trim must not sneak the latch back on")

  scroller.grow(9600)
  scroller.scheduleStickToBottom()
  assert.equal(scroller.frames.size, 0, "a detached reader must never queue a stick frame")
  scroller.flushFrames()
  assert.equal(scroller.els.timeline.scrollTop, 640, "the reader keeps the position they scrolled to")

  scroller.els.timeline.scrollTop = 940
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, false, "a downward nudge with a 7099px gap is nowhere near the bottom")

  scroller.els.timeline.scrollTop = 9659
  scroller.noteTimelineScroll()
  scroller.flushFrames()
  assert.equal(scroller.state.stickToBottom, true, "landing on the very bottom is the only way back in")
})
