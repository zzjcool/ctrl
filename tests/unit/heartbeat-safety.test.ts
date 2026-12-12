import assert from "node:assert/strict"
import { test } from "node:test"
import type { FocusItem } from "../../src/memory/focus.ts"
import {
  DEFAULT_HEARTBEAT_SAFETY_MS,
  DEFAULT_HEARTBEAT_TICK_MS,
  PROPOSAL_BLOCKING_MS,
  createHeartbeat,
  type HeartbeatAttention,
  type HeartbeatDeps,
  type ProposalSummary,
} from "../../src/server/heartbeat.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const BLOCKING_PROPOSALS: ProposalSummary[] = [
  { id: "20261122-101010", ageMs: 26 * HOUR, diffstat: "src/a.ts | 2 ++", blocking: 26 * HOUR > PROPOSAL_BLOCKING_MS },
]

const STALE_FOCUS: FocusItem[] = [
  {
    id: "foc-safety",
    text: "ship the scheduler",
    state: "open",
    updatedAt: new Date(NOW - 4 * 24 * HOUR).toISOString(),
  },
]

interface Harness {
  deps: HeartbeatDeps
  notices: HeartbeatAttention[][]
  counters: Map<string, number>
}

function harness(overrides: Partial<HeartbeatDeps> = {}): Harness {
  const notices: HeartbeatAttention[][] = []
  const counters = new Map<string, number>()
  const deps: HeartbeatDeps = {
    now: () => NOW,
    usageToday: () => ({ tokens: 0 }),
    openFocus: () => 1,
    openProposals: () => BLOCKING_PROPOSALS,
    staleFocus: () => STALE_FOCUS,
    lastEventAt: () => new Date(NOW - 90 * MINUTE).toISOString(),
    notify: (items) => {
      notices.push(items)
    },
    readCounter: (date) => counters.get(date) ?? 0,
    writeCounter: (date, count) => {
      counters.set(date, count)
    },
    ...overrides,
  }
  return { deps, notices, counters }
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
  assert.deepEqual(h.notices, [])
  assert.equal(h.counters.size, 0)
})

test("the heartbeat wakes up again once the scheduler went quiet", () => {
  const fresh = harness({ schedulerLastDispatchAt: () => NOW - 4 * MINUTE })
  assert.equal(tickOnce(fresh), false)

  const stale = harness({ schedulerLastDispatchAt: () => NOW - DEFAULT_HEARTBEAT_SAFETY_MS })
  assert.equal(tickOnce(stale), true)
  assert.equal(stale.notices.length, 1)
})

test("no dispatch stamp, or an explicit null, leaves the heartbeat untouched", () => {
  const missing = harness()
  assert.equal(tickOnce(missing), true)
  assert.equal(missing.notices.length, 1)

  const nulled = harness({ schedulerLastDispatchAt: () => null })
  assert.equal(tickOnce(nulled), true)
  assert.equal(nulled.notices.length, 1)
})

test("the safety window is configurable and cannot outlive its own bound", () => {
  const h = harness({ schedulerLastDispatchAt: () => NOW - 10 * MINUTE })
  assert.equal(tickOnce(h, { safetyWindowMs: 30 * MINUTE }), false)
  assert.equal(tickOnce(h, { safetyWindowMs: 5 * MINUTE }), true)
})
