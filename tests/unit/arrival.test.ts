import assert from "node:assert/strict"
import { test } from "node:test"
import type { ArrivingNode } from "../../src/web/public/arrival.js"
import { landingArrivals, proseArrive, rowBlocks } from "../../src/web/public/arrival.js"
import { createPartialHold } from "../../src/web/public/partial-hold.js"

type Handler = (event: unknown) => void

interface FakeBlock {
  attrs: Map<string, string>
  listeners: Array<[string, Handler]>
  setAttribute: (name: string, value: string) => void
  removeAttribute: (name: string) => void
  addEventListener: (type: string, handler: Handler) => void
  removeEventListener: (type: string, handler: Handler) => void
}

function fakeBlock(): FakeBlock {
  const attrs = new Map<string, string>()
  const listeners: Array<[string, Handler]> = []
  return {
    attrs,
    listeners,
    setAttribute: (name, value) => {
      attrs.set(name, value)
    },
    removeAttribute: (name) => {
      attrs.delete(name)
    },
    addEventListener: (type, handler) => {
      listeners.push([type, handler])
    },
    removeEventListener: (type, handler) => {
      const at = listeners.findIndex(([kind, held]) => kind === type && held === handler)
      if (at >= 0) listeners.splice(at, 1)
    },
  }
}

function animationEnd(target: unknown, currentTarget: unknown): { type: string; target: unknown; currentTarget: unknown } {
  return { type: "animationend", target, currentTarget }
}

interface FakeRow {
  el: { dataset: Record<string, string>; querySelector: (selector: string) => { children: unknown[] } | null }
}

function record(type: string, blocks: unknown[]): FakeRow {
  const body = { children: blocks }
  return { el: { dataset: { type }, querySelector: (selector: string) => (selector === ":scope > .row-body" ? body : null) } }
}

test("an arriving block wears the fresh mark until its own animation ends", () => {
  const block = fakeBlock()
  const child = fakeBlock()
  proseArrive([block])
  assert.equal(block.attrs.get("data-fresh"), "")
  assert.equal(block.listeners.length, 1)

  block.listeners[0][1](animationEnd(child, block))
  assert.equal(block.attrs.has("data-fresh"), true, "a child's animation ending is not the block's arrival")

  block.listeners[0][1](animationEnd(block, block))
  assert.equal(block.attrs.has("data-fresh"), false, "the mark comes off on the block's own animation end")
  assert.equal(block.listeners.length, 0, "and the listener goes with it")
})

function withReducedMotion(reduced: boolean, run: () => void): void {
  const globe = globalThis as { window?: unknown }
  const before = globe.window
  globe.window = { matchMedia: () => ({ matches: reduced }) }
  try {
    run()
  } finally {
    if (before === undefined) delete globe.window
    else globe.window = before
  }
}

test("a reader who asked for less motion gets no arrival mark at all", () => {
  const block = fakeBlock()
  withReducedMotion(true, () => proseArrive([block]))
  assert.deepEqual([...block.attrs], [])
  assert.deepEqual(block.listeners, [])
})

test("a node that cannot carry attributes is left alone", () => {
  proseArrive([null, undefined, {}, fakeBlock()])
  const block = fakeBlock()
  proseArrive([block])
  assert.equal(block.attrs.get("data-fresh"), "")
})

test("user rows always arrive and a reply arrives only when it was never streamed", () => {
  const user = fakeBlock()
  const reply = fakeBlock()
  const tool = fakeBlock()
  const records = [record("user_message", [user]), record("assistant_message", [reply]), record("tool_call", [tool])]
  assert.deepEqual(landingArrivals(records, false), [user, reply])
  assert.deepEqual(landingArrivals(records, true), [user], "a reply that was already on screen as a bubble is not an arrival")
})

test("a batch too large to read as arrivals carries no mark", () => {
  const records = Array.from({ length: 7 }, () => record("user_message", [fakeBlock()]))
  assert.deepEqual(landingArrivals(records, false), [])
  assert.equal(landingArrivals(records.slice(0, 6), false).length, 6)
})

test("the blocks of a row are its own body's children, never a nested one", () => {
  const block = fakeBlock()
  assert.deepEqual(rowBlocks(record("user_message", [block]).el as ArrivingNode), [block])
  assert.deepEqual(rowBlocks({}), [])
  assert.deepEqual(rowBlocks(null), [])
})

test("the hold keeps the answer it had, remembers whose it was, and shows it whole once", () => {
  let text = "half an answer"
  let shown = 0
  const hold = createPartialHold({
    text: () => text,
    showAll: () => {
      shown += 1
    },
    key: () => "turn-1",
  })
  assert.equal(hold.text(), "")
  hold.hold()
  assert.equal(hold.text(), "half an answer")
  assert.equal(hold.key(), "turn-1")
  assert.equal(shown, 1)
  text = ""
  hold.hold()
  assert.equal(hold.text(), "half an answer", "a second hold does not re-read what the turn no longer has")
  assert.equal(shown, 1)
})

test("the answer of an earlier turn is not released by a later turn's text, only cleared by it", () => {
  const hold = createPartialHold({ text: () => "first answer", showAll: () => {}, key: () => "turn-1" })
  hold.hold()
  assert.equal(hold.release("turn-2"), false, "a delta of another turn must not adopt the held bubble")
  assert.equal(hold.text(), "first answer")
  assert.equal(hold.release("turn-1"), true, "a retry of the same turn reuses the bubble")
  assert.equal(hold.text(), "")
})

test("a release without a turn lets go of whatever is held", () => {
  const hold = createPartialHold({ text: () => "first answer", showAll: () => {}, key: () => "turn-1" })
  hold.hold()
  assert.equal(hold.release(), true)
  assert.equal(hold.text(), "")
  assert.equal(hold.release("turn-9"), true, "nothing held is nothing to keep")
})

test("a hold with nothing on screen shows nothing", () => {
  let shown = 0
  const hold = createPartialHold({ text: () => "", showAll: () => {
    shown += 1
  }, key: () => "" })
  hold.hold()
  assert.equal(hold.text(), "")
  assert.equal(shown, 0)
})
