import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { clearFocusExhausted, getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import {
  FOCUS_NOT_DISPATCHABLE_REASONS,
  SCHEDULER_PREFIX,
  SCHEDULER_PUMP_CLAIM_MS,
  SCHEDULER_PUMP_PREFIX,
  SCHEDULER_TIDY_PREFIX,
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
  schedulerPumpMessage,
  schedulerReadiness,
  schedulerTidyMessage,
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
  turn: boolean
  job: boolean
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

interface Harness {
  deps: SchedulerDeps
  items: FocusItem[]
  clock: Clock
  starts: Array<{ text: string; settle?: (ok: boolean) => void }>
  dispatches: Dispatched[]
  liveJobs: Set<string>
  logs: string[]
  attempts: Map<string, number>
  failures: Map<string, number>
  workerCounts: Map<string, number>
  exhausted: Array<{ id: string; why: string }>
  cleared: string[]
}

interface HarnessOptions {
  startOk?: boolean
  selfEditBusy?: () => boolean
  dispatch?: (
    focusId: string,
    task: string,
    path?: SchedulerDispatchPath,
  ) => string | undefined | Promise<string | undefined>
}

function harness(items: FocusItem[], met: Record<string, boolean> = {}, opts: HarnessOptions = {}): Harness {
  const clock: Clock = { now: NOW, turn: false, job: true, running: 1, max: 3, billable: 0, limit: BUDGET }
  const starts: Array<{ text: string; settle?: (ok: boolean) => void }> = []
  const dispatches: Dispatched[] = []
  const liveJobs = new Set<string>()
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const failures = new Map<string, number>()
  const workerCounts = new Map<string, number>()
  const exhausted: Array<{ id: string; why: string }> = []
  const cleared: string[] = []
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
    turnRunning: () => clock.turn,
    jobRunning: () => clock.job,
    budget: () => schedulerBudgetState(clock.billable, clock.billable, clock.limit),
    start: (text, settled) => {
      starts.push({ text, settle: settled })
      return opts.startOk ?? true
    },
    dispatch,
    selfEditBusy: () => opts.selfEditBusy?.() === true,
    jobAlive: (jobId) => liveJobs.has(jobId),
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
    starts,
    dispatches,
    liveJobs,
    logs,
    attempts,
    failures,
    workerCounts,
    exhausted,
    cleared,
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

test("a free worker slot dispatches the ready focus to a worker instead of waking the agent", () => {
  const h = harness([item("f1"), item("f2")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the dispatch counts as a dispatch")
    assert.equal(h.dispatches.length, 1, "one worker is started")
    assert.equal(h.dispatches[0].focusId, "f1", "the top ranked ready focus goes out first")
    assert.equal(h.starts.length, 0, "the agent is not woken when a worker can take the work")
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

test("an idle scheduler dispatches a worker instead of waking the agent", () => {
  const h = harness([item("f1"), item("f2")])
  h.clock.job = false
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1, "a fully idle scheduler starts a worker on its own")
    assert.equal(h.dispatches[0].focusId, "f1", "the top ranked ready focus goes to the worker")
    assert.equal(h.starts.length, 0, "the agent is never woken when a worker can take the work")
    assert.equal(attemptsFor(h, "f1"), 1, "the worker is charged to the one focus it advances")
    assert.equal(attemptsFor(h, "f2"), 0, "an untouched focus is never charged")
    assert.equal(scheduler.stats().dispatched, 1)
    const pump = scheduler.activity().pump
    assert.equal(pump.workersStarted, 1)
    assert.equal(pump.pumped, 1)
    assert.equal(pump.lastReason, null, "a worker dispatch is not a skip")
    assert.deepEqual(pump.claimed, ["f1"])
    assert.match(h.logs.join("\n"), /scheduler pump started worker job-1 on f1 from ticker/u)
    assert.equal(
      h.logs.some((line) => line.startsWith("scheduler dispatched")),
      false,
      "the turn dispatch never runs in a tick that already started a worker",
    )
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

test("a full worker slot wakes the agent instead of dispatching a worker", () => {
  const h = harness([item("f1")])
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 0, "no worker is started while every slot is busy")
    assert.equal(h.starts.length, 1, "the agent is woken instead")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_PUMP_PREFIX), "the wake says why it happened")
    const pump = scheduler.activity().pump
    assert.equal(pump.workersStarted, 0)
    assert.equal(pump.lastReason, "no-slot")
    assert.equal(attemptsFor(h, "f1"), 1, "the wake is charged to the one focus it advances")
    assert.match(h.logs.join("\n"), /woke the agent from ticker instead of dispatching f1: no-slot/u)
  } finally {
    scheduler.stop()
  }
})

test("no worker capability falls back to waking the agent and says no-worker", () => {
  const h = harness([item("f1")])
  h.clock.max = 0
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 0)
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.activity().pump.lastReason, "no-worker")
  } finally {
    scheduler.stop()
  }
})

test("a throwing dispatch falls back to waking the agent and the tick survives", () => {
  const h = harness([item("f1")], {}, {
    dispatch: () => {
      throw new Error("pi binary not found")
    },
  })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the tick does not propagate the dispatch failure")
    assert.equal(h.starts.length, 1, "the wake path still runs")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_PUMP_PREFIX))
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.ok(
      h.logs.includes("scheduler pump could not start a worker for f1: pi binary not found"),
      "the failure is logged",
    )
    assert.equal(attemptsFor(h, "f1"), 1, "the wake fallback charges the one focus")
  } finally {
    scheduler.stop()
  }
})

