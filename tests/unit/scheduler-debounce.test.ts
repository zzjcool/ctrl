import assert from "node:assert/strict"
import { test } from "node:test"
import { debounceMsFor } from "../../src/kernel/schedule/debounce.ts"
import {
  createScheduler,
  schedulerBudgetState,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
  type SchedulerDispatch,
} from "../../src/server/scheduler.ts"
import { fakeSchedulerTimers, type FakeTimers } from "../support/fake-timers.ts"

const NOW = Date.parse("2026-11-24T09:00:00.000Z")
const WINDOW = 250

function item(id: string, overrides: Partial<FocusItem> = {}): FocusItem {
  return { id, text: `条目 ${id}`, state: "open", updatedAt: "2026-11-20T00:00:00.000Z", ...overrides }
}

interface Harness {
  deps: SchedulerDeps
  starts: string[]
  logs: string[]
}

function harness(items: FocusItem[], fake: FakeTimers, extra: Partial<SchedulerDeps> = {}): Harness {
  const starts: string[] = []
  const logs: string[] = []
  const deps: SchedulerDeps = {
    now: fake.now,
    timers: fake.timers,
    listFocus: () => items,
    resolveRef: (ref: BlockedRef): ResolvedRef => ({ kind: ref.kind, id: ref.kind, met: false, detail: "not met" }),
    turnRunning: () => false,
    jobRunning: () => false,
    budget: () => schedulerBudgetState(0, 0, 0),
    start: (text) => {
      starts.push(text)
      return true
    },
    log: (line) => {
      logs.push(line)
    },
    readAttempts: () => 0,
    writeAttempts: () => {},
    markExhausted: () => {},
    ...extra,
  }
  return { deps, starts, logs }
}

function windowed(fake: FakeTimers): number[] {
  return fake
    .armed()
    .filter((entry) => entry.kind === "after")
    .map((entry) => entry.ms)
}

test("an idle scheduler owes the whole configured window", () => {
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: null }, NOW), WINDOW)
})

test("a window opened now owes the whole window, and one dated in the future is not shortened", () => {
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: NOW }, NOW), WINDOW)
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: NOW + 10 }, NOW), WINDOW)
})

test("a window keeps only what is left of it", () => {
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: NOW - 100 }, NOW), 150)
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: NOW - 249 }, NOW), 1)
})

test("a window that reached its deadline owes nothing", () => {
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: NOW - WINDOW }, NOW), 0)
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: NOW - 10_000 }, NOW), 0)
})

test("a nonsense window or a nonsense clock never hands back a negative delay", () => {
  assert.equal(debounceMsFor({ debounceMs: -5, openedAt: null }, NOW), 0)
  assert.equal(debounceMsFor({ debounceMs: Number.NaN, openedAt: null }, NOW), 0)
  assert.equal(debounceMsFor({ debounceMs: 12.9, openedAt: null }, NOW), 12)
  assert.equal(debounceMsFor({ debounceMs: WINDOW, openedAt: NOW }, Number.NaN), WINDOW)
})

test("the window a notification opens is the same when a worker is in flight", () => {
  const fake = fakeSchedulerTimers(NOW)
  const dispatch: SchedulerDispatch = () => new Promise<string | undefined>(() => {})
  const h = harness([item("f1")], fake, { dispatch, slots: () => ({ running: 0, max: 4 }) })
  const scheduler = createScheduler(h.deps, { debounceMs: WINDOW, tickMs: 0 })
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"], "the worker is still being created")
    scheduler.notify("focus")
    assert.deepEqual(windowed(fake), [WINDOW], "an in-flight worker does not shorten the debounce")
  } finally {
    scheduler.stop()
  }
})

test("the window a notification opens is the same when a signal wake is already armed", () => {
  const fake = fakeSchedulerTimers(NOW)
  const signal = item("foc-signal", {
    state: "blocked",
    blockedBy: [{ kind: "signal", name: "schedule", until: new Date(NOW + 30_000).toISOString() }],
  })
  const h = harness([signal], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: WINDOW, tickMs: 60_000 })
  try {
    scheduler.tick()
    assert.deepEqual(windowed(fake), [30_000], "the wake is armed for the signal deadline")
    scheduler.notify("focus")
    assert.deepEqual(windowed(fake), [30_000, WINDOW].sort((a, b) => a - b), "the wake and the window coexist")
  } finally {
    scheduler.stop()
  }
})

test("the window a notification opens is the whole window when the focus list is empty", () => {
  const fake = fakeSchedulerTimers(NOW)
  const h = harness([], fake)
  const scheduler = createScheduler(h.deps, { debounceMs: WINDOW, tickMs: 0 })
  try {
    scheduler.notify("turn")
    assert.deepEqual(windowed(fake), [WINDOW])
  } finally {
    scheduler.stop()
  }
})
