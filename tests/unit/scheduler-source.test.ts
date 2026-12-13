import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
} from "../../src/server/scheduler.ts"

const NOW = Date.parse("2026-11-24T09:00:00.000Z")

const ZERO_TICKS = { turn: 0, job: 0, focus: 0, proposal: 0, ticker: 0 }
const ZERO_SKIPS = { turnRunning: 0, jobRunning: 0, overBudget: 0, cooldown: 0, other: 0 }

function item(id: string): FocusItem {
  return { id, text: `条目 ${id}`, state: "open", updatedAt: "2026-11-20T00:00:00.000Z" }
}

interface Clock {
  now: number
  paused: boolean
}

interface Harness {
  deps: SchedulerDeps
  clock: Clock
  dispatches: string[]
  logs: string[]
}

function harness(items: FocusItem[]): Harness {
  const clock: Clock = { now: NOW, paused: false }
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

test("a later notification cannot take the pending window away from the source that opened it", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0 })
  try {
    scheduler.notify("job")
    scheduler.notify("turn")
    scheduler.notify("focus")
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.dispatches, ["f1"])
    const line = h.logs.find((entry) => entry.startsWith("scheduler pump started worker"))
    assert.equal(
      line,
      "scheduler pump started worker job-1 on f1 from job (slot 0/2, attempt 1/10)",
      "the tick belongs to the source that set pending, not to the last notification",
    )
    assert.deepEqual(scheduler.activity().ticksBySource, { ...ZERO_TICKS, job: 1 })
    assert.equal(scheduler.activity().lastSkipReason, null, "a dispatch is not a skip")
  } finally {
    scheduler.stop()
  }
})

test("every tick lands in the bucket of the source that asked for it", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0 })
  try {
    h.clock.paused = true
    scheduler.notify("job")
    assert.equal(scheduler.tick(), false)
    scheduler.notify("focus")
    assert.equal(scheduler.tick(), false)
    scheduler.notify("proposal")
    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.tick(), false)

    h.clock.paused = false
    scheduler.notify("turn")
    assert.equal(scheduler.tick(), true)

    assert.deepEqual(
      scheduler.activity().ticksBySource,
      { turn: 1, job: 1, focus: 1, proposal: 1, ticker: 1 },
      "a bare tick is the ticker, and every notification opens its own window",
    )
    assert.deepEqual(
      scheduler.activity().skipped,
      { ...ZERO_SKIPS, overBudget: 4 },
      "a paused budget lands in the same bucket whichever source asked",
    )
    assert.deepEqual(h.dispatches, ["f1"], "the one unpaused tick is the one that starts a worker")
  } finally {
    scheduler.stop()
  }
})

test("the source never changes what the scheduler decides", () => {
  const outcomes = (["job", "turn", "focus", "proposal"] as const).map((source) => {
    const h = harness([item("f1")])
    const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      scheduler.notify(source)
      const started = scheduler.tick()
      const activity = scheduler.activity()
      return {
        started,
        dispatches: h.dispatches,
        reason: activity.pump.lastReason,
        lastSkipReason: activity.lastSkipReason,
        ticks: activity.ticksBySource,
      }
    } finally {
      scheduler.stop()
    }
  })

  for (const outcome of outcomes) {
    assert.equal(outcome.started, true, "the same ready focus starts a worker whatever woke the tick")
    assert.deepEqual(outcome.dispatches, ["f1"], "the same focus goes out every time")
    assert.equal(outcome.reason, null)
    assert.equal(outcome.lastSkipReason, null)
  }
  assert.deepEqual(outcomes[0].ticks, { ...ZERO_TICKS, job: 1 })
  assert.deepEqual(outcomes[1].ticks, { ...ZERO_TICKS, turn: 1 })
  assert.deepEqual(outcomes[2].ticks, { ...ZERO_TICKS, focus: 1 })
  assert.deepEqual(outcomes[3].ticks, { ...ZERO_TICKS, proposal: 1 })
})