test("a refused dispatch falls back to waking the agent and says dispatch-failed", () => {
  const h = harness([item("f1")], {}, { dispatch: () => undefined })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.equal(scheduler.activity().pump.workersStarted, 0)
    assert.equal(scheduler.activity().pump.wakeFallbacks["dispatch-failed"], 1, "the fallback is counted by reason")
  } finally {
    scheduler.stop()
  }
})

test("the fallback counter survives a later tick that only reports the cooldown", () => {
  const h = harness([item("f1")], {}, { dispatch: () => undefined })
  const scheduler = schedulerFor(h, { cooldownMs: MINUTE })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.activity().pump.wakeFallbacks["dispatch-failed"], 1)
    h.starts[0].settle?.(true)
    h.clock.now += 10
    assert.equal(scheduler.tick(), false, "the wake charged the cooldown")
    assert.equal(
      scheduler.activity().pump.lastReason,
      "cooldown",
      "this is exactly why a contract assertion on lastReason used to flake: the next tick rewrites it",
    )
    assert.equal(
      scheduler.activity().pump.wakeFallbacks["dispatch-failed"],
      1,
      "the monotonic counter still says what actually happened to that focus",
    )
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
    assert.equal(h.starts.length, 0, "no scheduler turn starts while the worker is being created")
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

test("a dispatch that cannot isolate its cwd wakes the agent instead of running in place", async () => {
  const h = harness([item("f1")], {}, { dispatch: () => Promise.resolve(undefined) })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    await new Promise((done) => setTimeout(done, 0))
    assert.equal(h.starts.length, 1, "the fallthrough wake still answers the tick")
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.equal(scheduler.activity().pump.workersStarted, 0)
    assert.equal(attemptsFor(h, "f1"), 1, "the wake is charged like any other pump attempt")
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])
  } finally {
    scheduler.stop()
  }
})

