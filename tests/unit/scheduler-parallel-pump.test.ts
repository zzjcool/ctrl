import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDay,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
} from "../../src/server/scheduler.ts"

const NOW = Date.parse("2026-12-02T10:00:00.000Z")
const MINUTE = 60_000

function item(id: string, overrides: Partial<FocusItem> = {}): FocusItem {
  return { id, text: `只读：核一遍 ${id}`, state: "open", updatedAt: "2026-11-20T00:00:00.000Z", ...overrides }
}

interface Clock {
  now: number
  running: number
  max: number
}

interface Harness {
  deps: SchedulerDeps
  clock: Clock
  items: FocusItem[]
  dispatches: string[]
  liveJobs: Set<string>
  logs: string[]
  attempts: Map<string, number>
}

function harness(items: FocusItem[], clock: Partial<Clock> = {}): Harness {
  const state: Clock = { now: NOW, running: 0, max: 6, ...clock }
  const dispatches: string[] = []
  const liveJobs = new Set<string>()
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const resolve = (ref: BlockedRef): ResolvedRef => ({
    kind: ref.kind,
    id: ref.kind === "user" ? ref.note : ref.kind === "signal" ? ref.name : ref.id,
    met: true,
    detail: "met",
  })
  const deps: SchedulerDeps = {
    now: () => state.now,
    listFocus: () => items,
    resolveRef: resolve,
    budget: () => schedulerBudgetState(0, 0, 1_000_000),
    dispatch: (focusId) => {
      dispatches.push(focusId)
      const jobId = `job-${dispatches.length}`
      liveJobs.add(jobId)
      return jobId
    },
    jobAlive: (jobId) => liveJobs.has(jobId),
    slots: () => ({ running: state.running, max: state.max }),
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (id, day) => attempts.get(schedulerAttemptKey(id, day)) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(schedulerAttemptKey(id, day), n)
    },
    markExhausted: () => {},
  }
  return { deps, clock: state, items, dispatches, liveJobs, logs, attempts }
}

function schedulerFor(h: Harness, cooldownMs?: number) {
  return createScheduler(h.deps, { debounceMs: 0, tickMs: 0, ...(cooldownMs === undefined ? {} : { cooldownMs }) })
}

test("one tick fills every free slot with a different ready focus", () => {
  const h = harness([item("f1"), item("f2"), item("f3"), item("f4"), item("f5")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the tick starts workers")
    assert.deepEqual(h.dispatches, ["f1", "f2", "f3", "f4", "f5"], "five ready focuses go out in rank order")
    const pump = scheduler.activity().pump
    assert.equal(pump.workersStarted, 5, "every started worker is counted")
    assert.equal(pump.pumped, 5)
    assert.equal(pump.claimed.length, 5, "every dispatched focus holds its own claim")
    assert.equal(pump.lastReason, null, "a full fill is not a skip")
    assert.equal(scheduler.stats().dispatched, 5)
    assert.equal(scheduler.activity().skipped.cooldown, 0, "the default cooldown never blocks a different focus")
  } finally {
    scheduler.stop()
  }
})

test("one tick never starts more workers than the free slots allow", () => {
  const h = harness([item("f1"), item("f2"), item("f3"), item("f4"), item("f5")], { max: 3 })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.dispatches, ["f1", "f2", "f3"], "only the first three fits go out")
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1", "f2", "f3"])
    assert.equal(scheduler.activity().pump.workersStarted, 3)
    assert.equal(h.dispatches.length, 3, "the slot cap is never breached by the fill loop")

    h.clock.running = 3
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "a full run starts nothing")
    assert.equal(scheduler.activity().pump.lastReason, "no-slot")
  } finally {
    scheduler.stop()
  }
})

test("a focus inside its own cooldown still lets an independent focus go out at once", () => {
  const h = harness([item("f1")], { max: 2 })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.dispatches, ["f1"])

    h.liveJobs.delete("job-1")
    h.clock.now += 5_000
    h.items.push(item("f2"))
    assert.equal(scheduler.tick(), true, "the second focus is not held by f1's cooldown")
    assert.deepEqual(h.dispatches, ["f1", "f2"])
    assert.equal(h.attempts.get(schedulerAttemptKey("f2", schedulerDay(h.clock.now))), 1)

    h.liveJobs.delete("job-2")
    h.clock.now += 5_000
    assert.equal(scheduler.tick(), false, "both focuses are inside their own cooldown now")
    assert.equal(h.dispatches.length, 2)
    assert.equal(scheduler.activity().pump.lastReason, "cooldown")
    assert.equal(scheduler.activity().skipped.cooldown, 1, "the wait is counted once for observability")
    assert.equal(scheduler.activity().lastSkipAt, h.clock.now)
  } finally {
    scheduler.stop()
  }
})

test("the fill loop still holds every code focus behind the single self-edit slot", () => {
  const h = harness([
    item("f1", { text: "把 scheduler 的派单改成并行" }),
    item("f2", { text: "把 worktree gc 加固一下" }),
    item("f3", { text: "修一下设置范围" }),
  ])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.dispatches, ["f1"], "only one self-edit may take the dev slot at a time")
    assert.equal(scheduler.activity().pump.lastReason, null)
    assert.equal(scheduler.activity().pump.pumpable, 1, "the other code focuses are not pumpable this tick")
  } finally {
    scheduler.stop()
  }
})
