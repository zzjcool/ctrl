import assert from "node:assert/strict"
import { test } from "node:test"
import { TURN_PRIORITY, TURN_SOURCES, TurnQueue, ticketKey } from "../../src/kernel/queue/priority.ts"

function drainOrder(sources: string[]): string[] {
  const queue = new TurnQueue()
  const ran: string[] = []
  for (const entry of sources) {
    const [source, key] = entry.split(":")
    queue.enqueue({ source: source as never, ...(key === undefined ? {} : { key }), run: () => ran.push(entry) })
  }
  queue.drain()
  return ran
}

test("the five sources line up user > post-boot > worker wake > scheduler > heartbeat", () => {
  assert.deepEqual([...TURN_SOURCES], ["user", "post-boot", "wake", "scheduler", "heartbeat"])
  assert.ok(TURN_PRIORITY.user < TURN_PRIORITY["post-boot"])
  assert.ok(TURN_PRIORITY["post-boot"] < TURN_PRIORITY.wake)
  assert.ok(TURN_PRIORITY.wake < TURN_PRIORITY.scheduler)
  assert.ok(TURN_PRIORITY.scheduler < TURN_PRIORITY.heartbeat)
})

test("a drain takes the highest priority first, never the arrival order", () => {
  const ran = drainOrder(["heartbeat", "scheduler", "wake", "post-boot", "user"])
  assert.deepEqual(ran, ["user", "post-boot", "wake", "scheduler", "heartbeat"])
})

test("the same priority keeps fifo order", () => {
  const ran = drainOrder(["wake:one", "wake:two", "wake:three", "user:first"])
  assert.deepEqual(ran, ["user:first", "wake:one", "wake:two", "wake:three"])
})

test("a second ticket from the same source refreshes the first instead of stacking", () => {
  const queue = new TurnQueue()
  const ran: string[] = []
  assert.equal(queue.enqueue({ source: "wake", run: () => ran.push("old") }), true)
  assert.equal(queue.enqueue({ source: "wake", run: () => ran.push("new") }), false)
  assert.equal(queue.size(), 1, "one source, one queued turn")
  assert.equal(queue.stats().duplicates, 1)
  queue.drain()
  assert.deepEqual(ran, ["new"], "the newest ticket wins")
})

test("deduping is per source, so a user turn never swallows a wake", () => {
  const queue = new TurnQueue()
  queue.enqueue({ source: "user", key: "k1", run: () => undefined })
  queue.enqueue({ source: "wake", key: "k1", run: () => undefined })
  assert.equal(queue.size(), 2)
  assert.deepEqual(queue.sources(), ["user", "wake"])
  assert.notEqual(
    ticketKey({ source: "user", key: "k1", run: () => undefined }),
    ticketKey({ source: "wake", key: "k1", run: () => undefined }),
  )
})

test("drain is the single exit: it consumes everything and reentrancy never re-orders", () => {
  const queue = new TurnQueue()
  const ran: string[] = []
  queue.enqueue({
    source: "user",
    run: () => {
      ran.push("user")
      queue.enqueue({ source: "scheduler", key: "later", run: () => ran.push("scheduler") })
      queue.drain()
    },
  })
  queue.enqueue({ source: "wake", run: () => ran.push("wake") })
  assert.equal(queue.drain(), 3)
  assert.deepEqual(ran, ["user", "wake", "scheduler"])
  assert.equal(queue.size(), 0)
  assert.equal(queue.drain(), 0, "a second drain with nothing queued is a no-op")
})

test("a throwing ticket never strands the queue", () => {
  const queue = new TurnQueue()
  const ran: string[] = []
  queue.enqueue({
    source: "user",
    run: () => {
      throw new Error("boom")
    },
  })
  queue.enqueue({ source: "wake", run: () => ran.push("wake") })
  assert.equal(queue.drain(), 2)
  assert.deepEqual(ran, ["wake"])
})

test("drop removes one source and clear removes the rest", () => {
  const queue = new TurnQueue()
  queue.enqueue({ source: "wake", key: "a", run: () => undefined })
  queue.enqueue({ source: "wake", key: "b", run: () => undefined })
  queue.enqueue({ source: "heartbeat", run: () => undefined })
  assert.equal(queue.drop("wake", "a"), 1)
  assert.equal(queue.size(), 2)
  queue.clear()
  assert.equal(queue.size(), 0)
})

test("the queue has a hard cap so a stuck slot cannot grow it forever", () => {
  const queue = new TurnQueue(2)
  assert.equal(queue.enqueue({ source: "wake", key: "1", run: () => undefined }), true)
  assert.equal(queue.enqueue({ source: "wake", key: "2", run: () => undefined }), true)
  assert.equal(queue.enqueue({ source: "wake", key: "3", run: () => undefined }), false)
  assert.equal(queue.size(), 2)
  assert.equal(queue.stats().dropped, 1)
})
