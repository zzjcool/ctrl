import assert from "node:assert/strict"
import { test } from "node:test"
import type { BlockedRef, FocusItem } from "../../src/kernel/focus/types.ts"
import { createScheduler } from "../../src/server/scheduler.ts"
import type { SchedulerDeps, SchedulerSlots } from "../../src/server/scheduler.ts"
import { schedulerBudgetState } from "../../src/kernel/schedule/budget.ts"

const NOW = new Date("2026-12-01T09:00:00.000Z").getTime()

interface Clock {
  now: number
  slots: SchedulerSlots
  attempts: Map<string, number>
  failures: Map<string, number>
}

interface Bench {
  deps: SchedulerDeps
  clock: Clock
  dispatches: string[]
  attentions: Array<{ focusId: string; kind: string; summary: string }>
  cleared: string[]
  logs: string[]
  slots: { current: SchedulerSlots }
}

function refId(ref: BlockedRef): string {
  if (ref.kind === "signal") return ref.name
  if (ref.kind === "condition") return ref.id
  if (ref.kind === "user") return ref.id ?? ref.note
  return ref.id
}

function item(id: string, extra: Partial<FocusItem> = {}): FocusItem {
  return {
    id,
    text: `做掉 ${id}`,
    title: `做掉 ${id}`,
    state: "open",
    updatedAt: new Date(NOW - 60_000).toISOString(),
    ...extra,
  }
}

function bench(items: FocusItem[], opts: { dispatch?: boolean } = {}): Bench {
  const clock: Clock = { now: NOW, slots: { running: 0, max: 3 }, attempts: new Map(), failures: new Map() }
  const dispatches: string[] = []
  const attentions: Array<{ focusId: string; kind: string; summary: string }> = []
  const cleared: string[] = []
  const logs: string[] = []
  const slots = { current: clock.slots }
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: (ref) => ({ kind: ref.kind, id: refId(ref), met: true, detail: "met" }),
    budget: () => schedulerBudgetState(0, 0, 0),
    dispatch: (focusId) => {
      if (opts.dispatch === false) return undefined
      dispatches.push(focusId)
      return `20261201T000000Z-${focusId.slice(0, 6)}`
    },
    slots: () => slots.current,
    noteAttention: (input) => {
      attentions.push({ focusId: input.focusId, kind: input.kind, summary: input.summary })
    },
    clearAttention: (focusId) => {
      cleared.push(focusId)
    },
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (focusId) => clock.attempts.get(focusId) ?? 0,
    writeAttempts: (focusId, _day, n) => {
      clock.attempts.set(focusId, n)
    },
    markExhausted: () => {},
    readFailures: (focusId) => clock.failures.get(focusId) ?? 0,
    writeFailures: (focusId, _day, n) => {
      clock.failures.set(focusId, n)
    },
    readDispatches: () => 0,
    writeDispatches: () => {},
    clearExhausted: () => {},
  }
  return { deps, clock, dispatches, attentions, cleared, logs, slots }
}

test("a ready focus goes out to a worker on the first tick", () => {
  const h = bench([item("foc-1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0 })
  assert.equal(scheduler.tick(), true)
  assert.deepEqual(h.dispatches, ["foc-1"], "the worker is started straight away")
  assert.ok(
    h.logs.some((line) => line.includes("scheduler pump started worker")),
    "the pump reports the worker it started",
  )
  assert.deepEqual(h.attentions, [], "a dispatched focus needs no attention")
})

test("the scheduler has no way to ask the main conversation to do the work", () => {
  const h = bench([item("foc-1")])
  assert.equal("start" in (h.deps as unknown as Record<string, unknown>), false, "the wake-the-agent dependency is gone")
  assert.equal("turnRunning" in (h.deps as unknown as Record<string, unknown>), false, "a running turn cannot gate the pump")
  assert.equal("jobRunning" in (h.deps as unknown as Record<string, unknown>), false, "a running job cannot gate the pump")
})

test("a full worker slot waits quietly instead of reaching for the agent", () => {
  const h = bench([item("foc-1")])
  h.slots.current = { running: 3, max: 3 }
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0 })
  assert.equal(scheduler.tick(), false)
  assert.deepEqual(h.dispatches, [], "no worker when every slot is busy")
  assert.deepEqual(h.attentions, [], "a busy slot is not a human decision")
  assert.equal(scheduler.activity().pump.lastReason, "no-slot")
  assert.ok(
    h.logs.some((line) => line.includes("scheduler pump skipped: no-slot")),
    "the wait is logged once per tick",
  )
})

test("an exhausted quota parks the focus on the human, not on a turn", () => {
  const h = bench([item("foc-1")])
  h.clock.attempts.set("foc-1", 3)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, maxAttemptsPerDay: 3 })
  assert.equal(scheduler.tick(), false)
  assert.deepEqual(h.dispatches, [])
  assert.equal(h.attentions.length, 1)
  assert.equal(h.attentions[0]?.focusId, "foc-1")
  assert.equal(h.attentions[0]?.kind, "blocked_user")
  assert.match(h.attentions[0]?.summary ?? "", /派单次数已经用完/u)
  assert.equal(scheduler.activity().pump.lastReason, "all-exhausted")
})

