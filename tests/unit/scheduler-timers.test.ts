import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createScheduler,
  schedulerBudgetState,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
} from "../../src/server/scheduler.ts"
import { fakeSchedulerTimers, type FakeTimers } from "../support/fake-timers.ts"

const NOW = Date.parse("2026-11-24T09:00:00.000Z")
const MINUTE = 60_000

function item(id: string, overrides: Partial<FocusItem> = {}): FocusItem {
  return { id, text: `条目 ${id}`, state: "open", updatedAt: "2026-11-20T00:00:00.000Z", ...overrides }
}

function signalItem(until: number): FocusItem {
  return item("foc-signal", {
    state: "blocked",
    blockedBy: [{ kind: "signal", name: "schedule", until: new Date(until).toISOString() }],
  })
}

interface Harness {
  deps: SchedulerDeps
  dispatches: string[]
  logs: string[]
}

function harness(items: FocusItem[], fake: FakeTimers): Harness {
  const dispatches: string[] = []
  const logs: string[] = []
  const deps: SchedulerDeps = {
    now: fake.now,
    timers: fake.timers,
    listFocus: () => items,
    resolveRef: (ref: BlockedRef): ResolvedRef => ({ kind: ref.kind, id: ref.kind, met: false, detail: "not met" }),
    budget: () => schedulerBudgetState(0, 0, 0),
    dispatch: (focusId) => {
      dispatches.push(focusId)
      return `job-${dispatches.length}`
    },
    slots: () => ({ running: 0, max: 2 }),
    log: (line) => {
      logs.push(line)
    },
    readAttempts: () => 0,
    writeAttempts: () => {},
    markExhausted: () => {},
  }
  return { deps, dispatches, logs }
}

test("five notifications inside one window arm a single timer and close it once", () => {
  const fake = fakeSchedulerTimers(NOW)
  const h = harness([item("f1")], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: 20, cooldownMs: 0, tickMs: 0 })
  try {
    for (let i = 0; i < 5; i += 1) scheduler.notify("focus")
    assert.deepEqual(fake.armed(), [{ kind: "after", ms: 20, due: NOW + 20 }], "one window, armed once")
    assert.equal(scheduler.stats().notified, 5)
    fake.advance(19)
    assert.deepEqual(h.dispatches, [], "nothing starts before the window closes")
    fake.advance(1)
    assert.equal(h.dispatches.length, 1, "the window closes exactly once")
    assert.deepEqual(fake.armed(), [], "the fired window is gone")
    assert.equal(scheduler.activity().ticksBySource.focus, 1, "the tick belongs to the first source")
    assert.equal(scheduler.stats().dispatched, 1)
  } finally {
    scheduler.stop()
  }
})

test("the polling interval is one timer that repeats the tick and stops with the scheduler", () => {
  const fake = fakeSchedulerTimers(NOW)
  const h = harness([], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0, tickMs: MINUTE })
  try {
    assert.deepEqual(fake.armed(), [{ kind: "every", ms: MINUTE, due: NOW + MINUTE }], "the interval is the only timer")
    fake.advance(MINUTE)
    assert.equal(scheduler.activity().ticksBySource.ticker, 1)
    fake.advance(MINUTE)
    assert.equal(scheduler.activity().ticksBySource.ticker, 2, "the interval keeps ticking")
    assert.deepEqual(
      fake.armed(),
      [{ kind: "every", ms: MINUTE, due: NOW + 3 * MINUTE }],
      "the interval is rescheduled, never duplicated",
    )
    scheduler.stop()
    assert.deepEqual(fake.armed(), [], "stop drops the interval")
    fake.advance(10 * MINUTE)
    assert.equal(scheduler.activity().ticksBySource.ticker, 2, "a stopped scheduler never ticks again")
  } finally {
    scheduler.stop()
  }
})

test("a zero tick interval arms no polling timer at all", () => {
  const fake = fakeSchedulerTimers(NOW)
  const h = harness([], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0 })
  try {
    assert.deepEqual(fake.armed(), [])
  } finally {
    scheduler.stop()
  }
})

test("a pending signal arms one wake timer, and every tick replaces it instead of stacking another", () => {
  const due = NOW + 30_000
  const fake = fakeSchedulerTimers(NOW)
  const h = harness([signalItem(due)], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0, tickMs: MINUTE })
  try {
    scheduler.tick()
    assert.deepEqual(
      fake.armed(),
      [
        { kind: "after", ms: 30_000, due },
        { kind: "every", ms: MINUTE, due: NOW + MINUTE },
      ],
      "the wake is armed for the signal deadline",
    )
    scheduler.tick()
    assert.deepEqual(
      fake.armed(),
      [
        { kind: "after", ms: 30_000, due },
        { kind: "every", ms: MINUTE, due: NOW + MINUTE },
      ],
      "the second tick re-arms the same wake and cancels the first",
    )
    fake.advance(30_000)
    assert.equal(scheduler.activity().ticksBySource.ticker, 3, "the deadline wakes the scheduler once")
    assert.deepEqual(
      fake.armed(),
      [{ kind: "every", ms: MINUTE, due: NOW + MINUTE }],
      "an overdue signal arms no further wake",
    )
    assert.deepEqual(h.dispatches, [], "a blocked focus is never dispatched")
  } finally {
    scheduler.stop()
  }
})

test("the wake delay is capped by the polling interval, so the interval tick gets there first", () => {
  const fake = fakeSchedulerTimers(NOW)
  const h = harness([signalItem(NOW + 90_000)], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0, tickMs: MINUTE })
  try {
    scheduler.tick()
    assert.deepEqual(
      fake.armed().map((entry) => [entry.kind, entry.ms]),
      [
        ["every", MINUTE],
        ["after", MINUTE],
      ],
      "a signal further out than the interval waits for the interval",
    )
    fake.advance(MINUTE)
    assert.equal(scheduler.activity().ticksBySource.ticker, 2, "the interval tick replaces the capped wake")
    assert.deepEqual(
      fake.armed().map((entry) => [entry.kind, entry.ms, entry.due]),
      [
        ["after", 30_000, NOW + 90_000],
        ["every", MINUTE, NOW + 2 * MINUTE],
      ],
      "the wake is now aimed at the signal it has left to wait for",
    )
  } finally {
    scheduler.stop()
  }
})

test("stop drops the debounce window, the signal wake and the interval together", () => {
  const fake = fakeSchedulerTimers(NOW)
  const h = harness([signalItem(NOW + 30_000)], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: 20, cooldownMs: 0, tickMs: MINUTE })
  try {
    scheduler.tick()
    scheduler.notify("job")
    assert.deepEqual(
      fake.armed().map((entry) => entry.kind),
      ["after", "after", "every"],
      "a window, a wake and the interval are live before the stop",
    )
    scheduler.stop()
    assert.deepEqual(fake.armed(), [])
    fake.advance(10 * MINUTE)
    assert.deepEqual(h.dispatches, [], "nothing starts after the stop")
    assert.equal(scheduler.stats().dispatched, 0)
    assert.equal(scheduler.activity().ticksBySource.ticker, 1, "the stop happened before the next interval")
  } finally {
    scheduler.stop()
  }
})
