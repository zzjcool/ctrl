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
  type HeartbeatOptions,
  type HeartbeatStatus,
  type ProposalSummary,
} from "../../src/server/heartbeat.ts"
import { settingSpec } from "../../src/settings/registry.ts"
import { MAX_TIMER_MS } from "../../src/settings/limits.ts"
import { clearSettingsCache, getIntSetting } from "../../src/settings/settings.ts"
import { seedSettings } from "./settings-harness.ts"

const NOW = Date.parse("2026-11-24T09:00:00.000Z")
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

const BLOCKING_PROPOSALS: ProposalSummary[] = [
  { id: "20261122-101010", ageMs: 2 * DAY, diffstat: "src/a.ts | 2 ++", blocking: 2 * DAY > PROPOSAL_BLOCKING_MS },
]

const STALE_FOCUS: FocusItem[] = [
  { id: "foc-reaction", text: "make the idle window real", state: "open", updatedAt: new Date(NOW - 4 * DAY).toISOString() },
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

function idle(overrides: Partial<HeartbeatDeps> = {}): Harness {
  return harness({ openFocus: () => 0, openProposals: () => [], staleFocus: () => [], ...overrides })
}

interface Outcome {
  ok: boolean
  status: HeartbeatStatus
}

function run(h: Harness, opts: HeartbeatOptions = {}): Outcome {
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0, ...opts })
  try {
    const ok = heartbeat.tick()
    return { ok, status: heartbeat.status() }
  } finally {
    heartbeat.stop()
  }
}

test("the heartbeat checks once a minute by default and the setting agrees", () => {
  assert.equal(DEFAULT_HEARTBEAT_TICK_MS, 60_000, "a five minute idle window cannot be served by an hourly check")
  const tick = settingSpec("heartbeatTickMs")
  assert.equal(tick?.fallback(), DEFAULT_HEARTBEAT_TICK_MS, "the setting fallback is the code default, not a second number")
  assert.equal(tick?.fallback(), 60_000)
  assert.equal(tick?.min, 1_000)
  assert.equal(tick?.max, MAX_TIMER_MS, "the ceiling is Node's 32-bit timer bound, not a recommendation")
  assert.equal(tick?.restartRequired, true, "a period registered once at boot cannot pretend to hot reload")
})

test("the tick ceiling stays reachable: an operator can brake the tick back to an hour without a revert", () => {
  const tick = settingSpec("heartbeatTickMs")
  assert.ok((tick?.max ?? 0) >= 3_600_000, "an hourly tick has to stay writable through a setting")
  assert.equal(tick?.min, 1_000)
  assert.equal(tick?.restartRequired, true)
  assert.equal(tick?.fallback(), 60_000, "widening the ceiling must not move the default")
  assert.equal(DEFAULT_HEARTBEAT_TICK_MS, 60_000)
  try {
    seedSettings({ heartbeatTickMs: 3_600_000 })
    assert.equal(
      getIntSetting("heartbeatTickMs"),
      3_600_000,
      "the settings write path must not clamp an hourly tick back down to the default",
    )
    seedSettings({ heartbeatTickMs: 1 })
    assert.equal(getIntSetting("heartbeatTickMs"), 1_000, "the floor still catches a request below one second")
  } finally {
    clearSettingsCache()
  }
})

test("a tick that dispatches nothing still stamps the check, never the dispatch", () => {
  const h = idle()
  const skipped = run(h)
  assert.equal(skipped.ok, false)
  assert.equal(
    skipped.status.lastCheckAt,
    new Date(NOW).toISOString(),
    "every entry into tick stamps the check, even when no beat goes out",
  )
  assert.equal(skipped.status.lastDispatchAt, null, "a skipped tick leaves the dispatch stamp alone")
  assert.equal(skipped.status.lastTickAt, null, "the legacy alias tracks the dispatch stamp")
  assert.equal(skipped.status.lastSkipReason, "no-work")
  assert.deepEqual(h.notices, [])
})

