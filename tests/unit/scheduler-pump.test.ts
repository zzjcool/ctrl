import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { clearFocusExhausted, getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import {
  FOCUS_NOT_DISPATCHABLE_REASONS,
  SCHEDULER_PUMP_CLAIM_MS,
  agentOwnedState,
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDay,
  schedulerDispatchKey,
  schedulerExhaustedNote,
  schedulerExhaustedWhy,
  schedulerFailureKey,
  pumpableState,
  schedulableState,
  schedulerReadiness,
  schedulerWorkerTask,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
  type SchedulerDispatchPath,
} from "../../src/server/scheduler.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const BUDGET = 1_000_000

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function item(id: string, overrides: Partial<FocusItem> = {}): FocusItem {
  return {
    id,
    text: `条目 ${id}`,
    state: "open",
    updatedAt: "2026-11-20T00:00:00.000Z",
    ...overrides,
  }
}

function refKey(ref: BlockedRef): string {
  if (ref.kind === "user") return ref.note
  if (ref.kind === "signal") return ref.name
  return ref.id
}

function resolver(met: Record<string, boolean> = {}): (ref: BlockedRef) => ResolvedRef {
  return (ref) => {
    const id = refKey(ref)
    const ok = met[id] === true
    return { kind: ref.kind, id, met: ok, detail: ok ? "met" : "not met" }
  }
}

const WAITING: Partial<FocusItem> = { blockedBy: [{ kind: "user", note: "等用户拍板" }] }

interface Clock {
  now: number
  running: number
  max: number
  billable: number
  limit: number
}

interface Dispatched {
  focusId: string
  task: string
  path?: SchedulerDispatchPath
}

interface Attended {
  focusId: string
  kind: string
  summary: string
}

interface Harness {
  deps: SchedulerDeps
  items: FocusItem[]
  clock: Clock
  dispatches: Dispatched[]
  liveJobs: Set<string>
  logs: string[]
  attempts: Map<string, number>
  failures: Map<string, number>
  workerCounts: Map<string, number>
  exhausted: Array<{ id: string; why: string }>
  cleared: string[]
  attentions: Attended[]
  clearedAttention: string[]
}

interface HarnessOptions {
  selfEditBusy?: () => boolean
  dispatch?: (
    focusId: string,
    task: string,
    path?: SchedulerDispatchPath,
  ) => string | undefined | Promise<string | undefined>
}

function harness(items: FocusItem[], met: Record<string, boolean> = {}, opts: HarnessOptions = {}): Harness {
  const clock: Clock = { now: NOW, running: 1, max: 3, billable: 0, limit: BUDGET }
  const dispatches: Dispatched[] = []
  const liveJobs = new Set<string>()
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const failures = new Map<string, number>()
  const workerCounts = new Map<string, number>()
  const exhausted: Array<{ id: string; why: string }> = []
  const cleared: string[] = []
  const attentions: Attended[] = []
  const clearedAttention: string[] = []
  const dispatch = (
    focusId: string,
    task: string,
    path?: SchedulerDispatchPath,
  ): string | undefined | Promise<string | undefined> => {
    if (opts.dispatch !== undefined) return opts.dispatch(focusId, task, path)
    dispatches.push({ focusId, task, path })
    const jobId = `job-${dispatches.length}`
    liveJobs.add(jobId)
    return jobId
  }
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: resolver(met),
    budget: () => schedulerBudgetState(clock.billable, clock.billable, clock.limit),
    dispatch,
    selfEditBusy: () => opts.selfEditBusy?.() === true,
    jobAlive: (jobId) => liveJobs.has(jobId),
    noteAttention: (input) => {
      attentions.push({ focusId: input.focusId, kind: input.kind, summary: input.summary })
    },
    clearAttention: (focusId) => {
      clearedAttention.push(focusId)
    },
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (id, day) => attempts.get(schedulerAttemptKey(id, day)) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(schedulerAttemptKey(id, day), n)
    },
    markExhausted: (id, why) => {
      exhausted.push({ id, why })
    },
    slots: () => ({ running: clock.running, max: clock.max }),
    readFailures: (id, day) => failures.get(schedulerFailureKey(id, day)) ?? 0,
    writeFailures: (id, day, n) => {
      failures.set(schedulerFailureKey(id, day), n)
    },
    readDispatches: (id, day) => workerCounts.get(schedulerDispatchKey(id, day)) ?? 0,
    writeDispatches: (id, day, n) => {
      workerCounts.set(schedulerDispatchKey(id, day), n)
    },
    clearExhausted: (id) => {
      cleared.push(id)
    },
  }
  return {
    deps,
    items,
    clock,
    dispatches,
    liveJobs,
    logs,
    attempts,
    failures,
    workerCounts,
    exhausted,
    cleared,
    attentions,
    clearedAttention,
  }
}

function attemptsFor(h: Harness, id: string, day: string = schedulerDay(h.clock.now)): number {
  return h.attempts.get(schedulerAttemptKey(id, day)) ?? 0
}

function failuresFor(h: Harness, id: string, day: string = schedulerDay(h.clock.now)): number {
  return h.failures.get(schedulerFailureKey(id, day)) ?? 0
}

function workersFor(h: Harness, id: string, day: string = schedulerDay(h.clock.now)): number {
  return h.workerCounts.get(schedulerDispatchKey(id, day)) ?? 0
}

function pumpLines(h: Harness): string[] {
  return h.logs.filter((line) => line.startsWith("scheduler pump"))
}