test("a dispatch promise that rejects falls through to the wake", async () => {
  const h = harness([item("f1")], {}, { dispatch: () => Promise.reject(new Error("no branch today")) })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    await new Promise((done) => setTimeout(done, 0))
    assert.equal(h.starts.length, 1, "a rejected worktree plan still wakes the agent")
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.match(h.logs.join("\n"), /could not start a worker for f1: no branch today/u)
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

test("the wake fallback also charges only the focus it advances", () => {
  const h = harness([item("f1"), item("f2"), item("f3")])
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.equal(attemptsFor(h, "f1"), 1)
    assert.equal(attemptsFor(h, "f2"), 0)
    assert.equal(attemptsFor(h, "f3"), 0)
    assert.doesNotMatch(h.starts[0].text, /条目 f2/u, "the wake carries the single focus it advances")
    assert.match(h.starts[0].text, /条目 f1/u)
  } finally {
    scheduler.stop()
  }
})

test("an enormous token spend does not stop the pump", () => {
  const h = harness([item("f1")])
  h.clock.billable = 9_999_999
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
    assert.equal(scheduler.tick(), true, "nothing pumpable falls through to waking the agent")
    assert.equal(h.starts.length, 1, "the agent is woken to tidy the focus list")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_TIDY_PREFIX), "the wake says nothing could be dispatched")
    assert.equal(h.dispatches.length, 1, "no worker is started for an exhausted focus")
    const quiet = scheduler.activity().pump
    assert.equal(quiet.lastReason, "all-exhausted")
    assert.equal(quiet.ready, 1, "the exhausted focus is still ready")
    assert.equal(quiet.pumpable, 0, "but nothing can be dispatched")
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
    assert.equal(scheduler.tick(), true, "a backed-off focus alone falls through to the wake")
    assert.equal(h.starts.length, 1, "the agent is woken to tidy the focus list")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_TIDY_PREFIX))
    assert.equal(scheduler.activity().pump.lastReason, "backed-off")
    assert.equal(h.dispatches.length, 1)
    h.starts[0].settle?.(true)

    const tomorrow = new Date(h.clock.now)
    tomorrow.setHours(24, 0, 1, 0)
    h.clock.now = tomorrow.getTime()
    assert.equal(scheduler.tick(), true, "a new local day clears the backoff")
    assert.equal(h.dispatches.length, 2)
  } finally {
    scheduler.stop()
  }
})

test("a failed wake turn counts one failure and gives the attempt back", () => {
  const h = harness([item("f1")])
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(attemptsFor(h, "f1"), 1)
    h.starts[0].settle?.(false)
    assert.equal(attemptsFor(h, "f1"), 0, "a failed wake gives the attempt back")
    assert.equal(failuresFor(h, "f1"), 1)
    assert.deepEqual(scheduler.activity().pump.claimed, [], "the claim is released on settle")

    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true, "one failure is not enough to back off")
    h.starts[1].settle?.(true)
    assert.equal(failuresFor(h, "f1"), 0, "a settled turn clears the consecutive failures")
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
    assert.deepEqual([/该推进的直接推进/u.test(task), /停下来把岔路和你的建议写进输出/u.test(task), /ask_user/u.test(task), /不要问人|不要等批准/u.test(task)], [true, true, false, false], "a worker has no ask_user, so a fork only the human can settle stops and is written up instead")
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
    assert.equal(h.starts.length, 0, "the agent is not woken")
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

test("a busy self-edit holds a code focus back without waking the agent", () => {
  const h = harness([item("f1", { text: "把 pump 派单改成走 self_edit" })], {}, { selfEditBusy: () => true })
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "a second self-edit cannot start while one is running")
    assert.deepEqual(h.dispatches, [], "no worker is started")
    assert.equal(h.starts.length, 0, "the agent is not woken for work the running self-edit already covers")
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

test("the pump message names the free slots and carries the same task book", () => {
  const chosen = item("f1", { accept: "面板能看到" })
  const text = schedulerPumpMessage(chosen, { running: 2, max: 3 })
  assert.match(text, /^\[ctrl\] 槽位空了：空闲 worker 槽位 1\/3/u)
  assert.match(text, /背景（[^\n]*）：\n条目 f1/u)
  assert.match(text, /^要做什么：面板能看到$/mu)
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
    assert.equal(scheduler.tick(), true, "the last millisecond of the day falls through to the wake")
    assert.equal(h.starts.length, 1, "the agent is woken instead of a silent tick")
    assert.equal(scheduler.activity().pump.lastReason, "all-exhausted")
    h.starts[0].settle?.(true)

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

test("a worker dispatch is never doubled by the agent wake inside the cooldown", () => {
  const h = harness([item("f1"), item("f2")])
  h.clock.job = false
  const scheduler = schedulerFor(h, { cooldownMs: MINUTE })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1, "the idle scheduler goes straight to a worker")
    assert.equal(h.starts.length, 0, "the worker dispatch does not wake the agent")
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])

    h.clock.now += 5_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.dispatches.length, 1, "the cooldown holds the second focus back")
    assert.equal(h.starts.length, 0, "a cooldown tick wakes nobody")
    assert.equal(scheduler.activity().pump.lastReason, "cooldown")
    assert.equal(
      scheduler.activity().lastSkipReason,
      "cooldown",
      "the dispatch path still runs after the pump declines",
    )

    h.clock.now += MINUTE
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(
      h.dispatches.map((entry) => entry.focusId),
      ["f1", "f2"],
      "the pump goes to the next focus once the cooldown passes",
    )
    assert.equal(h.starts.length, 0)
  } finally {
    scheduler.stop()
  }
})