test("the skip reason names the branch that actually returned", () => {
  const spent = run(harness({ usageToday: () => ({ tokens: 10 }) }), { dailyTokenBudget: 10 })
  assert.equal(spent.ok, false)
  assert.equal(spent.status.lastSkipReason, "over-budget")
  assert.equal(spent.status.lastDispatchAt, null)

  const tooSoon = run(harness({ lastEventAt: () => new Date(NOW - 4 * MINUTE).toISOString() }), { idleMinutes: 5 })
  assert.equal(tooSoon.ok, false)
  assert.equal(tooSoon.status.lastSkipReason, "idle-below-threshold")
  assert.equal(tooSoon.status.lastCheckAt, new Date(NOW).toISOString())

  const nothingToDo = run(idle())
  assert.equal(nothingToDo.ok, false)
  assert.equal(nothingToDo.status.lastSkipReason, "no-work")

  const landed = run(harness())
  assert.equal(landed.ok, true)
  assert.equal(landed.status.lastSkipReason, null, "a landed beat clears the reason instead of keeping the last one")
  assert.equal(typeof landed.status.lastDispatchAt, "string", "a landed beat stamps the dispatch")
  assert.equal(typeof landed.status.lastCheckAt, "string")
  assert.equal(
    landed.status.lastTickAt,
    landed.status.lastDispatchAt,
    "lastTickAt is kept as an alias of lastDispatchAt, not a second clock",
  )
})

test("the scheduler safety window defaults to five minutes and the setting can widen or drop it", () => {
  assert.equal(DEFAULT_HEARTBEAT_SAFETY_MS, 5 * MINUTE, "a one minute check must not be walled off for an hour")
  const spec = settingSpec("heartbeatSafetyMs")
  assert.equal(spec?.fallback(), DEFAULT_HEARTBEAT_SAFETY_MS)
  assert.equal(spec?.fallback(), 300_000)
  assert.equal(spec?.min, 0, "zero has to be the documented off switch")
  assert.equal(spec?.max, MAX_TIMER_MS)
  assert.equal(spec?.restartRequired, true)

  const inside = harness({ schedulerLastDispatchAt: () => NOW - 4 * MINUTE })
  const blocked = run(inside)
  assert.equal(blocked.ok, false, "a scheduler dispatch four minutes ago is still inside the five minute window")
  assert.equal(blocked.status.lastSkipReason, "scheduler-recent")
  assert.deepEqual(inside.notices, [])

  const outside = harness({ schedulerLastDispatchAt: () => NOW - 6 * MINUTE })
  const freed = run(outside)
  assert.equal(freed.ok, true, "once the window is over the heartbeat may take the idle slot")
  assert.equal(outside.notices.length, 1)

  const exact = harness({ schedulerLastDispatchAt: () => NOW - 5 * MINUTE })
  assert.equal(run(exact).ok, true, "the window is half open: at exactly five minutes the heartbeat is free")

  const off = harness({ schedulerLastDispatchAt: () => NOW - 1 })
  assert.equal(run(off, { safetyWindowMs: 0 }).ok, true, "zero disables the window without touching anything else")
})

test("the dispatch stamp comes from the injected clock, like the check stamp", () => {
  const past = Date.parse("2020-03-04T05:06:07.000Z")
  assert.ok(
    Date.now() - past > 60 * MINUTE,
    "the injected instant has to sit far from the wall clock for this to prove anything",
  )
  const h = harness({ now: () => past, lastEventAt: () => new Date(past - 90 * MINUTE).toISOString() })
  const landed = run(h)
  assert.equal(landed.ok, true)
  assert.equal(
    landed.status.lastDispatchAt,
    new Date(past).toISOString(),
    "the dispatch stamp is the injected instant, not the wall clock",
  )
  assert.equal(landed.status.lastCheckAt, new Date(past).toISOString())
  assert.equal(landed.status.lastTickAt, landed.status.lastDispatchAt)
  assert.equal(typeof landed.status.lastDispatchAt, "string", "the outward field stays an ISO string")
})

test("the settle stamp rides the same injected clock and still leaves as an ISO string", () => {
  const past = Date.parse("2020-03-04T05:06:07.000Z")
  assert.ok(
    Math.abs(Date.now() - past) > 24 * 60 * MINUTE,
    "the injected instant has to sit far from the wall clock for this to prove anything",
  )
  const h = harness({ now: () => past, lastEventAt: () => new Date(past - 90 * MINUTE).toISOString() })
  const landed = run(h)
  assert.equal(landed.ok, true)
  assert.equal(
    landed.status.lastSettleAt,
    new Date(past).toISOString(),
    "the settle stamp is the injected instant, not the wall clock",
  )
  assert.equal(typeof landed.status.lastSettleAt, "string", "the outward field stays an ISO string")
  assert.equal(
    landed.status.lastSettleAt,
    landed.status.lastCheckAt,
    "check, dispatch and settle all read the one clock they were handed",
  )
})

