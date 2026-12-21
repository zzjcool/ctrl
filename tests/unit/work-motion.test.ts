import assert from "node:assert/strict"
import { test } from "node:test"
import { fakeElement, loadApp, resetTimers, tick, type FakeElement } from "./app-module.ts"

await loadApp()

const motion = (await import(new URL("../../src/web/public/work-motion.js", import.meta.url).href)) as Record<string, any>
const sync = (await import(new URL("../../src/web/public/focus-sync.js", import.meta.url).href)) as Record<string, any>
const scope = globalThis as unknown as Record<string, any>
const reduced = scope.window.matchMedia("(prefers-reduced-motion: reduce)") as { matches: boolean }

type Call = { frames: Array<Record<string, string>>; options: Record<string, unknown>; cancel: number }

function spyAnimate(node: FakeElement): Call[] {
  const calls: Call[] = []
  node.animate = ((frames: Array<Record<string, string>>, options: Record<string, unknown>) => {
    const record: Call = { frames, options, cancel: 0 }
    calls.push(record)
    return {
      finished: Promise.resolve(),
      cancel: () => {
        record.cancel += 1
      },
    }
  }) as unknown as FakeElement["animate"]
  return calls
}

function rect(top: number): { left: number; top: number; width: number; height: number; right: number; bottom: number } {
  return { left: 8, top, width: 300, height: 80, right: 308, bottom: top + 80 }
}

function row(key: string, top: number, className = "focus-item"): FakeElement {
  const node = fakeElement(`row-${key}`, "li")
  node.className = className
  node.dataset.focusId = key
  node.dataset.id = key
  node.isConnected = true
  node.getBoundingClientRect = () => rect(top)
  return node
}

function candidate(key: string, className = "focus-item"): FakeElement {
  const node = fakeElement(`candidate-${key}`, "li")
  node.className = className
  node.dataset.focusId = key
  node.dataset.id = key
  return node
}

function listOf(...rows: FakeElement[]): FakeElement {
  const list = fakeElement("list", "ul")
  list.hidden = false
  for (const item of rows) {
    list.appendChild(item)
  }
  return list
}

test("detail, back and page enters use the approved direction, blur, opacity and tokens", () => {
  const node = fakeElement("panel", "div")
  const calls = spyAnimate(node)
  motion.playWorkEnter(node, "detail")
  motion.playWorkEnter(node, "back")
  motion.playWorkEnter(node, "page")
  motion.playWorkEnter(node, "page-soft")
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[0]?.frames[0], { opacity: "0.12", transform: "translate(8px, 0px)", filter: "blur(3px)" })
  assert.deepEqual(calls[0]?.frames[1], { opacity: "1", transform: "none", filter: "blur(0px)" })
  assert.equal(calls[0]?.options.duration, 220)
  assert.equal(calls[0]?.options.fill, "backwards")
  assert.match(String(calls[0]?.options.easing), /cubic-bezier/u)
  assert.equal(calls[1]?.frames[0]?.transform, "translate(-8px, 0px)")
  assert.equal(calls[2]?.frames[0]?.transform, "translate(0px, 6px)")
  assert.equal(calls[3]?.frames[0]?.opacity, "1")
  assert.equal(calls[3]?.frames[0]?.transform, "translateY(6px)")
  assert.equal(calls[3]?.frames[0]?.filter, "blur(0px)")
  assert.equal(calls[0]?.cancel, 1, "a second enter cancels the first flight")

  const quiet = fakeElement("quiet", "div")
  const quietCalls = spyAnimate(quiet)
  reduced.matches = true
  try {
    assert.equal(motion.playWorkEnter(quiet, "detail"), null)
  } finally {
    reduced.matches = false
  }
  assert.equal(quietCalls.length, 0)
})