function schedulerFor(
  h: Harness,
  opts: {
    cooldownMs?: number
    maxAttemptsPerDay?: number
    pumpWakesPerDay?: number
  } = {},
) {
  return createScheduler(h.deps, {
    debounceMs: 0,
    cooldownMs: opts.cooldownMs ?? 0,
    maxAttemptsPerDay: opts.maxAttemptsPerDay ?? 3,
    tickMs: 0,
    ...(opts.pumpWakesPerDay === undefined ? {} : { pumpWakesPerDay: opts.pumpWakesPerDay }),
  })
}

test("a free worker slot dispatches the ready focus to a worker", () => {
  const h = harness([item("f1"), item("f2")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the dispatch counts as a dispatch")
    assert.equal(h.dispatches.length, 1, "one worker is started")
    assert.equal(h.dispatches[0].focusId, "f1", "the top ranked ready focus goes out first")
    const pump = scheduler.activity().pump
    assert.equal(pump.enabled, true)
    assert.equal(pump.workersStarted, 1)
    assert.equal(pump.pumped, 1)
    assert.equal(pump.lastReason, null, "a worker dispatch is not a skip")
    assert.equal(pump.lastPumpAt, NOW)
    assert.deepEqual(pump.claimed, ["f1"], "the dispatched focus stays in flight")
    assert.match(
      h.logs.join("\n"),
      /scheduler pump started worker job-1 on f1 from ticker \(slot 1\/3, attempt 1\/3\)/u,
      "the dispatch names the job and the slot",
    )
  } finally {
    scheduler.stop()
  }
})

test("an idle scheduler dispatches a worker on its own", () => {
  const h = harness([item("f1"), item("f2")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1, "a fully idle scheduler starts a worker on its own")
    assert.equal(h.dispatches[0].focusId, "f1", "the top ranked ready focus goes to the worker")
    assert.equal(attemptsFor(h, "f1"), 1, "the worker is charged to the one focus it advances")
    assert.equal(attemptsFor(h, "f2"), 0, "an untouched focus is never charged")
    assert.equal(scheduler.stats().dispatched, 1)
    const pump = scheduler.activity().pump
    assert.equal(pump.workersStarted, 1)
    assert.equal(pump.pumped, 1)
    assert.equal(pump.lastReason, null, "a worker dispatch is not a skip")
    assert.deepEqual(pump.claimed, ["f1"])
    assert.match(h.logs.join("\n"), /scheduler pump started worker job-1 on f1 from ticker/u)
  } finally {
    scheduler.stop()
  }
})

test("the claim is released once the dispatched worker exits", () => {
  const h = harness([item("f1"), item("f2")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true, "another free slot takes the next focus")
    assert.deepEqual(
      h.dispatches.map((entry) => entry.focusId),
      ["f1", "f2"],
      "the second dispatch goes to the other focus",
    )
    h.liveJobs.delete("job-1")
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches[2]?.focusId, "f1", "a finished worker frees its focus again")
    assert.ok(
      h.logs.some((line) => line.includes("claim released — worker job-1 for f1 is gone")),
      "the release is logged",
    )
  } finally {
    scheduler.stop()
  }
})

test("a full worker slot waits for the next tick without reaching for the agent", () => {
  const h = harness([item("f1")])
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.dispatches.length, 0, "no worker is started while every slot is busy")
    assert.deepEqual(h.attentions, [], "a busy slot is not a human decision")
    const pump = scheduler.activity().pump
    assert.equal(pump.workersStarted, 0)
    assert.equal(pump.lastReason, "no-slot")
    assert.equal(attemptsFor(h, "f1"), 0, "a tick that starts nothing charges nothing")
    assert.ok(
      h.logs.includes("scheduler pump skipped: no-slot (1 ready, 1 pumpable, slot 3/3)"),
      h.logs.join("\n"),
    )
  } finally {
    scheduler.stop()
  }
})

test("no worker capability waits quietly and says no-worker", () => {
  const h = harness([item("f1")])
  h.clock.max = 0
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.dispatches.length, 0)
    assert.deepEqual(h.attentions, [], "a missing worker is not a human decision")
    assert.equal(scheduler.activity().pump.lastReason, "no-worker")
    assert.ok(
      h.logs.includes("scheduler pump skipped: no-worker (1 ready, 1 pumpable, slot 1/0)"),
      h.logs.join("\n"),
    )
  } finally {
    scheduler.stop()
  }
})

test("a throwing dispatch keeps the tick alive and the focus ready", () => {
  const h = harness([item("f1")], {}, {
    dispatch: () => {
      throw new Error("pi binary not found")
    },
  })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "the tick does not propagate the dispatch failure")
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.ok(
      h.logs.includes("scheduler pump could not start a worker for f1: pi binary not found"),
      "the failure is logged",
    )
    assert.ok(h.logs.some((line) => line.includes("stays ready for the next tick")), h.logs.join("\n"))
    assert.equal(attemptsFor(h, "f1"), 0, "a worker that never started charges nothing")
    assert.equal(scheduler.activity().skipped.other, 1, "the refusal lands in the other bucket")
    assert.deepEqual(h.attentions, [], "a refusal is retried, not handed to a human")
  } finally {
    scheduler.stop()
  }
})

