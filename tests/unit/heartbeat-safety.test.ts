import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_HEARTBEAT_SAFETY_MS,
  DEFAULT_HEARTBEAT_TICK_MS,
  createHeartbeat,
  type HeartbeatDeps,
} from "../../src/server/heartbeat.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000

interface Harness {
  deps: HeartbeatDeps
  starts: string[]
  counters: Map<string, number>
}

function harness(overrides: Partial<HeartbeatDeps> = {}): Harness {
  const starts: string[] = []
  const counters = new Map<string, number>()
  const deps: HeartbeatDeps = {
    now: () => NOW,
    usageToday: () => ({ tokens: 0 }),
    openFocus: () => 1,
    focusTexts: () => ["ship the scheduler"],
    openProposals: () => [],
    lastEventAt: () => new Date(NOW - 90 * MINUTE).toISOString(),
    turnRunning: () => false,
    start: (text, settled) => {
      starts.push(text)
      settled?.(true)
    },
    readCounter: (date) => counters.get(date) ?? 0,
    writeCounter: (date, count) => {
      counters.set(date, count)
    },
    ...overrides,
  }
  return { deps, starts, counters }
}

function tickOnce(h: Harness, opts: { safetyWindowMs?: number } = {}): boolean {
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0, ...opts })
  try {
    return heartbeat.tick()
  } finally {
    heartbeat.stop()
  }
}

test("the safety net falls back to a one minute tick and a five minute window", () => {
  assert.equal(DEFAULT_HEARTBEAT_TICK_MS, MINUTE)
  assert.equal(DEFAULT_HEARTBEAT_SAFETY_MS, 5 * MINUTE)
})

test("a scheduler dispatch inside the safety window keeps the heartbeat quiet", () => {
  const h = harness({ schedulerLastDispatchAt: () => NOW - 4 * MINUTE })
  assert.equal(tickOnce(h), false)
  assert.deepEqual(h.starts, [])
  assert.equal(h.counters.size, 0)
})

test("the heartbeat wakes up again once the scheduler went quiet", () => {
  const fresh = harness({ schedulerLastDispatchAt: () => NOW - 4 * MINUTE })
  assert.equal(tickOnce(fresh), false)

  const stale = harness({ schedulerLastDispatchAt: () => NOW - DEFAULT_HEARTBEAT_SAFETY_MS })
  assert.equal(tickOnce(stale), true)
  assert.equal(stale.starts.length, 1)
})

test("no dispatch stamp, or an explicit null, leaves the heartbeat untouched", () => {
  const missing = harness()
  assert.equal(tickOnce(missing), true)
  assert.equal(missing.starts.length, 1)

  const nulled = harness({ schedulerLastDispatchAt: () => null })
  assert.equal(tickOnce(nulled), true)
  assert.equal(nulled.starts.length, 1)
})

test("the safety window is configurable and cannot outlive its own bound", () => {
  const h = harness({ schedulerLastDispatchAt: () => NOW - 10 * MINUTE })
  assert.equal(tickOnce(h, { safetyWindowMs: 30 * MINUTE }), false)
  assert.equal(tickOnce(h, { safetyWindowMs: 5 * MINUTE }), true)
})