test("the idle minutes still gate the beat at exactly that many minutes", () => {
  const enough = harness({ lastEventAt: () => new Date(NOW - 5 * MINUTE).toISOString() })
  assert.equal(run(enough, { idleMinutes: 5 }).ok, true, "exactly five idle minutes is enough")

  const short = harness({ lastEventAt: () => new Date(NOW - 5 * MINUTE + 1).toISOString() })
  const shortRun = run(short, { idleMinutes: 5 })
  assert.equal(shortRun.ok, false, "one millisecond short is still too soon")
  assert.equal(shortRun.status.lastSkipReason, "idle-below-threshold")

  const off = run(harness(), { idleMinutes: 0 })
  assert.equal(off.ok, false, "zero still means off")
  assert.equal(off.status.lastSkipReason, "idle-disabled")
})

test("budget, day cap and the missing event still refuse a beat exactly as before", () => {
  const spent = run(harness({ usageToday: () => ({ tokens: 2_500_000 }) }), { dailyTokenBudget: 2_500_000 })
  assert.equal(spent.ok, false)
  assert.equal(spent.status.lastSkipReason, "over-budget")

  const capped = run(harness({ readCounter: () => 4 }), { maxPerDay: 4 })
  assert.equal(capped.ok, false)
  assert.equal(capped.status.lastSkipReason, "over-daily-cap")

  const noEvent = run(harness({ lastEventAt: () => undefined }))
  assert.equal(noEvent.ok, false)
  assert.equal(noEvent.status.lastSkipReason, "no-event")

  const broken = run(
    harness({
      writeCounter: () => {
        throw new Error("database is locked")
      },
    }),
  )
  assert.equal(broken.ok, true, "a dead ledger still lets the first beat out, as before")
  assert.equal(broken.status.blocked, true)
})

test("when the idle gate is the later bound the beat lands on it, never on the sum", () => {
  const t = NOW
  const at = (offsetMs: number): Harness =>
    harness({
      now: () => t + offsetMs,
      schedulerLastDispatchAt: () => t,
      lastEventAt: () => new Date(t).toISOString(),
    })
  const gates: HeartbeatOptions = { idleMinutes: 60, safetyWindowMs: 5 * MINUTE }

  const due = at(60 * MINUTE)
  const landed = run(due, gates)
  assert.equal(landed.ok, true, "the idle bound alone decides once it is the later of the two")
  assert.equal(due.notices.length, 1, "one tick dispatches exactly one beat")

  const early = at(59 * MINUTE)
  const held = run(early, gates)
  assert.equal(held.ok, false, "one minute before the idle bound the beat is still held")
  assert.equal(held.status.lastSkipReason, "idle-below-threshold")
  assert.equal(early.notices.length, 0, "a skipped tick dispatches nothing")
})

test("when the safety gate is the later bound the beat lands on it, never on the sum", () => {
  const t = NOW
  const at = (offsetMs: number): Harness =>
    harness({
      now: () => t + offsetMs,
      schedulerLastDispatchAt: () => t,
      lastEventAt: () => new Date(t).toISOString(),
    })
  const gates: HeartbeatOptions = { idleMinutes: 60, safetyWindowMs: 90 * MINUTE }

  const due = at(90 * MINUTE)
  const landed = run(due, gates)
  assert.equal(landed.ok, true, "the safety bound alone decides once it is the later of the two")
  assert.equal(due.notices.length, 1, "one tick dispatches exactly one beat")

  const nearMiss = at(89 * MINUTE)
  const held = run(nearMiss, gates)
  assert.equal(held.ok, false, "one minute before the safety bound the beat is still held")
  assert.equal(held.status.lastSkipReason, "scheduler-recent")
  assert.equal(nearMiss.notices.length, 0)

  const idleDone = at(60 * MINUTE)
  const stillHeld = run(idleDone, gates)
  assert.equal(stillHeld.ok, false, "a satisfied idle gate cannot outvote a safety gate that is still closed")
  assert.equal(stillHeld.status.lastSkipReason, "scheduler-recent")
  assert.equal(idleDone.notices.length, 0)
})