test("a refused dispatch says dispatch-failed and leaves the focus ready", () => {
  const h = harness([item("f1")], {}, { dispatch: () => undefined })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.equal(scheduler.activity().pump.workersStarted, 0)
    assert.equal(scheduler.activity().skipped.other, 1, "the refused dispatch lands in the other bucket")
    assert.deepEqual(scheduler.activity().pump.wakeFallbacks, {}, "no reason is counted as a wake fallback")
    assert.deepEqual(h.attentions, [], "a failing dispatch is retried before it becomes a human decision")
  } finally {
    scheduler.stop()
  }
})

test("a slow dispatch claims the focus before the job id exists", async () => {
  const calls: string[] = []
  let release: (jobId: string | undefined) => void = () => undefined
  const h = harness(
    [item("f1")],
    {},
    {
      dispatch: (focusId) => {
        calls.push(focusId)
        return new Promise<string | undefined>((resolve) => {
          release = resolve
        })
      },
    },
  )
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the tick does not wait for the worktree")
    assert.deepEqual(
      scheduler.activity().pump.claimed,
      ["f1"],
      "the claim is set while the job id is still missing",
    )
    assert.equal(scheduler.activity().pump.workersStarted, 0, "no worker is counted before the job id exists")
    assert.equal(scheduler.tick(), false, "a tick during the worktree wait starts nothing")
    assert.equal(calls.length, 1, "the same focus is never dispatched twice")
    release("job-1")
    await new Promise((done) => setTimeout(done, 0))
    assert.equal(scheduler.activity().pump.workersStarted, 1, "the settled job is counted once")
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"], "the claim now holds the job id")
    assert.match(
      h.logs.join("\n"),
      /scheduler pump started worker job-1 on f1 from ticker/u,
      "the dispatch line names the worker",
    )
  } finally {
    scheduler.stop()
  }
})

test("a dispatch that cannot isolate its cwd leaves the focus ready instead of running in place", async () => {
  const h = harness([item("f1")], {}, { dispatch: () => Promise.resolve(undefined) })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the tick hands the slow dispatch off instead of blocking")
    await new Promise((done) => setTimeout(done, 0))
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.equal(scheduler.activity().pump.workersStarted, 0)
    assert.equal(attemptsFor(h, "f1"), 0, "a worker that never started charges no attempt")
    assert.equal(failuresFor(h, "f1"), 1, "the refusal counts one failure")
    assert.deepEqual(scheduler.activity().pump.claimed, [], "the settlement releases the claim")
    assert.ok(h.logs.some((line) => line.includes("stays ready for the next tick")), h.logs.join("\n"))
  } finally {
    scheduler.stop()
  }
})

test("a dispatch promise that rejects leaves the focus ready", async () => {
  const h = harness([item("f1")], {}, { dispatch: () => Promise.reject(new Error("no branch today")) })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    await new Promise((done) => setTimeout(done, 0))
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.match(h.logs.join("\n"), /could not start a worker for f1: no branch today/u)
    assert.equal(attemptsFor(h, "f1"), 0, "a rejected dispatch charges no attempt")
    assert.deepEqual(h.attentions, [], "a rejection is retried before it becomes a human decision")
  } finally {
    scheduler.stop()
  }
})

test("one pump charges exactly one focus with three ready candidates", () => {
  const h = harness([item("f1"), item("f2"), item("f3")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.equal(attemptsFor(h, "f1"), 1, "the dispatched focus is charged")
    assert.equal(attemptsFor(h, "f2"), 0, "an untouched focus is never charged")
    assert.equal(attemptsFor(h, "f3"), 0)
    assert.equal(workersFor(h, "f1"), 1)
    assert.equal(workersFor(h, "f2"), 0)
    assert.equal(h.exhausted.length, 0, "nothing hits the cap on the first attempt")
  } finally {
    scheduler.stop()
  }
})

test("a tick that cannot start a worker charges no focus at all", () => {
  const h = harness([item("f1"), item("f2"), item("f3")])
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.dispatches.length, 0)
    assert.equal(attemptsFor(h, "f1"), 0)
    assert.equal(attemptsFor(h, "f2"), 0)
    assert.equal(attemptsFor(h, "f3"), 0)
    assert.deepEqual(h.attentions, [], "a busy slot is no human decision")
  } finally {
    scheduler.stop()
  }
})

test("an enormous token spend does not stop the pump", () => {
  const h = harness([item("f1")])
  h.clock.billable = 9_999_999
  h.clock.limit = 10_000_000
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the pump has no token budget of its own")
    assert.equal(h.dispatches.length, 1)
    assert.equal(scheduler.activity().pump.workersStarted, 1)
    assert.equal(
      Object.hasOwn(scheduler.activity().pump, "tokenBudget"),
      false,
      "the pump state no longer exposes a token budget",
    )
    const source = readFileSync(path.join(repoRoot, "src/server/scheduler.ts"), "utf8")
    assert.equal(source.includes("budget-stop"), false, "the budget-stop reason is gone")
    assert.equal(source.includes("pumpTokenBudget"), false, "the pump token option is gone")
  } finally {
    scheduler.stop()
  }
})

test("a focus already dispatched is not dispatched twice while its worker runs", () => {
  const h = harness([item("f1")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "the in-flight focus cannot be claimed again")
    assert.equal(h.dispatches.length, 1, "no duplicate worker is started")
    assert.equal(scheduler.activity().pump.lastReason, "already-pumping")
    assert.equal(attemptsFor(h, "f1"), 1, "an in-flight focus is charged once")
  } finally {
    scheduler.stop()
  }
})