test("a focus that keeps failing back off to the human", () => {
  const h = bench([item("foc-1")])
  h.clock.failures.set("foc-1", 2)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, pumpBackoff: 2 })
  assert.equal(scheduler.tick(), false)
  assert.deepEqual(h.dispatches, [])
  assert.equal(h.attentions[0]?.kind, "blocked_user")
  assert.match(h.attentions[0]?.summary ?? "", /连续 2 次派单失败/u)
  assert.equal(scheduler.activity().pump.lastReason, "backed-off")
})

test("a starting worker clears the old attention so a later stall can speak again", () => {
  const h = bench([item("foc-1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0 })
  scheduler.tick()
  assert.deepEqual(h.cleared, ["foc-1"])
})

test("a dispatch that cannot start keeps the focus ready for the next tick", () => {
  const h = bench([item("foc-1")], { dispatch: false })
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0 })
  assert.equal(scheduler.tick(), false)
  assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
  assert.equal(scheduler.activity().skipped.other, 1)
  assert.deepEqual(h.attentions, [], "a failing dispatch is retried before it becomes a human decision")
  assert.ok(h.logs.some((line) => line.includes("stays ready for the next tick")))
})

test("the slots are read fresh on every tick so a freed worker is used at once", () => {
  const h = bench([item("foc-1"), item("foc-2")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, cooldownMs: 0 })
  h.slots.current = { running: 3, max: 3 }
  assert.equal(scheduler.tick(), false)
  h.slots.current = { running: 0, max: 3 }
  assert.equal(scheduler.tick(), true)
  assert.deepEqual(h.dispatches, ["foc-1"])
})

test("an item with unconsumed revisions is dispatched before an older plain item", () => {
  const h = bench([
    item("foc-plain", { updatedAt: new Date(NOW - 600_000).toISOString() }),
    item("foc-waiting", { updatedAt: new Date(NOW - 60_000).toISOString(), pendingRevisions: 2 }),
  ])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, cooldownMs: 0 })
  assert.equal(scheduler.tick(), true)
  assert.deepEqual(h.dispatches, ["foc-waiting"], "the unread words are consumed before anything older")
})

test("a dispatch binds the pending revisions to the worker it started and hands them to the task book", () => {
  const h = bench([item("foc-1")])
  const revisions: Array<{ focusId: string; jobId: string; revisionIds: string[] }> = []
  const taskSeen: string[] = []
  const deps = {
    ...h.deps,
    dispatch: (focusId: string, task: string) => {
      taskSeen.push(task)
      return "20261201T000000Z-foc001"
    },
    listRevisions: () => [
      {
        id: "rev-1",
        focusId: "foc-1",
        kind: "append" as const,
        text: "别忘了把截图贴上",
        status: "pending" as const,
        createdAt: "2026-12-01T08:00:00.000Z",
      },
    ],
    bindRevisions: (focusId: string, jobId: string, revisionIds: readonly string[]) => {
      revisions.push({ focusId, jobId, revisionIds: [...revisionIds] })
    },
  }
  const scheduler = createScheduler(deps, { debounceMs: 0, tickMs: 0, cooldownMs: 0 })
  assert.equal(scheduler.tick(), true)
  assert.match(taskSeen[0] ?? "", /这次必须落实的新增修订（还没人做过/u)
  assert.match(taskSeen[0] ?? "", /别忘了把截图贴上/u)
  assert.deepEqual(revisions, [{ focusId: "foc-1", jobId: "20261201T000000Z-foc001", revisionIds: ["rev-1"] }])
})