test("a broken slot probe never blocks the normal dispatch", () => {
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
    h.clock.job = false
    assert.equal(scheduler.tick(), true, "the ordinary dispatch path still works")
    assert.equal(h.starts.length, 1)
    assert.equal(h.dispatches.length, 0, "a pump that cannot plan never starts a worker either")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_PREFIX))
  } finally {
    scheduler.stop()
  }
})

test("a scheduler without worker slots still wakes the agent and counts a failed turn", () => {
  const h = harness([item("f1"), item("f2")])
  h.clock.job = false
  const scheduler = createScheduler(
    { ...h.deps, slots: undefined },
    { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 3, tickMs: 0 },
  )
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 0, "no worker capability means no worker dispatch")
    assert.equal(h.starts.length, 1, "the dispatch path wakes the agent instead")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_PREFIX))
    assert.match(h.starts[0].text, /条目 f1/u)
    assert.equal(scheduler.activity().pump.enabled, false, "the pump reports itself disabled")
    assert.equal(scheduler.activity().pump.pumped, 0)
    h.starts[0].settle?.(false)
    assert.equal(failuresFor(h, "f1"), 1, "a failed dispatch counts against that focus")
    assert.equal(attemptsFor(h, "f1"), 0, "and gives the attempt back")
  } finally {
    scheduler.stop()
  }
})

test("a pump with no free focus hands the tick to the dispatch path", () => {
  const h = harness([item("f1")])
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 0)
    assert.equal(h.starts.length, 1, "the full slot wakes the agent instead of dispatching")

    h.clock.running = 0
    h.clock.job = false
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 0, "the claimed focus is still not pumpable")
    assert.equal(h.starts.length, 2, "with no pumpable focus the dispatch path answers the tick")
    assert.equal(scheduler.activity().pump.lastReason, "already-pumping")
    assert.ok(h.starts[1].text.startsWith(SCHEDULER_PREFIX))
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

test("a hard daily wake cap limits the wakes, not the worker dispatches", () => {
  const h = harness([item("f1")])
  h.clock.running = 3
  const scheduler = schedulerFor(h, { pumpWakesPerDay: 1 })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(scheduler.activity().pump.wakesToday, 1)
    h.starts[0].settle?.(true)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.activity().pump.lastReason, "wake-cap")

    h.clock.running = 0
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true, "a worker dispatch does not spend the wake cap")
    assert.equal(h.dispatches.length, 1)
    assert.equal(scheduler.activity().pump.wakesToday, 1)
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

test("the wake fallback refuses to wake over the cap and charges nothing", () => {
  const h = harness([item("f1")], {}, { startOk: false })
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 1, "the wake was offered once")
    assert.equal(attemptsFor(h, "f1"), 0, "a refused wake spends no quota")
    assert.deepEqual(scheduler.activity().pump.claimed, [])
    assert.equal(scheduler.activity().pump.lastReason, "turn-running")
    assert.equal(scheduler.activity().pump.pumped, 0)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 2, "the next tick offers it again instead of giving up")
    assert.equal(failuresFor(h, "f1"), 0, "a refused wake is not a failure")
  } finally {
    scheduler.stop()
  }
})