test("a gated claim expires so a lost worker cannot stop the pump forever", () => {
  const h = harness([item("f1")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "a worker that never reports back keeps its claim")
    h.clock.now += SCHEDULER_PUMP_CLAIM_MS
    assert.equal(scheduler.tick(), true, "a claim that never released cannot stop the pump forever")
    assert.equal(h.dispatches.length, 2)
    assert.ok(h.logs.some((line) => line.includes("scheduler pump claim expired")), "the expiry is logged")
  } finally {
    scheduler.stop()
  }
})

test("a focus out of daily attempts stops dispatching while the others keep going", () => {
  const h = harness([item("f1"), item("f2")])
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.equal(h.dispatches[0].focusId, "f2", "the spent focus is not dispatched again")
    assert.equal(attemptsFor(h, "f1"), 3, "the spent focus keeps its count")
    assert.equal(attemptsFor(h, "f2"), 1)

    h.clock.now += 1_000
    h.liveJobs.delete("job-1")
    h.items.length = 0
    h.items.push(item("f1"))
    assert.equal(scheduler.tick(), false, "nothing pumpable parks the focus on a human")
    assert.equal(h.dispatches.length, 1, "no worker is started for an exhausted focus")
    const quiet = scheduler.activity().pump
    assert.equal(quiet.lastReason, "all-exhausted")
    assert.equal(quiet.ready, 1, "the exhausted focus is still ready")
    assert.equal(quiet.pumpable, 0, "but nothing can be dispatched")
    assert.equal(h.attentions.length, 1, "the exhausted focus is handed to a human")
    assert.equal(h.attentions[0]?.focusId, "f1")
    assert.equal(h.attentions[0]?.kind, "blocked_user")
    assert.match(h.attentions[0]?.summary ?? "", /派单次数已经用完/u)
    assert.equal(pumpLines(h).filter((line) => line.includes("all-exhausted")).length, 1)
  } finally {
    scheduler.stop()
  }
})

test("two consecutive failures back one focus off while another still dispatches", () => {
  const h = harness([item("f1"), item("f2")])
  h.failures.set(schedulerFailureKey("f1", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.equal(h.dispatches[0].focusId, "f2", "a backed-off focus is skipped")
    assert.equal(attemptsFor(h, "f1"), 0, "a backed-off focus is not charged")
    assert.equal(attemptsFor(h, "f2"), 1)

    h.liveJobs.delete("job-1")
    h.items.length = 0
    h.items.push(item("f1"))
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "a backed-off focus alone parks on a human")
    assert.equal(scheduler.activity().pump.lastReason, "backed-off")
    assert.equal(h.dispatches.length, 1)
    assert.equal(h.attentions.length, 1, "the backed-off focus is handed to a human")
    assert.match(h.attentions[0]?.summary ?? "", /连续 2 次派单失败/u)

    const tomorrow = new Date(h.clock.now)
    tomorrow.setHours(24, 0, 1, 0)
    h.clock.now = tomorrow.getTime()
    assert.equal(scheduler.tick(), true, "a new local day clears the backoff")
    assert.equal(h.dispatches.length, 2)
  } finally {
    scheduler.stop()
  }
})

test("the worker task book carries the focus context and the check-first order", () => {
  const h = harness([
    item("f1", {
      text: "把 pump 改成直接派 worker",
      why: "用户要自动推进，不要叫醒他自己挑",
      accept: "npm test 全绿并且 worker 真的起来了",
      evidence: ["今天计费 714k", { kind: "job", id: "20261127T154414Z" }],
    }),
  ])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    const task = h.dispatches[0].task
    assert.match(task, /把 pump 改成直接派 worker/u, "the focus text is in the task")
    assert.match(task, /用户要自动推进，不要叫醒他自己挑/u, "why is in the task")
    assert.match(task, /npm test 全绿并且 worker 真的起来了/u, "accept is in the task")
    assert.match(task, /今天计费 714k/u, "the evidence lines are in the task")
    assert.match(task, /job 20261127T154414Z/u, "typed evidence keeps its kind")
    assert.match(task, /动手前先核实这件事是不是已经做完了/u, "the worker checks the现状 first")
    assert.match(task, /如果已经做完，直接报告「已完成」并给出证据/u, "finished work is reported, not redone")
    assert.match(task, /不要照着笔记重做或加码/u)
    assert.deepEqual([/该推进的直接推进/u.test(task), /停下来把岔路和你的建议写进输出/u.test(task), /ask_user/u.test(task), /不要问人|不要等批准/u.test(task)], [true, true, true, false], "a worker hands a fork only the human can settle to ask_user instead of waiting for approval")
  } finally {
    scheduler.stop()
  }
})

test("a focus that changes code goes out as a self-edit, not as an unprotected delegate", () => {
  const h = harness([item("f1", { text: "把 pump 派单改成走 self_edit" })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1, "the focus still goes out to a worker")
    assert.equal(
      h.dispatches[0]?.path,
      "self-edit",
      "a focus with no read-only or manual-merge declaration changes code, so it goes through the gate",
    )
    assert.match(h.dispatches[0]?.task ?? "", /把 pump 派单改成走 self_edit/u, "the task book is unchanged")
  } finally {
    scheduler.stop()
  }
})

test("a declared read-only focus still goes out as a delegate", () => {
  const h = harness([item("f1", { text: "只读：量一下 390 宽度下正文的字号" })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches[0]?.path, "delegate")
  } finally {
    scheduler.stop()
  }
})

