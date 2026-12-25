import assert from "node:assert/strict"
import { test } from "node:test"
import { BUS_TOPICS, EventBus, isBusTopic } from "../../src/server/event-bus.ts"
import type { BusFrame } from "../../src/server/event-bus.ts"

test("a subscriber sees only the frames it was subscribed for", () => {
  const bus = new EventBus()
  const seen: BusFrame[] = []
  bus.subscribe((frame) => seen.push(frame))
  bus.publish("turn.delta", { text: "hi" })
  bus.publish("job.update", { id: "j1" })
  assert.deepEqual(
    seen.map((frame) => frame.topic),
    ["turn.delta", "job.update"],
  )
  assert.equal((seen[0]?.data as { text?: string }).text, "hi")
  assert.equal(typeof seen[0]?.at, "string")
})

test("unsubscribing twice is safe and drops the listener exactly once", () => {
  const bus = new EventBus()
  let calls = 0
  const off = bus.subscribe(() => {
    calls += 1
  })
  assert.equal(bus.size(), 1)
  off()
  assert.equal(bus.size(), 0)
  off()
  assert.equal(bus.size(), 0)
  bus.publish("turn.state", {})
  assert.equal(calls, 0)
})

test("one throwing listener never starves the others", () => {
  const bus = new EventBus()
  let good = 0
  bus.subscribe(() => {
    throw new Error("boom")
  })
  bus.subscribe(() => {
    good += 1
  })
  bus.publish("focus.update", { id: "f1" })
  assert.equal(good, 1)
})

test("a frame is only built when somebody listens", () => {
  const bus = new EventBus()
  bus.publish("events.append", { seq: 1 })
  assert.equal(bus.size(), 0)
  const frames: BusFrame[] = []
  bus.subscribe((frame) => frames.push(frame))
  bus.clear()
  assert.equal(bus.size(), 0)
  bus.publish("events.append", { seq: 2 })
  assert.equal(frames.length, 0)
})

test("every topic the server pushes is a known topic", () => {
  assert.deepEqual([...BUS_TOPICS], [
    "turn.delta",
    "turn.state",
    "tool.execution",
    "job.update",
    "focus.update",
    "focus.actor.event",
    "proposal.update",
    "events.append",
    "preview.show",
    "inbox.update",
    "speed.update",
    "reading.position",
    "reading.owner",
  ])
  assert.equal(isBusTopic("turn.delta"), true)
  assert.equal(isBusTopic("turn.guess"), false)
  assert.equal(isBusTopic(7), false)
})

test("two buses never share a listener", () => {
  const first = new EventBus()
  const second = new EventBus()
  let one = 0
  let two = 0
  first.subscribe(() => {
    one += 1
  })
  second.subscribe(() => {
    two += 1
  })
  first.publish("turn.delta", {})
  assert.equal(one, 1)
  assert.equal(two, 0)
})
