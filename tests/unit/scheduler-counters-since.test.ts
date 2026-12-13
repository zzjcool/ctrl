import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createScheduler,
  schedulerBudgetState,
  schedulerAttemptKey,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
  type SchedulerSource,
} from "../../src/server/scheduler.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const ZERO_SKIPS = { turnRunning: 0, jobRunning: 0, overBudget: 0, cooldown: 0, other: 0 }

function item(id: string): FocusItem {
  return { id, text: `条目 ${id}`, state: "open", updatedAt: "2026-11-20T00:00:00.000Z" }
}

interface Clock {
  now: number
  paused: boolean
  refuse: boolean
}

interface Harness {
  deps: SchedulerDeps
  clock: Clock
  dispatches: string[]
  logs: string[]
}

function harness(items: FocusItem[], at = NOW): Harness {
  const clock: Clock = { now: at, paused: false, refuse: false }
  const attempts = new Map<string, number>()
  const dispatches: string[] = []
  const logs: string[] = []
  const resolve = (ref: BlockedRef): ResolvedRef => {
    const id = ref.kind === "user" ? ref.note : ref.kind === "signal" ? ref.name : ref.id
    return { kind: ref.kind, id, met: true, detail: "met" }
  }
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: resolve,
    budget: () => schedulerBudgetState(0, clock.paused ? 1 : 0, 1),
    dispatch: (focusId) => {
      if (clock.refuse) return undefined
      dispatches.push(focusId)
      return `job-${dispatches.length}`
    },
    slots: () => ({ running: 0, max: 2 }),
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (id, day) => attempts.get(schedulerAttemptKey(id, day)) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(schedulerAttemptKey(id, day), n)
    },
    markExhausted: () => {},
  }
  return { deps, clock, dispatches, logs }
}

function notifyAll(scheduler: { notify(source: SchedulerSource): void }): void {
  for (const source of ["turn", "job", "proposal", "focus"] as SchedulerSource[]) scheduler.notify(source)
}

test("a fresh scheduler stamps the moment its skip counters started counting", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.activity().countersSince, NOW, "the stamp is the creation moment, not a later tick")
    assert.deepEqual(scheduler.activity().skipped, ZERO_SKIPS, "nothing has been skipped yet")
  } finally {
    scheduler.stop()
  }
})

test("every skip the scheduler counts lands after countersSince", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    h.clock.now = NOW + 5 * MINUTE
    h.clock.paused = true
    assert.equal(scheduler.tick(), false)
    h.clock.now = NOW + 6 * MINUTE
    h.clock.paused = false
    h.clock.refuse = true
    assert.equal(scheduler.tick(), false)
    const activity = scheduler.activity()
    assert.equal(activity.countersSince, NOW, "the start line does not drift while the counters grow")
    assert.deepEqual(activity.skipped, { ...ZERO_SKIPS, overBudget: 1, other: 1 })
    assert.equal(activity.lastSkipReason, "other")
    assert.equal(activity.lastSkipAt, NOW + 6 * MINUTE)
    assert.equal(activity.lastTickAt, NOW + 6 * MINUTE)
    assert.equal(activity.lastSkipAt! - activity.countersSince, 6 * MINUTE, "the elapsed window is computable")
    assert.ok(activity.lastSkipAt! > activity.countersSince, "a counted skip cannot predate the counter")
  } finally {
    scheduler.stop()
  }
})

test("a rebuilt scheduler moves the stamp forward and starts the counters over", () => {
  const first = harness([item("f1")])
  const before = createScheduler(first.deps, { debounceMs: 0 })
  let firstSince = Number.NaN
  try {
    first.clock.paused = true
    assert.equal(before.tick(), false)
    assert.equal(before.activity().skipped.overBudget, 1)
    firstSince = before.activity().countersSince
  } finally {
    before.stop()
  }

  const second = harness([item("f1")], NOW + HOUR)
  const after = createScheduler(second.deps, { debounceMs: 0 })
  try {
    const activity = after.activity()
    assert.ok(activity.countersSince > firstSince, `${activity.countersSince} must be later than ${firstSince}`)
    assert.equal(activity.countersSince, NOW + HOUR)
    assert.deepEqual(activity.skipped, ZERO_SKIPS, "a rebuild is a new set of counters, and the stamp says so")
    assert.equal(activity.lastSkipReason, null)
    assert.equal(activity.lastSkipAt, null)
    assert.equal(activity.lastTickAt, null)
  } finally {
    after.stop()
  }
})

test("the counter start stays out of stats(), which the heartbeat reads", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    notifyAll(scheduler)
    h.clock.now = NOW + MINUTE
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(Object.keys(scheduler.stats()).sort(), ["dispatched", "lastDispatchAt", "notified"])
    assert.equal("countersSince" in scheduler.stats(), false, "stats carries only the dispatch numbers")
    assert.equal(scheduler.stats().lastDispatchAt, NOW + MINUTE)
    assert.equal(scheduler.activity().countersSince, NOW)
  } finally {
    scheduler.stop()
  }
})

test("the dispatch, cooldown and budget skips keep their old stamps next to the new start", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: MINUTE })
  try {
    h.clock.now = NOW + MINUTE
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.equal(scheduler.activity().lastSkipAt, null, "a dispatch is not a skip")
    assert.equal(scheduler.activity().lastSkipReason, null)

    h.deps.jobAlive = () => false
    h.clock.now = NOW + MINUTE + 1_000
    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.activity().lastSkipReason, "cooldown")
    assert.equal(scheduler.activity().lastSkipAt, NOW + MINUTE + 1_000)
    assert.equal(scheduler.activity().lastTickAt, NOW + MINUTE + 1_000)

    h.clock.now = NOW + 3 * MINUTE
    h.clock.paused = true
    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.activity().lastSkipReason, "overBudget")
    assert.equal(scheduler.activity().lastSkipAt, NOW + 3 * MINUTE)
    assert.deepEqual(scheduler.activity().skipped, { ...ZERO_SKIPS, cooldown: 1, overBudget: 1 })
    assert.equal(scheduler.activity().countersSince, NOW, "every skip above sits inside one countersSince window")
  } finally {
    scheduler.stop()
  }
})