test("a declared manual merge focus still goes out as a delegate", () => {
  const h = harness([item("f1", { text: "手工合并：核一遍 self/20261128-025053 再合进 main" })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches[0]?.path, "delegate")
  } finally {
    scheduler.stop()
  }
})

test("a busy self-edit holds a code focus back", () => {
  const h = harness([item("f1", { text: "把 pump 派单改成走 self_edit" })], {}, { selfEditBusy: () => true })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "a second self-edit cannot start while one is running")
    assert.deepEqual(h.dispatches, [], "no worker is started")
    assert.equal(scheduler.activity().pump.lastReason, "already-pumping")
  } finally {
    scheduler.stop()
  }
})

test("a read-only focus still goes out while a self-edit is running", () => {
  const h = harness(
    [item("f1", { text: "把 pump 派单改成走 self_edit" }), item("f2", { text: "只读：核一下 focus 面板" })],
    {},
    { selfEditBusy: () => true },
  )
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(
      h.dispatches.map((entry) => entry.focusId),
      ["f2"],
      "the read-only focus does not wait for the self-edit slot",
    )
    assert.equal(h.dispatches[0]?.path, "delegate")
  } finally {
    scheduler.stop()
  }
})

test("a worker task book drops the empty context sections instead of leaving blank labels", () => {
  const text = schedulerWorkerTask(item("f1"))
  assert.match(text, /^要做什么：条目 f1$/mu)
  assert.doesNotMatch(text, /^为什么现在做：/mu)
  assert.doesNotMatch(text, /^任务：/mu)
  assert.doesNotMatch(text, /^已有证据：/mu)
  assert.doesNotMatch(text, /^做完能解锁：/mu)
  assert.match(text, /动手前先核实/u)
})

test("a multi line focus text reaches the worker whole instead of being flattened", () => {
  const text = schedulerWorkerTask(item("f1", { text: "第一步：读 scheduler.ts\n第二步：改成派 worker" }))
  assert.match(text, /）：\n第一步：读 scheduler\.ts\n第二步：改成派 worker/u)
})

test("the worker task book names what finishing the focus unlocks", () => {
  const child = item("f2", { text: "解锁出来的下一步", blockedBy: [{ kind: "focus", id: "f1" }] })
  const text = schedulerWorkerTask(item("f1"), [child])
  assert.match(text, /做完能解锁：解锁出来的下一步/u)
})

test("the attempt count resets at local midnight instead of a rolling window", () => {
  const h = harness([item("f1")])
  const lastMillisecond = new Date(NOW)
  lastMillisecond.setHours(23, 59, 59, 999)
  const firstMillisecond = new Date(lastMillisecond.getTime() + 1)
  assert.notEqual(
    schedulerDay(lastMillisecond.getTime()),
    schedulerDay(firstMillisecond.getTime()),
    "the day flips on the local midnight",
  )
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(lastMillisecond.getTime())), 3)
  const scheduler = schedulerFor(h)
  try {
    h.clock.now = lastMillisecond.getTime()
    assert.equal(scheduler.tick(), false, "the last millisecond of the day parks the focus on a human")
    assert.equal(scheduler.activity().pump.lastReason, "all-exhausted")
    assert.equal(h.attentions.length, 1, "a spent quota is a human decision")

    h.clock.now = firstMillisecond.getTime()
    assert.equal(scheduler.tick(), true, "the new local day opens the quota again")
    assert.equal(attemptsFor(h, "f1", schedulerDay(firstMillisecond.getTime())), 1)
    assert.equal(
      attemptsFor(h, "f1", schedulerDay(lastMillisecond.getTime())),
      3,
      "yesterday keeps its own key and count",
    )
  } finally {
    scheduler.stop()
  }
})

test("a restart keeps today's attempt count instead of starting from zero", () => {
  const h = harness([item("f1")])
  const before = schedulerFor(h)
  try {
    assert.equal(before.tick(), true)
    assert.equal(attemptsFor(h, "f1"), 1)
  } finally {
    before.stop()
  }
  h.liveJobs.clear()
  const after = schedulerFor(h)
  try {
    assert.equal(attemptsFor(h, "f1"), 1, "restarting must not hide the attempts already spent")
    h.clock.now += 1_000
    assert.equal(after.tick(), true)
    assert.equal(attemptsFor(h, "f1"), 2, "the new process continues the same daily count")
    assert.equal(after.activity().pump.pumped, 1, "only the live scheduler counts its own pumps")
  } finally {
    after.stop()
  }
})

test("a focus inside its own cooldown waits while an independent focus goes out", () => {
  const readOnly: Partial<FocusItem> = { text: "只读：核一下 scheduler 的冷却" }
  const h = harness([item("f1", readOnly)])
  const scheduler = schedulerFor(h, { cooldownMs: MINUTE })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1, "the idle scheduler goes straight to a worker")
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])

    h.liveJobs.delete("job-1")
    h.clock.now += 5_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.dispatches.length, 1, "the focus's own cooldown holds it back")
    assert.equal(scheduler.activity().pump.lastReason, "cooldown")
    assert.equal(scheduler.activity().lastSkipReason, "cooldown", "the cooldown is counted as a skip")

    h.items.push(item("f2", readOnly))
    assert.equal(scheduler.tick(), true, "the cooldown of f1 never blocks another focus")
    assert.deepEqual(
      h.dispatches.map((entry) => entry.focusId),
      ["f1", "f2"],
      "an independent focus goes out immediately",
    )

    h.liveJobs.delete("job-2")
    h.items.length = 1
    h.clock.now += MINUTE
    assert.equal(scheduler.tick(), true, "the same focus goes out again once its cooldown passes")
    assert.deepEqual(h.dispatches.map((entry) => entry.focusId), ["f1", "f2", "f1"])
  } finally {
    scheduler.stop()
  }
})

