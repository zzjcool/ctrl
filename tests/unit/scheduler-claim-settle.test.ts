import assert from "node:assert/strict"
import { test } from "node:test"
import type { BlockedRef, FocusItem, SchedulerDeps } from "../../src/server/scheduler.ts"
import {
  SCHEDULER_PUMP_CLAIM_MS,
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDay,
} from "../../src/server/scheduler.ts"

const NOW = Date.parse("2026-11-28T10:00:00.000Z")

const DAY = schedulerDay(NOW)

function refId(ref: BlockedRef): string {
  if (ref.kind === "user") return ref.note
  if (ref.kind === "signal") return ref.name
  return ref.id
}

function item(id: string): FocusItem {
  return { id, text: `条目 ${id}`, state: "open", updatedAt: "2026-11-20T00:00:00.000Z" }
}

interface Bench {
  deps: SchedulerDeps
  items: FocusItem[]
  now: number
  attempts: Map<string, number>
  logs: string[]
  dispatches: string[]
  pending: Array<{ resolve: (jobId: string) => void; reject: (error: Error) => void }>
}

function bench(): Bench {
  const items: FocusItem[] = []
  const attempts = new Map<string, number>()
  const logs: string[] = []
  const dispatches: string[] = []
  const pending: Bench["pending"] = []
  const self: Bench = {
    deps: {
      now: () => self.now,
      listFocus: () => items,
      resolveRef: (ref) => ({ kind: ref.kind, id: refId(ref), met: true, detail: "met" }),
      budget: () => schedulerBudgetState(0, 0, 1_000_000),
      dispatch: (focusId: string) => {
        dispatches.push(focusId)
        return new Promise<string | undefined>((resolve, reject) => {
          pending.push({ resolve, reject })
        })
      },
      slots: () => ({ running: 0, max: 3 }),
      log: (line) => {
        logs.push(line)
      },
      readAttempts: (id, day) => attempts.get(schedulerAttemptKey(id, day)) ?? 0,
      writeAttempts: (id, day, n) => {
        attempts.set(schedulerAttemptKey(id, day), n)
      },
      markExhausted: () => undefined,
      readFailures: () => 0,
      writeFailures: () => undefined,
      readDispatches: () => 0,
      writeDispatches: () => undefined,
      clearExhausted: () => undefined,
    },
    items,
    now: NOW,
    attempts,
    logs,
    dispatches,
    pending,
  }
  return self
}

function schedulerFor(h: Bench) {
  return createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 3, tickMs: 0 })
}

function attemptsFor(h: Bench, id: string): number {
  return h.attempts.get(schedulerAttemptKey(id, DAY)) ?? 0
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test("a dispatch that lands after its claim expired is never counted twice", async () => {
  const h = bench()
  h.items.push(item("f1"))
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"], "the pending claim is in flight")
    assert.equal(attemptsFor(h, "f1"), 0, "nothing is booked until the worker really starts")

    h.now += SCHEDULER_PUMP_CLAIM_MS + 1
    scheduler.tick()
    assert.equal(h.dispatches.length, 2, "the released item is retried in the same tick")
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"], "the retry owns the claim now")
    assert.equal(attemptsFor(h, "f1"), 0)

    h.pending[0]?.resolve("job-late")
    await flush()
    assert.equal(attemptsFor(h, "f1"), 0, "a released claim never books an attempt when it lands late")
    assert.doesNotMatch(h.logs.join("\n"), /job-late/u, "the late worker is not adopted")
    assert.equal(
      scheduler.tick(),
      false,
      "the live retry still holds the single outstanding balance, so nothing else is dispatched",
    )

    h.pending[1]?.resolve("job-retry")
    await flush()
    assert.equal(attemptsFor(h, "f1"), 1, "the live claim books exactly one attempt")
    assert.match(h.logs.join("\n"), /started worker job-retry on f1/u)
  } finally {
    scheduler.stop()
  }
})

test("a rejected pending dispatch settles the balance instead of leaking it", async () => {
  const h = bench()
  h.items.push(item("f1"))
  const scheduler = schedulerFor(h)
  try {
    scheduler.tick()
    assert.equal(h.dispatches.length, 1, "the focus was offered to the dispatch once")
    h.pending[0]?.reject(new Error("the worktree could not be created"))
    await flush()
    assert.match(h.logs.join("\n"), /the worktree could not be created/u)
    assert.equal(attemptsFor(h, "f1"), 0, "a worker that never started books no attempt")
    assert.deepEqual(scheduler.activity().pump.claimed, [], "the settlement releases the claim")
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.match(h.logs.join("\n"), /stays ready for the next tick/u, "the focus is left for the next tick")
  } finally {
    scheduler.stop()
  }
})

test("an expired claim is released even when nothing is ready to pump", () => {
  const h = bench()
  h.items.push(item("f1"))
  const scheduler = schedulerFor(h)
  try {
    scheduler.tick()
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])
    h.items.length = 0
    h.items.push({ ...item("f1"), blockedBy: [{ kind: "user", note: "等人拍板" }] })
    h.deps.resolveRef = (ref) => ({ kind: ref.kind, id: refId(ref), met: false, detail: "waiting" })
    h.now += SCHEDULER_PUMP_CLAIM_MS + 1
    scheduler.tick()
    assert.deepEqual(scheduler.activity().pump.claimed, [], "releaseClaims runs before the empty-ready return")
    assert.match(h.logs.join("\n"), /claim expired/u)
  } finally {
    scheduler.stop()
  }
})
