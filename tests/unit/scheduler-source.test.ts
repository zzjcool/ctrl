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
  turn: boolean
  job: boolean
  paused: boolean
}

interface Harness {
  deps: SchedulerDeps
  clock: Clock
  starts: string[]
  logs: string[]
}

function harness(items: FocusItem[]): Harness {
  const clock: Clock = { now: NOW, turn: false, job: false, paused: false }
  const attempts = new Map<string, number>()
  const starts: string[] = []
  const logs: string[] = []
  const resolve = (ref: BlockedRef): ResolvedRef => {
    const id = ref.kind === "user" ? ref.note : ref.kind === "signal" ? ref.name : ref.id
    return { kind: ref.kind, id, met: true, detail: "met" }
  }
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: resolve,
    turnRunning: () => clock.turn,
    jobRunning: () => clock.job,
    budget: () => schedulerBudgetState(0, clock.paused ? 1 : 0, 1),
    start: (text) => {
      starts.push(text)
      return true
    },
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (id, day) => attempts.get(schedulerAttemptKey(id, day)) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(schedulerAttemptKey(id, day), n)
    },
    markExhausted: () => {},
  }
  return { deps, clock, starts, logs }
}

function skipLines(h: Harness): string[] {
  return h.logs.filter((line) => line.startsWith("scheduler skipped"))
}

test("a later notification cannot take the pending window away from the source that opened it", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0 })
  try {
    scheduler.notify("job")
    scheduler.notify("turn")
    scheduler.notify("focus")
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    const line = h.logs.find((entry) => entry.startsWith("scheduler dispatched"))
    assert.equal(
      line,
      "scheduler dispatched f1 from job (attempt 1/3)",
      "the tick belongs to the source that set pending, not to the last notification",
    )
    assert.deepEqual(scheduler.activity().ticksBySource, { ...ZERO_TICKS, job: 1 })
    assert.equal(scheduler.activity().lastSkipReason, null, "a dispatch is not a skip")
  } finally {
    scheduler.stop()
  }
})

test("a held tick names the reason first and its source at the end of the line", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0 })
  try {
    h.clock.job = true
    scheduler.notify("job")
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(skipLines(h), ["scheduler skipped: job running (from job)"])

    h.clock.job = false
    h.clock.turn = true
    scheduler.notify("turn")
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(skipLines(h), [
      "scheduler skipped: job running (from job)",
      "scheduler skipped: turn or job running (from turn)",
    ])
    assert.equal(h.starts.length, 0, "the source suffix must not turn a held tick into a dispatch")
    assert.deepEqual(
      Object.keys(scheduler.activity().skipped).sort(),
      ["cooldown", "jobRunning", "other", "overBudget", "turnRunning"],
      "the skip reason enum is untouched",
    )
    assert.deepEqual(
      scheduler.activity().skipped,
      { ...ZERO_SKIPS, jobRunning: 1, turnRunning: 1 },
      "the same two skips land in the same two buckets as before",
    )
  } finally {
    scheduler.stop()
  }
})

test("every tick lands in the bucket of the source that asked for it", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0 })
  try {
    h.clock.job = true
    scheduler.notify("job")
    assert.equal(scheduler.tick(), false)
    scheduler.notify("job")
    assert.equal(scheduler.tick(), false)

    h.clock.job = false
    h.clock.turn = true
    scheduler.notify("turn")
    assert.equal(scheduler.tick(), false)

    h.clock.turn = false
    h.clock.paused = true
    scheduler.notify("focus")
    assert.equal(scheduler.tick(), false)
    scheduler.notify("proposal")
    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.tick(), false)

    assert.deepEqual(
      scheduler.activity().ticksBySource,
      { turn: 1, job: 2, focus: 1, proposal: 1, ticker: 1 },
      "a bare tick is the ticker, and a job wake counts every time it opens a window",
    )
    assert.deepEqual(scheduler.activity().skipped, {
      turnRunning: 1,
      jobRunning: 2,
      overBudget: 3,
      cooldown: 0,
      other: 0,
    })
    assert.deepEqual(skipLines(h), [
      "scheduler skipped: job running (from job)",
      "scheduler skipped: turn or job running (from turn)",
    ])
  } finally {
    scheduler.stop()
  }
})

test("the source never changes what the scheduler decides", () => {
  const outcomes = (["job", "turn"] as const).map((source) => {
    const h = harness([item("f1")])
    const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      h.clock.turn = true
      scheduler.notify(source)
      const dispatched = scheduler.tick()
      const activity = scheduler.activity()
      return {
        dispatched,
        starts: h.starts.length,
        reason: activity.lastSkipReason,
        skipped: activity.skipped,
        line: skipLines(h)[0],
        ticks: activity.ticksBySource,
      }
    } finally {
      scheduler.stop()
    }
  })

  assert.equal(outcomes[0].dispatched, false, "a running turn still holds the tick")
  assert.equal(outcomes[1].dispatched, false, "and the same hold applies when a turn woke the tick")
  assert.equal(outcomes[0].starts, 0)
  assert.equal(outcomes[1].starts, 0)
  assert.equal(outcomes[0].reason, "turnRunning")
  assert.equal(outcomes[1].reason, "turnRunning")
  assert.deepEqual(outcomes[0].skipped, { ...ZERO_SKIPS, turnRunning: 1 })
  assert.deepEqual(outcomes[1].skipped, outcomes[0].skipped, "the reason, not the source, fills the buckets")
  assert.equal(outcomes[0].line, "scheduler skipped: turn or job running (from job)")
  assert.equal(outcomes[1].line, "scheduler skipped: turn or job running (from turn)")
  assert.deepEqual(outcomes[0].ticks, { ...ZERO_TICKS, job: 1 })
  assert.deepEqual(outcomes[1].ticks, { ...ZERO_TICKS, turn: 1 })
})