test("a broken slot probe degrades to one log line and starts nothing", () => {
  const h = harness([item("f1")])
  const deps: SchedulerDeps = {
    ...h.deps,
    slots: () => {
      throw new Error("slot probe failed")
    },
  }
  const scheduler = createScheduler(deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 3, tickMs: 0 })
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.dispatches.length, 0)
    assert.ok(
      h.logs.includes("scheduler pump failed: slot probe failed"),
      "a pump failure degrades to one log line",
    )
    assert.deepEqual(h.attentions, [], "a broken probe is no human decision")
    assert.equal(scheduler.stats().dispatched, 0)
  } finally {
    scheduler.stop()
  }
})

test("a scheduler without worker slots is inert instead of reaching for the agent", () => {
  const h = harness([item("f1"), item("f2")])
  const scheduler = createScheduler(
    { ...h.deps, slots: undefined },
    { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 3, tickMs: 0 },
  )
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.dispatches.length, 0, "no worker capability means no worker dispatch")
    const pump = scheduler.activity().pump
    assert.equal(pump.enabled, false, "the pump reports itself disabled")
    assert.equal(pump.pumped, 0)
    assert.equal(pump.lastReason, null, "a disabled pump does not even plan")
    assert.deepEqual(h.attentions, [])
    assert.equal(failuresFor(h, "f1"), 0)
    assert.equal(attemptsFor(h, "f1"), 0)
  } finally {
    scheduler.stop()
  }
})

test("a dispatch at the cap rewrites the quota note and clears the note of the focus it advances", () => {
  const h = harness([item("f1")])
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.exhausted, [{ id: "f1", why: "今日自动调度 3 次未完成，明天自动重试" }])
    assert.deepEqual(h.cleared, [], "a focus below its cap drops yesterday's note only when it is advanced")

    h.liveJobs.delete("job-1")
    h.clock.now += 1_000
    h.attempts.set(schedulerAttemptKey("f2", schedulerDay(NOW)), 0)
    h.items.push(item("f2"))
    scheduler.tick()
    assert.deepEqual(h.cleared, ["f2"], "the advanced focus below the cap clears its stale note")
  } finally {
    scheduler.stop()
  }
})

test("the wake cap is reported but never spent", () => {
  const h = harness([item("f1")])
  h.clock.running = 3
  const scheduler = schedulerFor(h, { pumpWakesPerDay: 1 })
  try {
    assert.equal(scheduler.tick(), false, "a busy slot starts nothing")
    assert.equal(scheduler.activity().pump.wakesToday, 0, "a skipped tick spends no wake budget")
    assert.equal(scheduler.activity().pump.wakeCap, 1, "the cap is still reported as configured")

    h.clock.running = 0
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true, "the worker dispatch is not gated by the wake cap")
    assert.equal(h.dispatches.length, 1)
    assert.equal(scheduler.activity().pump.wakesToday, 0, "a worker dispatch never spends the wake budget either")
  } finally {
    scheduler.stop()
  }
})

test("the api exposes per focus dispatchability with the reason it cannot go today", () => {
  const h = harness([item("f1"), item("f2", WAITING), item("f3"), item("f4")])
  h.attempts.set(schedulerAttemptKey("f3", schedulerDay(NOW)), 3)
  h.failures.set(schedulerFailureKey("f4", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    const idle = scheduler.dispatchability()
    assert.deepEqual(idle.get("f1"), {
      attempts: 0,
      dispatchedToday: 0,
      backedOff: false,
      inFlight: false,
      whyNotDispatchable: null,
    })
    assert.equal(idle.get("f2")?.whyNotDispatchable, "not-ready")
    assert.equal(idle.get("f3")?.whyNotDispatchable, "attempts-exhausted")
    assert.equal(idle.get("f3")?.attempts, 3)
    assert.deepEqual(idle.get("f4"), {
      attempts: 0,
      dispatchedToday: 0,
      backedOff: true,
      inFlight: false,
      whyNotDispatchable: "backed-off",
    })

    assert.equal(scheduler.tick(), true)
    const busy = scheduler.dispatchability()
    assert.equal(busy.get("f1")?.whyNotDispatchable, "in-flight")
    assert.equal(busy.get("f1")?.inFlight, true)
    assert.equal(busy.get("f1")?.attempts, 1)
    assert.equal(busy.get("f1")?.dispatchedToday, 1)

    h.clock.running = 3
    assert.equal(scheduler.dispatchability().get("f1")?.whyNotDispatchable, "in-flight", "in flight wins over no-slot")
    h.liveJobs.clear()
    assert.equal(scheduler.dispatchability().get("f1")?.whyNotDispatchable, "no-slot", "a busy slot blocks it")
    h.clock.running = 0
    assert.equal(scheduler.dispatchability().get("f1")?.whyNotDispatchable, null)
    h.clock.max = 0
    assert.equal(scheduler.dispatchability().get("f1")?.whyNotDispatchable, "no-worker")
  } finally {
    scheduler.stop()
  }
})

test("the api exposes the ready count and the pump reason", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/agent-routes.ts"), "utf8")
  assert.match(source, /pump: activity\.pump/)
  const schedulerSource = readFileSync(path.join(repoRoot, "src/server/scheduler.ts"), "utf8")
  const fillSource = readFileSync(path.join(repoRoot, "src/server/scheduler-fill.ts"), "utf8")
  for (const reason of ["no-slot", "already-pumping", "all-exhausted", "backed-off", "no-worker", "dispatch-failed"]) {
    assert.ok(
      schedulerSource.includes(`"${reason}"`) || fillSource.includes(`"${reason}"`),
      `${reason} must stay part of the reason enum`,
    )
  }
  for (const reason of FOCUS_NOT_DISPATCHABLE_REASONS) {
    assert.ok(schedulerSource.includes(`"${reason}"`), `${reason} must stay part of the focus reason enum`)
  }
  const routes = readFileSync(path.join(repoRoot, "src/server/memory-routes.ts"), "utf8")
  for (const field of ["attempts", "dispatchedToday", "backedOff", "whyNotDispatchable"]) {
    assert.ok(routes.includes(`${field}: dispatchable.${field}`), `${field} must be on every /api/focus item`)
  }
})