test("the api exposes the ready count and the pump reason", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/agent-routes.ts"), "utf8")
  assert.match(source, /pump: activity\.pump/)
  const schedulerSource = readFileSync(path.join(repoRoot, "src/server/scheduler.ts"), "utf8")
  for (const reason of ["no-slot", "already-pumping", "all-exhausted", "backed-off", "no-worker", "dispatch-failed"]) {
    assert.ok(schedulerSource.includes(`"${reason}"`), `${reason} must stay part of the reason enum`)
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
  h.clock.job = false
  h.failures.set(schedulerFailureKey("f1", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.dispatches.length, 1)
    assert.equal(h.dispatches[0].focusId, "f2", "a backed-off focus is skipped")
    assert.match(h.dispatches[0].task, /条目 f2/u)
    assert.doesNotMatch(h.dispatches[0].task, /条目 f1/u)
    assert.equal(h.starts.length, 0, "the worker takes it instead of the agent")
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
    assert.equal(h.starts.length, 0, "the agent is not woken when a worker can check it")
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
  h.clock.job = false
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the agent turn picks the focus up")
    assert.equal(h.dispatches.length, 0, "the pump never hands the agent's own work to a worker")
    assert.equal(h.starts.length, 1, "the agent turn still sees what it is doing")
    assert.match(h.starts[0].text, /条目 f1/u)
    assert.equal(attemptsFor(h, "f1"), 1, "the agent turn charges its own attempt")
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
  h.clock.job = false
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false, "neither focus can move")
    assert.equal(h.dispatches.length, 0)
    assert.equal(h.starts.length, 0)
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

test("a doing focus does not stop the tidy wake when nothing else is pumpable", () => {
  const h = harness([item("f1", { state: "doing", evidence: ["我自己在做"] }), item("f2")])
  h.attempts.set(schedulerAttemptKey("f2", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "nothing pumpable still answers with the tidy wake")
    assert.equal(h.dispatches.length, 0, "the doing focus is not dispatched and the open one is spent")
    assert.equal(h.starts.length, 1, "the agent is woken exactly once")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_TIDY_PREFIX))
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
    assert.equal(scheduler.tick(), true, "the tick still answers with the tidy wake")
    assert.equal(h.dispatches.length, 0, "the spent review focus is not dispatched")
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

test("nothing pumpable falls through to one wake instead of a silent tick", () => {
  const h = harness([item("f1", { state: "review" })])
  h.clock.job = false
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1, "the agent is woken exactly once")
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_TIDY_PREFIX))
    assert.match(h.starts[0].text, /all-exhausted/u, "the wake names the reason")
    assert.match(h.starts[0].text, /focus_set/u, "the wake tells the agent how to close the focus")
    assert.match(h.starts[0].text, /done/u)
    assert.match(h.starts[0].text, /dropped/u)
    assert.equal(h.dispatches.length, 0, "no worker is started")
    assert.equal(
      h.logs.some((line) => line.startsWith("scheduler dispatched")),
      false,
      "the ordinary turn dispatch is not what answered the tick",
    )
    assert.equal(scheduler.activity().pump.lastReason, "all-exhausted")
    assert.equal(scheduler.activity().pump.pumped, 1, "the tidy wake counts as a pump")
  } finally {
    scheduler.stop()
  }
})

test("a tidy wake in flight holds the next tick back and the wake cap bounds the retries", () => {
  const h = harness([item("f1", { state: "review" })])
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h, { pumpWakesPerDay: 2 })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "the running tidy turn holds the next wake back")
    assert.equal(h.starts.length, 1, "a gap between ticks does not wake again")
    assert.equal(scheduler.activity().pump.lastReason, "already-pumping")

    h.starts[0].settle?.(true)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true, "a settled tidy turn opens the fallthrough again")
    assert.equal(h.starts.length, 2)
    h.starts[1].settle?.(true)

    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "the daily wake cap stops the third wake")
    assert.equal(h.starts.length, 2)
    assert.equal(scheduler.activity().pump.lastReason, "wake-cap")
    assert.equal(scheduler.activity().pump.wakesToday, 2)
  } finally {
    scheduler.stop()
  }
})

test("a tidy wake that never settles expires so the fallthrough cannot stick forever", () => {
  const h = harness([item("f1")])
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    h.clock.now += SCHEDULER_PUMP_CLAIM_MS
    assert.equal(scheduler.tick(), true, "an unsettled tidy wake expires like a claim")
    assert.equal(h.starts.length, 2)
    assert.ok(h.logs.some((line) => line.includes("scheduler pump tidy wake expired")))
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
  const tidy = schedulerTidyMessage("all-exhausted", 2)
  assert.match(tidy, /^\[ctrl\] 没有可派出的 focus：all-exhausted/u)
  assert.deepEqual([/2 条 ready/u.test(tidy), /遇到只有用户能定的岔路就用 ask_user 挂起来等用户判断/u.test(tidy), /不要等批准/u.test(tidy)], [true, true, false])
})