test("row exit keeps the row in flow, animates fade/rise/blur then collapses with FLIP", () => {
  resetTimers()
  const first = row("exit-a", 100)
  const second = row("exit-b", 200)
  const list = listOf(first, second)
  const candidateB = candidate("exit-b")
  second.getBoundingClientRect = () => rect(first.parentElement === null ? 100 : 200)
  const secondCalls = spyAnimate(second)
  const firstCalls = spyAnimate(first)
  sync.syncFocusList(list, [candidateB], { hidden: false })
  assert.equal(first.dataset.exiting, "1", "the exiting row is marked")
  assert.equal(list.children.length, 2, "the exiting row keeps its place during the exit")
  assert.equal(firstCalls.length, 1)
  assert.deepEqual(firstCalls[0]?.frames[0], { opacity: "1", transform: "translateY(0px)", filter: "blur(0px)" })
  assert.deepEqual(firstCalls[0]?.frames[1], { opacity: "0", transform: "translateY(-4px)", filter: "blur(2px)" })
  assert.equal(firstCalls[0]?.options.duration, 120)
  assert.equal(firstCalls[0]?.options.fill, "forwards")

  tick(120)
  assert.deepEqual(list.children, [second], "the exited row is removed after the exit motion")
  assert.equal(first.parentElement, null)
  assert.equal(secondCalls.length, 1, "remaining rows fly to their collapsed positions")
  assert.equal(secondCalls[0]?.frames[0]?.transform, "translate(0px, 100px)")
  assert.equal(secondCalls[0]?.frames[1]?.transform, "none")
  assert.equal(secondCalls[0]?.options.duration, 220)
})

test("an emptied list stays visible through the last row exit and then hides", () => {
  resetTimers()
  const only = row("exit-last", 100)
  spyAnimate(only)
  const list = listOf(only)
  sync.syncFocusList(list, [], { hidden: true })
  assert.equal(list.hidden, false, "the outgoing row is still painted")
  assert.equal(only.dataset.exiting, "1")
  tick(120)
  assert.equal(list.children.length, 0)
  assert.equal(list.hidden, true, "the list hides once the exit settles")
})

test("a row moving to another list cancels its exit instead of fading out", () => {
  resetTimers()
  const moved = row("move-row", 100)
  const calls = spyAnimate(moved)
  const runList = listOf(moved)
  const unreadList = listOf()
  sync.syncFocusList(runList, [], { hidden: false })
  assert.equal(moved.dataset.exiting, "1")
  const next = candidate("move-row")
  next.className = "focus-item focus-unread-row"
  sync.syncFocusList(unreadList, [next], { hidden: false })
  assert.equal(runList.children.length, 0)
  assert.deepEqual(unreadList.children, [moved], "the destination list reuses the live node")
  assert.equal(moved.dataset.exiting, undefined, "the exit marker is cleared before moving")
  assert.equal(calls[0]?.cancel, 1, "the exit animation is cancelled before paint")
  assert.equal(calls.some((call) => String(call.frames[0]?.opacity ?? "") === "1" && String(call.frames[1]?.opacity ?? "") === "0" && call !== calls[0]), false)
})

test("reduced motion skips row exit and removes the row at once", () => {
  resetTimers()
  const only = row("exit-quiet", 100)
  const calls = spyAnimate(only)
  const list = listOf(only)
  reduced.matches = true
  try {
    sync.syncFocusList(list, [], { hidden: true })
  } finally {
    reduced.matches = false
  }
  assert.equal(calls.length, 0)
  assert.equal(list.children.length, 0)
  assert.equal(list.hidden, true)
})

test("new rows after an exit enter with stagger instead of appearing hard", () => {
  resetTimers()
  const leaving = row("exit-gap", 100)
  spyAnimate(leaving)
  const list = listOf(leaving)
  const entered = Array.from({ length: 5 }, (_, index) => candidate(`enter-${index}`))
  for (const node of entered) {
    node.getBoundingClientRect = () => rect(100)
  }
  const entryCalls = entered.map((node) => spyAnimate(node))
  sync.syncFocusList(list, entered, { hidden: false })
  tick(120)
  assert.equal(list.children.length, 5)
  assert.deepEqual(entryCalls.map((calls) => calls[0]?.options.delay), [0, 40, 80, 120, 0])
  assert.equal(entryCalls[0]?.[0]?.frames[0]?.opacity, "0")
  assert.equal(entryCalls[0]?.[0]?.frames[0]?.filter, "blur(2px)")
})