test("clearing a stale quota note keeps a why the user wrote", () => {
  const db = openMemoryDb(":memory:")
  const seed = (id: string, why: string) =>
    upsertFocusStrict(db, { id, text: `条目 ${id}`, accept: "面板能用", evidence: ["做到一半"], why })
  try {
    seed("stale", schedulerExhaustedWhy(3))
    seed("mine", "等用户拍板")
    clearFocusExhausted(db, "stale", schedulerExhaustedNote)
    clearFocusExhausted(db, "mine", schedulerExhaustedNote)
    assert.equal(getFocus(db, "stale")?.why, undefined, "the scheduler note is the only thing cleared")
    assert.equal(getFocus(db, "mine")?.why, "等用户拍板", "a user why survives the cleanup")
  } finally {
    db.close()
  }
})

test("the idle path skips a backed-off focus and sends the worker it starts", () => {
  const h = harness([item("f1"), item("f2")])
  h.failures.set(schedulerFailureKey("f1", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.equal(h.dispatches[0].focusId, "f2", "a backed-off focus is skipped")
    assert.match(h.dispatches[0].task, /条目 f2/u)
    assert.doesNotMatch(h.dispatches[0].task, /条目 f1/u)
    assert.equal(attemptsFor(h, "f2"), 1, "the worker is charged to the focus it advances")
    assert.equal(attemptsFor(h, "f1"), 0, "a backed-off focus is not charged")
    assert.equal(failuresFor(h, "f2"), 0)
  } finally {
    scheduler.stop()
  }
})

test("a focus in review is pumpable and goes out to a worker for the check", () => {
  const h = harness([item("f1", { state: "review", evidence: ["做到一半"] })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1, "the review focus is dispatched")
    assert.equal(h.dispatches[0].focusId, "f1")
    const pump = scheduler.activity().pump
    assert.equal(pump.ready, 1, "a review focus counts as ready for the pump")
    assert.equal(pump.pumpable, 1)
    assert.equal(pump.workersStarted, 1)
    assert.equal(attemptsFor(h, "f1"), 1, "the check spends a daily attempt like any dispatch")
    assert.deepEqual(pump.claimed, ["f1"])
  } finally {
    scheduler.stop()
  }
})

test("review is a task on both paths, and blocked never is", () => {
  const items = [item("f-open"), item("f-doing", { state: "doing" }), item("f-review", { state: "review" })]
  assert.deepEqual(
    schedulerReadiness(items, resolver()).ready.map((entry) => entry.id),
    ["f-open", "f-doing", "f-review"],
    "a review focus is a task for the agent turn too",
  )
  assert.equal(schedulableState("review"), true, "the agent path predicate names review")
  assert.equal(schedulableState("open"), true)
  assert.equal(schedulableState("doing"), true, "the agent turn still sees the focus it is doing")
  assert.equal(schedulableState("blocked"), false, "a park is the reconciler's business, not the scheduler's")
  assert.equal(pumpableState("open"), true, "open stays pumpable")
  assert.equal(pumpableState("doing"), false, "doing belongs to the agent turn, never to the pump")
  assert.equal(pumpableState("review"), true, "review stays a pump candidate")
  assert.deepEqual([pumpableState("blocked"), pumpableState("done"), pumpableState("dropped")], [false, false, false], "no park or settled row is pumpable")
  assert.equal(agentOwnedState("doing"), true, "doing is the state the agent owns")
  assert.equal(agentOwnedState("open"), false)
  assert.equal(agentOwnedState("review"), false)
})

test("a doing focus stays with the agent instead of being pumped to a worker", () => {
  const h = harness([item("f1", { state: "doing", evidence: ["我自己在做"] })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "the pump hands nothing over for the agent's own work")
    assert.equal(h.dispatches.length, 0, "the pump never hands the agent's own work to a worker")
    assert.equal(attemptsFor(h, "f1"), 0, "no worker starts, so no attempt is charged")
    const pump = scheduler.activity().pump
    assert.equal(pump.ready, 0, "doing is out of the pump candidate set")
    assert.equal(pump.pumpable, 0)
    assert.equal(pump.workersStarted, 0)
    assert.equal(pump.lastReason, "agent-in-progress")
    assert.ok(
      h.logs.includes("scheduler pump skipped: agent-in-progress (0 ready, 0 pumpable, slot 1/3)"),
      "the pump log names the agent as the reason",
    )
  } finally {
    scheduler.stop()
  }
})

test("a doing focus and a blocked focus report different reasons for staying put", () => {
  const h = harness([
    item("f1", { state: "doing", evidence: ["我自己在做"] }),
    item("f2", { state: "blocked", why: "等上游" }),
    item("f3"),
  ])
  const scheduler = schedulerFor(h)
  try {
    const table = scheduler.dispatchability()
    assert.equal(table.get("f1")?.whyNotDispatchable, "agent-in-progress", "doing says the agent owns it")
    assert.equal(table.get("f2")?.whyNotDispatchable, "not-ready", "blocked keeps the generic reason")
    assert.notEqual(
      table.get("f1")?.whyNotDispatchable,
      table.get("f2")?.whyNotDispatchable,
      "the panel can tell the two apart",
    )
    assert.equal(table.get("f3")?.whyNotDispatchable, null, "an open focus with a free slot stays dispatchable")
  } finally {
    scheduler.stop()
  }
})

test("the pump leaves the doing focus and still sends the open one out", () => {
  const h = harness([item("f1", { state: "doing", evidence: ["我自己在做"] }), item("f2")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1, "exactly one worker starts")
    assert.equal(h.dispatches[0].focusId, "f2", "the open focus goes out instead of the doing one")
    const pump = scheduler.activity().pump
    assert.deepEqual(pump.claimed, ["f2"])
    assert.equal(pump.ready, 1, "only the open focus is a pump candidate")
    assert.equal(pump.pumpable, 1)
    assert.equal(pump.workersStarted, 1)
  } finally {
    scheduler.stop()
  }
})

test("done and blocked focuses are still never pumped", () => {
  const h = harness([
    item("f1", { state: "done", evidence: ["做完了"] }),
    item("f2", { state: "blocked", why: "等上游" }),
  ])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "neither focus can move")
    assert.equal(h.dispatches.length, 0)
    assert.deepEqual(scheduler.activity().pump.claimed, [])
    assert.equal(scheduler.activity().pump.ready, 0)
    assert.equal(
      scheduler.activity().pump.lastReason,
      "no-ready",
      "no agent-owned focus explains the empty pump",
    )
  } finally {
    scheduler.stop()
  }
})

test("a doing focus does not stop the exhausted open focus reaching a human", () => {
  const h = harness([item("f1", { state: "doing", evidence: ["我自己在做"] }), item("f2")])
  h.attempts.set(schedulerAttemptKey("f2", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "nothing pumpable parks the open focus on a human")
    assert.equal(h.dispatches.length, 0, "the doing focus is not dispatched and the open one is spent")
    assert.equal(h.attentions.length, 1, "the exhausted focus is noted exactly once")
    assert.equal(h.attentions[0]?.focusId, "f2")
    assert.equal(h.attentions[0]?.kind, "blocked_user")
    const pump = scheduler.activity().pump
    assert.equal(pump.ready, 1, "only the exhausted open focus counts as ready")
    assert.equal(pump.pumpable, 0)
    assert.equal(pump.lastReason, "all-exhausted")
  } finally {
    scheduler.stop()
  }
})

test("an open focus with no blockers still goes out to a worker exactly as before", () => {
  const h = harness([item("f1")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.equal(h.dispatches[0].focusId, "f1")
    assert.equal(attemptsFor(h, "f1"), 1)
    assert.equal(scheduler.dispatchability().get("f1")?.whyNotDispatchable, "in-flight")
  } finally {
    scheduler.stop()
  }
})

test("a review focus already in flight is never dispatched twice", () => {
  const h = harness([item("f1", { state: "review" })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "the claim holds the review focus in flight")
    assert.equal(h.dispatches.length, 1, "no duplicate worker is started")
    assert.equal(scheduler.activity().pump.lastReason, "already-pumping")
    assert.equal(attemptsFor(h, "f1"), 1, "an in-flight review focus is charged once")
  } finally {
    scheduler.stop()
  }
})

test("a review focus out of daily attempts is not dispatched and the reason names the quota", () => {
  const h = harness([item("f1", { state: "review" })])
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "the exhausted review focus parks on a human")
    assert.equal(h.dispatches.length, 0, "the spent review focus is not dispatched")
    assert.equal(h.attentions.length, 1, "the spent quota is a human decision")
    const pump = scheduler.activity().pump
    assert.equal(pump.lastReason, "all-exhausted")
    assert.equal(pump.ready, 1, "the review focus is ready")
    assert.equal(pump.pumpable, 0, "but it cannot go out")
    assert.equal(attemptsFor(h, "f1"), 3, "the spent count is never topped up")
    assert.equal(scheduler.dispatchability().get("f1")?.whyNotDispatchable, "attempts-exhausted")
  } finally {
    scheduler.stop()
  }
})

test("the worker task book tells it to report the focus outcome and not to stay silent", () => {
  const text = schedulerWorkerTask(item("f1", { state: "review" }))
  assert.match(text, /收尾（必须做）/u)
  assert.match(text, /FOCUS_OUTCOME: done — /u)
  assert.match(text, /FOCUS_OUTCOME: partial — /u)
  assert.match(text, /FOCUS_OUTCOME: dropped — /u)
  assert.match(text, /不要只报告不改结论/u)
  assert.match(text, /会被再次派发，造成重复劳动/u)
})
