import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  createScheduler,
  dispatchableToday,
  pickNext,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDay,
  schedulerIdleLine,
  schedulerMessage,
  schedulerReadiness,
  schedulerReasons,
  unlockedBy,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
  type SchedulerDispatch,
  type SchedulerSource,
} from "../../src/server/scheduler.ts"
import {
  FOCUS_RESUME_COOLDOWN_MS,
  FOCUS_RESUME_MAX_PER_WINDOW,
  FOCUS_RESUME_WINDOW_MS,
  SCHEDULER_RESUME_PREFIX,
  schedulerResumeMessage,
  type SchedulerResumeDeps,
} from "../../src/server/focus-resume.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocus } from "../../src/memory/focus.ts"
import {
  appendFocusResumeEvent,
  countFocusResumes,
  lastFocusResumeAt,
  listFocusResumeEvents,
} from "../../src/memory/focus-progress.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const BUDGET = 1_000_000

const noAttempts = (): number => 0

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

interface Clock {
  now: number
  turn: boolean
  job: boolean
  budgetTokens: number
  budgetBillable: number
  budgetLimit: number
}

interface Harness {
  deps: SchedulerDeps
  clock: Clock
  starts: string[]
  logs: string[]
  exhausted: Array<{ id: string; why: string }>
  attempts: Map<string, number>
}

function harness(
  items: FocusItem[],
  opts: { met?: Record<string, boolean>; startOk?: boolean } = {},
): Harness {
  const clock: Clock = { now: NOW, turn: false, job: false, budgetTokens: 0, budgetBillable: 0, budgetLimit: BUDGET }
  const starts: string[] = []
  const logs: string[] = []
  const exhausted: Array<{ id: string; why: string }> = []
  const attempts = new Map<string, number>()
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: resolver(opts.met),
    turnRunning: () => clock.turn,
    jobRunning: () => clock.job,
    budget: () => schedulerBudgetState(clock.budgetTokens, clock.budgetBillable, clock.budgetLimit),
    start: (text) => {
      starts.push(text)
      return opts.startOk ?? true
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
  }
  return { deps, clock, starts, logs, exhausted, attempts }
}

function attemptsFor(h: Harness, id: string): number {
  for (const [key, value] of h.attempts) if (key.startsWith(`sched:${id}:`)) return value
  return 0
}

function notifyAll(scheduler: { notify(source: SchedulerSource): void }): void {
  for (const source of ["turn", "job", "proposal", "focus"] as SchedulerSource[]) scheduler.notify(source)
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("no ready item means no turn, and the idle log counts what is waiting", () => {
  const waiting = [
    item("f1", { blockedBy: [{ kind: "user", note: "等用户拍板" }] }),
    item("f2", { blockedBy: [{ kind: "user", note: "等用户验收" }] }),
    item("f3", { state: "doing", blockedBy: [{ kind: "user", note: "等用户回话" }] }),
  ]
  const h = harness(waiting)
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    notifyAll(scheduler)
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.starts, [])
    assert.deepEqual(h.exhausted, [])
    assert.equal(scheduler.stats().dispatched, 0)
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.ok(idle !== undefined, JSON.stringify(h.logs))
    assert.ok(idle.includes("scheduler idle — 0 ready (0 dispatchable today), 3 waiting"), idle)
    assert.ok(idle.includes("(top: user × 3)"), idle)
  } finally {
    scheduler.stop()
  }
})

test("a running turn or a running job holds the dispatcher back", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    h.clock.turn = true
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.starts, [])

    h.clock.turn = false
    h.clock.job = true
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.starts, [])

    h.clock.job = false
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
  } finally {
    scheduler.stop()
  }
})

test("events inside the cooldown collapse into the one turn already sent", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: MINUTE })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)

    for (let i = 0; i < 5; i += 1) scheduler.notify("focus")
    h.clock.now = NOW + 59_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 1)

    h.clock.now = NOW + 61_000
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 2)
    assert.equal(scheduler.stats().lastDispatchAt, NOW + 61_000)
  } finally {
    scheduler.stop()
  }
})

test("three attempts a day note the spent quota and the next day starts over", () => {
  const items = [item("f1", { state: "doing" })]
  const h = harness(items)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: MINUTE, maxAttemptsPerDay: 3 })
  try {
    for (let i = 1; i <= 3; i += 1) {
      assert.equal(scheduler.tick(), true)
      assert.equal(attemptsFor(h, "f1"), i)
      h.clock.now += MINUTE + 1
    }
    assert.equal(h.starts.length, 3)
    assert.deepEqual(h.exhausted, [{ id: "f1", why: "今日自动调度 3 次未完成，明天自动重试" }])

    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 3)
    assert.equal(scheduler.stats().dispatched, 3)
    assert.deepEqual(h.exhausted.length, 1)
    assert.equal(items[0].state, "doing", "a spent quota never rewrites the state")

    const attempts = (id: string) => attemptsFor(h, id)
    assert.equal(pickNext(items, resolver(), attempts, 3), undefined)

    h.clock.now += MINUTE * 60 * 24
    assert.equal(scheduler.tick(), true, "the next day brings the item back")
    assert.equal(h.starts.length, 4)
  } finally {
    scheduler.stop()
  }
})

test("the item that unlocks the most work goes first, and only live dependents count", () => {
  const dependents = [
    item("c", { blockedBy: [{ kind: "focus", id: "b" }] }),
    item("d", { blockedBy: [{ kind: "focus", id: "b" }] }),
  ]
  const items = [item("a"), item("b"), ...dependents]
  assert.equal(pickNext(items, resolver(), noAttempts, 3)?.id, "b")
  assert.equal(unlockedBy(items, "a").length, 0)
  assert.equal(unlockedBy(items, "b").length, 2)

  const doneCountsNothing = [
    item("a", { updatedAt: "2026-11-22T00:00:00.000Z" }),
    item("b", { updatedAt: "2026-11-18T00:00:00.000Z" }),
    item("e", { state: "done", blockedBy: [{ kind: "focus", id: "a" }] }),
  ]
  assert.equal(unlockedBy(doneCountsNothing, "a").length, 0, "a done dependent is not unlock value")
  assert.equal(pickNext(doneCountsNothing, resolver(), noAttempts, 3)?.id, "b")

  const doing = [item("a"), item("b", { state: "doing", updatedAt: "2026-11-22T00:00:00.000Z" })]
  assert.equal(pickNext(doing, resolver(), noAttempts, 3)?.id, "b")

  const finished = [item("a", { state: "done" }), item("b", { state: "dropped" })]
  assert.equal(pickNext(finished, resolver(), noAttempts, 3), undefined)
})

test("the message names the next step, why it is possible now, and what it unlocks", () => {
  const bare = item("f1", { text: "把面板接上 /api/focus" })
  const plain = schedulerMessage(bare, [], schedulerReasons([]))
  assert.ok(plain.startsWith("[ctrl] 下一步：把面板接上 /api/focus"), plain)
  assert.ok(plain.includes("为什么现在能做：没有依赖"), plain)
  assert.equal(plain.includes("做完能解锁"), false)
  assert.equal(plain.endsWith("\n"), false, "no dangling blank line")

  const job = schedulerMessage(bare, [], schedulerReasons([resolver({ j1: true })({ kind: "job", id: "j1" })]))
  assert.ok(job.includes("为什么现在能做：依赖刚满足：job j1 exited"), job)

  assert.deepEqual(schedulerReasons([resolver({ p1: true })({ kind: "proposal", id: "p1" })]), [
    "依赖刚满足：proposal p1 applied",
  ])
  assert.deepEqual(schedulerReasons([resolver({ f2: true })({ kind: "focus", id: "f2" })]), [
    "依赖刚满足：focus f2 done",
  ])
  assert.deepEqual(schedulerReasons([{ kind: "signal", id: "morning", met: true, detail: "due" }]), [
    "依赖刚满足：signal morning due",
  ])
  assert.deepEqual(schedulerReasons([{ kind: "job", id: "j2", met: false, detail: "running" }]), [])

  const unlocked = [item("u1", { text: "接 UI" }), item("u2", { text: "补文档" })]
  assert.ok(schedulerMessage(bare, unlocked, schedulerReasons([])).includes("做完能解锁：接 UI、补文档"))
  assert.equal(schedulerMessage(bare, [], schedulerReasons([])).includes("做完能解锁："), false)

  const many = schedulerMessage(
    bare,
    [item("u1", { text: "一" }), item("u2", { text: "二" }), item("u3", { text: "三" }), item("u4", { text: "四" })],
    schedulerReasons([]),
  )
  assert.ok(many.includes("做完能解锁：一、二、三"), many)
  assert.equal(many.includes("四"), false, "three lines at most")
})

test("a refused start writes no attempt and moves no dispatch stamp", () => {
  const h = harness([item("f1")], { startOk: false })
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: MINUTE })
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 1)
    assert.equal(h.attempts.size, 0)
    assert.equal(scheduler.stats().lastDispatchAt, null)
    assert.equal(scheduler.stats().dispatched, 0)
    assert.deepEqual(h.exhausted, [])

    h.clock.now = NOW + 59_000
    assert.equal(scheduler.tick(), false)
  } finally {
    scheduler.stop()
  }
})

test("a refused start moves the other bucket and says why", () => {
  const h = harness([item("f1")], { startOk: false })
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: MINUTE })
  try {
    assert.equal(scheduler.tick(), false)
    const activity = scheduler.activity()
    assert.equal(activity.skipped.other, 1, "the refused start has to land in the existing other bucket")
    assert.equal(activity.lastSkipReason, "other")
    assert.equal(activity.lastSkipAt, NOW)
    assert.deepEqual(Object.keys(activity.skipped).sort(), [
      "cooldown",
      "jobRunning",
      "other",
      "overBudget",
      "turnRunning",
    ])
    const line = h.logs.find((entry) => entry.includes("could not start a turn"))
    assert.ok(line !== undefined, JSON.stringify(h.logs))
    assert.ok(line.includes("f1"), line)

    h.clock.now = NOW + MINUTE
    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.activity().skipped.other, 2, "every refused start is counted, not only the first")
  } finally {
    scheduler.stop()
  }
})

test("a spent daily budget sends nothing", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    h.clock.budgetBillable = h.clock.budgetLimit
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.starts, [])
    assert.equal(scheduler.stats().dispatched, 0)
    assert.equal(h.attempts.size, 0)
    assert.equal(scheduler.budget().paused, true)
    assert.equal(scheduler.budget().reason, "daily token budget is spent")
    assert.equal(
      h.logs.some((line) => line === "scheduler paused — the daily token budget is spent"),
      true,
      "the pause must say why",
    )

    h.clock.budgetBillable = h.clock.budgetLimit - 1
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.budget().paused, false)
    assert.equal(scheduler.budget().reason, null)
  } finally {
    scheduler.stop()
  }
})

test("a cached prompt total over the budget does not pause the scheduler", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    h.clock.budgetTokens = 5_000_000
    h.clock.budgetBillable = 227_636
    assert.equal(scheduler.budget().paused, false)
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
  } finally {
    scheduler.stop()
  }
})

test("a zero token budget means unlimited, not forbidden", () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    h.clock.budgetLimit = 0
    h.clock.budgetTokens = 9_999_999
    h.clock.budgetBillable = 9_999_999
    assert.deepEqual(scheduler.budget(), {
      paused: false,
      reason: null,
      todayTokens: 9_999_999,
      todayBillableTokens: 9_999_999,
      budget: 0,
    })
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
  } finally {
    scheduler.stop()
  }
})

test("two identical items are ordered by id, a hundred times in a row", () => {
  const twin = "2026-11-21T00:00:00.000Z"
  const items = [item("foc-b", { updatedAt: twin }), item("foc-a", { updatedAt: twin })]
  const seen = new Set<string>()
  for (let i = 0; i < 100; i += 1) {
    const shuffled = i % 2 === 0 ? [...items] : [...items].reverse()
    seen.add(pickNext(shuffled, resolver(), noAttempts, 3)?.id as string)
  }
  assert.deepEqual([...seen], ["foc-a"])
})

test("five notifications inside one window are a single turn", async () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 10 })
  try {
    for (let i = 0; i < 5; i += 1) scheduler.notify("focus")
    assert.deepEqual(h.starts, [], "nothing starts before the window closes")
    assert.equal(scheduler.stats().notified, 5)
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.stats().dispatched, 1)
  } finally {
    scheduler.stop()
  }
})

test("stop() drops a pending window and refuses later notifications", async () => {
  const h = harness([item("f1")])
  const scheduler = createScheduler(h.deps, { debounceMs: 5 })
  scheduler.notify("turn")
  scheduler.stop()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(h.starts, [])
  assert.equal(scheduler.tick(), false)
  scheduler.notify("job")
  assert.equal(scheduler.tick(), false)
  assert.deepEqual(h.starts, [])
  assert.equal(scheduler.stats().notified, 1)
})

test("an idle line names the kind that blocks the most waiting items", () => {
  assert.equal(schedulerIdleLine(0, 0, undefined), "scheduler idle — 0 ready, 0 waiting")
  assert.equal(
    schedulerIdleLine(0, 4, { kind: "job", count: 3 }),
    "scheduler idle — 0 ready, 4 waiting (top: job × 3)",
  )
  const h = harness([
    item("f1", { blockedBy: [{ kind: "job", id: "j1" }, { kind: "proposal", id: "p1" }] }),
    item("f2", { blockedBy: [{ kind: "job", id: "j2" }] }),
    item("f3", { state: "done", blockedBy: [{ kind: "job", id: "j3" }] }),
  ])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false)
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.equal(idle, "scheduler idle — 0 ready (0 dispatchable today), 2 waiting (top: job × 2)")
  } finally {
    scheduler.stop()
  }
})

test("the idle line counts the ready candidates instead of a fixed zero", () => {
  const h = harness([item("f1"), item("f2")])
  const day = schedulerDay(NOW)
  h.deps.writeAttempts("f1", day, 3)
  h.deps.writeAttempts("f2", day, 3)
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false, "both items already spent today's attempts")
    assert.deepEqual(h.starts, [])
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.equal(idle, "scheduler idle — 2 ready (0 dispatchable today), 0 waiting")
  } finally {
    scheduler.stop()
  }
})

test("the idle line says how many ready items can still be dispatched today", () => {
  const items = [item("f1"), item("f2"), item("f3"), item("f4"), item("f5")]
  const h = harness(items)
  const day = schedulerDay(NOW)
  for (const entry of items) h.deps.writeAttempts(entry.id, day, 3)
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false, "every ready item spent today's quota")
    assert.deepEqual(h.starts, [])
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.equal(idle, "scheduler idle — 5 ready (0 dispatchable today), 0 waiting")
  } finally {
    scheduler.stop()
  }
})

test("a partly spent quota counts per ready item", () => {
  const ready = [item("f1"), item("f2"), item("f3")]
  const spent = (id: string): number => (id === "f3" ? 0 : 3)
  assert.equal(dispatchableToday(ready, spent, 3), 1)
  assert.equal(dispatchableToday(ready, spent, 4), 3)
  assert.equal(dispatchableToday(ready, noAttempts, 3), 3)
  assert.equal(
    schedulerIdleLine(ready.length, 0, undefined, 1),
    "scheduler idle — 3 ready (1 dispatchable today), 0 waiting",
  )
})

test("an unlimited quota makes every ready item dispatchable", () => {
  const ready = [item("f1"), item("f2"), item("f3")]
  assert.equal(dispatchableToday(ready, () => 40, Number.POSITIVE_INFINITY), 3)
  const h = harness(ready)
  const day = schedulerDay(NOW)
  for (const entry of ready) h.deps.writeAttempts(entry.id, day, 40)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 0 })
  try {
    assert.equal(scheduler.tick(), true, "zero attempts per day means no cap at all")
    assert.equal(h.starts.length, 1)
  } finally {
    scheduler.stop()
  }
})

test("a zero daily quota makes all five ready items dispatchable in the idle line", () => {
  const ready = [item("f1"), item("f2"), item("f3"), item("f4"), item("f5")]
  const huge = (): number => 1_000_000_000
  const h = harness(ready)
  const day = schedulerDay(NOW)
  for (const entry of ready) h.deps.writeAttempts(entry.id, day, 1_000_000_000)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, maxAttemptsPerDay: 0 })
  try {
    assert.equal(scheduler.tick(), true, "zero means no cap, so even a huge attempt count still dispatches")
    assert.equal(h.starts.length, 1)
  } finally {
    scheduler.stop()
  }
  const k = dispatchableToday(ready, huge, Number.POSITIVE_INFINITY)
  assert.equal(k, 5, "the unlimited cap is infinite, so every ready item is still dispatchable")
  assert.equal(
    schedulerIdleLine(ready.length, 0, undefined, k),
    "scheduler idle — 5 ready (5 dispatchable today), 0 waiting",
  )
})

test("an unreadable attempt count never turns the dispatchable count into NaN", () => {
  const ready = [item("f1"), item("f2"), item("f3")]
  const k = dispatchableToday(ready, () => Number.NaN, 3)
  assert.equal(k, 0)
  const line = schedulerIdleLine(ready.length, ready.length, undefined, k)
  assert.equal(line, "scheduler idle — 3 ready (0 dispatchable today), 3 waiting")
  assert.doesNotMatch(line, /NaN/)
  const h = harness(ready)
  const nanDeps: SchedulerDeps = { ...h.deps, readAttempts: () => Number.NaN }
  const scheduler = createScheduler(nanDeps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.starts, [])
    const logged = h.logs.find((entry) => entry.startsWith("scheduler idle —"))
    assert.equal(logged, "scheduler idle — 3 ready (0 dispatchable today), 0 waiting")
    assert.doesNotMatch(logged ?? "", /NaN/)
  } finally {
    scheduler.stop()
  }
})

test("an infinite cap keeps every ready item dispatchable and never prints Infinity", () => {
  const ready = [item("f1"), item("f2"), item("f3")]
  const k = dispatchableToday(ready, () => 40, Number.POSITIVE_INFINITY)
  assert.equal(k, 3)
  const line = schedulerIdleLine(ready.length, 0, undefined, k)
  assert.equal(line, "scheduler idle — 3 ready (3 dispatchable today), 0 waiting")
  assert.doesNotMatch(line, /Infinity/)
})

test("an empty ready set reports zero dispatchable for every quota", () => {
  for (const cap of [0, 1, 3, Number.POSITIVE_INFINITY, Number.NaN]) {
    assert.equal(dispatchableToday([], () => 0, cap), 0)
  }
  assert.equal(
    schedulerIdleLine(0, 4, undefined, dispatchableToday([], () => 0, Number.POSITIVE_INFINITY)),
    "scheduler idle — 0 ready (0 dispatchable today), 4 waiting",
  )
  const h = harness([
    item("f1", { blockedBy: [{ kind: "user", note: "等用户拍板" }] }),
    item("f2", { blockedBy: [{ kind: "user", note: "等用户验收" }] }),
  ])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.starts, [])
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.equal(idle, "scheduler idle — 0 ready (0 dispatchable today), 2 waiting (top: user × 2)")
  } finally {
    scheduler.stop()
  }
})

test("the dispatchable count stays inside the ready range for every input", () => {
  const ready = [item("f1"), item("f2"), item("f3"), item("f4")]
  const cases: Array<[string, (id: string) => number, number]> = [
    ["every quota spent", () => 3, 3],
    ["partly spent", (id) => (id === "f2" ? 0 : 3), 3],
    ["no attempts at all", () => 0, 3],
    ["unreadable attempts", () => Number.NaN, 3],
    ["negative attempts", () => -7, 3],
    ["fractional attempts", () => 2.5, 3],
    ["infinite quota", () => 10, Number.POSITIVE_INFINITY],
    ["unreadable quota", () => 0, Number.NaN],
  ]
  for (const [label, attemptsOf, cap] of cases) {
    const k = dispatchableToday(ready, attemptsOf, cap)
    assert.equal(Number.isInteger(k), true, label)
    assert.ok(k >= 0, label)
    assert.ok(k <= ready.length, label)
  }
  assert.equal(dispatchableToday([], () => -1, Number.POSITIVE_INFINITY), 0)
  assert.equal(dispatchableToday(ready, () => Number.NaN, Number.POSITIVE_INFINITY), 0)
  assert.equal(dispatchableToday(ready, () => 0, 0), 0, "a literal zero cap admits nothing")
  assert.equal(
    dispatchableToday(ready, () => -1, 0),
    ready.length,
    "a negative attempt count is below any cap, and cannot exceed the ready set",
  )
})

test("the idle line without a dispatch count keeps its pre-change wording", () => {
  assert.equal(schedulerIdleLine(0, 0, undefined), "scheduler idle — 0 ready, 0 waiting")
  assert.equal(schedulerIdleLine(5, 0, undefined), "scheduler idle — 5 ready, 0 waiting")
  assert.equal(schedulerIdleLine(2, 7, undefined), "scheduler idle — 2 ready, 7 waiting")
  assert.equal(
    schedulerIdleLine(2, 7, { kind: "job", count: 3 }),
    "scheduler idle — 2 ready, 7 waiting (top: job × 3)",
  )
  assert.doesNotMatch(schedulerIdleLine(5, 4, undefined), /dispatchable today/)
})

test("nothing ready keeps both idle numbers at zero", () => {
  const h = harness([item("f1", { blockedBy: [{ kind: "user", note: "等用户拍板" }] })])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.starts, [])
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.equal(idle, "scheduler idle — 0 ready (0 dispatchable today), 1 waiting (top: user × 1)")
  } finally {
    scheduler.stop()
  }
})

test("the idle line keeps its old wording when no dispatch count is passed", () => {
  assert.equal(schedulerIdleLine(3, 2, undefined), "scheduler idle — 3 ready, 2 waiting")
  assert.equal(
    schedulerIdleLine(0, 4, { kind: "job", count: 3 }),
    "scheduler idle — 0 ready, 4 waiting (top: job × 3)",
  )
})

test("an idle line with nothing ready keeps a true zero", () => {
  const items = [
    item("f1", { blockedBy: [{ kind: "signal", name: "morning", until: "2026-12-01T00:00:00.000Z" }] }),
    item("f2", { blockedBy: [{ kind: "signal", name: "night", until: "2026-12-02T00:00:00.000Z" }] }),
  ]
  const readiness = schedulerReadiness(items, resolver())
  assert.deepEqual(readiness.ready, [])
  assert.deepEqual(readiness.waiting.map((entry) => entry.id), ["f1", "f2"])
  assert.equal(
    schedulerIdleLine(readiness.ready.length, readiness.waiting.length, { kind: "signal", count: 2 }),
    "scheduler idle — 0 ready, 2 waiting (top: signal × 2)",
  )
  const h = harness(items)
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false)
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.equal(idle, "scheduler idle — 0 ready (0 dispatchable today), 2 waiting (top: signal × 2)")
  } finally {
    scheduler.stop()
  }
})

test("the idle line splits one ready item from three blocked ones", () => {
  const items = [
    item("f1"),
    item("f2", { blockedBy: [{ kind: "user", note: "等用户拍板" }] }),
    item("f3", { state: "doing", blockedBy: [{ kind: "job", id: "j1" }] }),
    item("f4", { blockedBy: [{ kind: "user", note: "等用户验收" }] }),
  ]
  const readiness = schedulerReadiness(items, resolver())
  assert.deepEqual(readiness.ready.map((entry) => entry.id), ["f1"])
  assert.deepEqual(
    readiness.waiting.map((entry) => entry.id),
    ["f2", "f3", "f4"],
    "a blocked or job-gated item is waiting, a ready one is not",
  )
  const h = harness(items)
  const day = schedulerDay(NOW)
  h.deps.writeAttempts("f1", day, 3)
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), false)
    const idle = h.logs.find((line) => line.startsWith("scheduler idle —"))
    assert.equal(idle, "scheduler idle — 1 ready (0 dispatchable today), 3 waiting (top: user × 2)")
  } finally {
    scheduler.stop()
  }
})

test("pickNext keeps its exact choice now that the ready set is shared", () => {
  const hub = [
    item("foc-open-old", { updatedAt: "2026-11-19T00:00:00.000Z" }),
    item("foc-doing", { state: "doing", updatedAt: "2026-11-22T00:00:00.000Z" }),
    item("foc-hub", { updatedAt: "2026-11-22T00:00:00.000Z" }),
    item("dep-1", { blockedBy: [{ kind: "focus", id: "foc-hub" }] }),
    item("dep-2", { blockedBy: [{ kind: "focus", id: "foc-hub" }] }),
  ]
  assert.deepEqual(
    schedulerReadiness(hub, resolver()).ready.map((entry) => entry.id),
    ["foc-open-old", "foc-doing", "foc-hub"],
    "the dependents are not ready while their focus blocker is unfinished",
  )
  assert.equal(pickNext(hub, resolver(), noAttempts, 3)?.id, "foc-hub", "two live dependents beat the doing state")
  assert.equal(
    pickNext(hub, resolver(), (id) => (id === "foc-hub" ? 3 : 0), 3)?.id,
    "foc-doing",
    "a capped ready item drops out and the next one in line takes over",
  )
  assert.equal(pickNext(hub, resolver(), () => 3, 3), undefined, "every ready item capped means no dispatch")
  assert.equal(
    pickNext([...hub].reverse(), resolver(), noAttempts, 3)?.id,
    "foc-hub",
    "the input order must not change the winner",
  )

  const twin = "2026-11-21T00:00:00.000Z"
  const order = [
    item("foc-late", { updatedAt: "2026-11-22T00:00:00.000Z" }),
    item("foc-b", { updatedAt: twin }),
    item("foc-a", { updatedAt: twin }),
  ]
  assert.equal(pickNext(order, resolver(), noAttempts, 3)?.id, "foc-a", "oldest first, then the smaller id")
  assert.equal(
    pickNext([order[2], order[1], order[0]], resolver(), noAttempts, 3)?.id,
    "foc-a",
    "the id tiebreak does not depend on the input order",
  )
  const settledOnly = [
    item("foc-done", { state: "done" }),
    item("foc-dropped", { state: "dropped" }),
    item("foc-review", { state: "review" }),
  ]
  assert.deepEqual(
    schedulerReadiness(settledOnly, resolver()),
    { ready: [settledOnly[2]], waiting: [] },
    "the review is a task, the two settled rows are nobody's task",
  )
  assert.equal(pickNext(settledOnly, resolver(), noAttempts, 3)?.id, "foc-review")
})

test("a ticket carrying applied evidence is never a ready candidate", () => {
  const items = [
    item("foc-applied-open", { evidence: ["drafted the patch", "applied:abc123"] }),
    item("foc-applied-doing", { state: "doing", evidence: ["applied:def456"] }),
    item("foc-lookalike", { evidence: ["applied without a sha"] }),
    item("foc-plain"),
  ]
  assert.deepEqual(
    schedulerReadiness(items, resolver()).ready.map((entry) => entry.id),
    ["foc-lookalike", "foc-plain"],
    "an open or doing ticket that already merged drops out of the ready set",
  )
  assert.equal(pickNext(items, resolver(), noAttempts, 3)?.id, "foc-lookalike", "the first untouched ticket is picked")
  const stripped = items.map((entry) => ({
    ...entry,
    evidence: (entry.evidence ?? []).filter((leaf) => !(typeof leaf === "string" && leaf.startsWith("applied:"))),
  }))
  assert.deepEqual(
    schedulerReadiness(stripped, resolver()).ready.map((entry) => entry.id),
    ["foc-applied-open", "foc-applied-doing", "foc-lookalike", "foc-plain"],
    "the very same rows are candidates once the applied evidence is gone",
  )
})

test("a pump never counts a ticket carrying applied evidence", () => {
  const h = harness([
    item("foc-applied-open", { evidence: ["applied:abc123"] }),
    item("foc-applied-review", { state: "review", evidence: ["applied:def456"] }),
    item("foc-plain"),
  ])
  const scheduler = createScheduler({ ...h.deps, slots: () => ({ running: 1, max: 3 }) }, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(scheduler.activity().pump.ready, 1, "only the untouched ticket is a pump candidate")
    assert.deepEqual(scheduler.activity().pump.claimed, ["foc-plain"])
    assert.match(h.starts[0] ?? "", /条目 foc-plain/u, "the pump advances the untouched ticket")
    assert.doesNotMatch(h.starts[0] ?? "", /条目 foc-applied/u, "neither merged ticket is handed to a worker")
  } finally {
    scheduler.stop()
  }
})

test("the scheduler spends its own usage kind so unrelated wakes cannot starve it", () => {
  const server = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(
    server,
    /todayBillableTokensByKind\(db, \["scheduler"\], \{ timeZone: usageTimeZone\(\) \}\)/,
    "the budget must count only the uncached scheduler spend on the configured zone",
  )
  assert.match(server, /runTurn\(ctx, log, text, signal, "scheduler"\)/, "a scheduler turn must be recorded under the scheduler kind")
  const usage = readFileSync(path.join(repoRoot, "src/memory/usage.ts"), "utf8")
  assert.match(usage, /"scheduler"/, "UsageKind must expose the scheduler kind")
})

interface ResumeHarness {
  deps: SchedulerDeps
  clock: { now: number; turn: boolean }
  starts: Array<{ text: string; settle?: (ok: boolean) => void }>
  resumes: Array<{ id: string; at: number }>
  jobFocus: Set<string>
  knob: { minutes: number }
  logs: string[]
}

function resumeHarness(
  items: FocusItem[],
  opts: { minutes?: number; startOk?: boolean } = {},
): ResumeHarness {
  const clock = { now: NOW, turn: false }
  const starts: Array<{ text: string; settle?: (ok: boolean) => void }> = []
  const resumes: Array<{ id: string; at: number }> = []
  const jobFocus = new Set<string>()
  const knob = { minutes: opts.minutes ?? 30 }
  const logs: string[] = []
  const resume: SchedulerResumeDeps = {
    minutes: () => knob.minutes,
    focusJobRunning: (focusId) => jobFocus.has(focusId),
    lastResumeAt: (focusId) => {
      const hits = resumes.filter((entry) => entry.id === focusId)
      return hits.length === 0 ? null : Math.max(...hits.map((entry) => entry.at))
    },
    countResumes: (focusId, since) =>
      resumes.filter((entry) => entry.id === focusId && entry.at >= since).length,
    recordResume: (focusId, at) => {
      resumes.push({ id: focusId, at })
    },
  }
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: resolver(),
    turnRunning: () => clock.turn,
    jobRunning: () => false,
    budget: () => schedulerBudgetState(0, 0, BUDGET),
    start: (text, settled) => {
      starts.push({ text, settle: settled })
      return opts.startOk ?? true
    },
    log: (line) => {
      logs.push(line)
    },
    readAttempts: () => 0,
    writeAttempts: () => {},
    markExhausted: () => {},
    resume,
  }
  return { deps, clock, starts, resumes, jobFocus, knob, logs }
}

function resumeStarts(seen: { starts: Array<{ text: string }> }): string[] {
  return seen.starts.filter((entry) => entry.text.startsWith(SCHEDULER_RESUME_PREFIX)).map((entry) => entry.text)
}

function idleDoing(id: string, minutes: number, overrides: Partial<FocusItem> = {}): FocusItem {
  return item(id, { state: "doing", updatedAt: new Date(NOW - minutes * MINUTE).toISOString(), ...overrides })
}

test("an idle doing focus wakes the agent to resume instead of sitting there", () => {
  const h = resumeHarness([
    idleDoing("foc-idle", 31, {
      text: "把 scheduler 的 doing 唤醒补上",
      plan: [
        { id: "read", title: "读现有 tick" },
        { id: "write", title: "写候选判定" },
      ],
      stage: "write",
      checkpoint: "跑 scheduler 的用例",
    }),
  ])
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    assert.equal(scheduler.tick(), true, "an idle doing focus turns into a wake")
    const [text] = resumeStarts(h)
    assert.ok(text !== undefined, JSON.stringify(h.starts))
    assert.match(
      text,
      /^\[ctrl\] 继续 focus foc-idle（doing 已闲置 31 分钟）：把 scheduler 的 doing 唤醒补上$/mu,
      "the wake names the focus, says how long it has been idle and repeats its text",
    )
    assert.equal(h.starts.length, 1, "one tick wakes at most one focus")
    assert.deepEqual(h.resumes, [], "the resume event waits for the wake to land")
    h.starts[0]?.settle?.(true)
    assert.deepEqual(h.resumes, [{ id: "foc-idle", at: NOW }], "a landed wake is journalled")
  } finally {
    scheduler.stop()
  }
})

test("a worker already running on another focus does not hold the doing resume back", () => {
  const h = resumeHarness([item("foc-open"), idleDoing("foc-idle", 31)])
  let release: ((jobId: string | undefined) => void) | undefined
  const dispatch: SchedulerDispatch = () =>
    new Promise<string | undefined>((resolve) => {
      release = resolve
    })
  const scheduler = createScheduler(
    { ...h.deps, dispatch, slots: () => ({ running: 0, max: 3 }) },
    { debounceMs: 0 },
  )
  try {
    assert.equal(scheduler.tick(), true, "the first tick pumps the open item into a worker")
    assert.deepEqual(resumeStarts(h), [], "the pump had no doing item to resume")
    assert.equal(scheduler.tick(), true, "the second tick still resumes the idle doing item")
    assert.match(
      resumeStarts(h)[0] ?? "",
      /^\[ctrl\] 继续 focus foc-idle/u,
      "a worker on another focus does not starve the resume wake",
    )
    release?.(undefined)
  } finally {
    scheduler.stop()
  }
})

test("a doing focus is only wakeable when nothing holds it", () => {
  const heldByJob = resumeHarness([idleDoing("foc-job", 31)])
  heldByJob.jobFocus.add("foc-job")
  const jobScheduler = createScheduler(heldByJob.deps, { debounceMs: 0 })
  try {
    jobScheduler.tick()
    assert.deepEqual(resumeStarts(heldByJob), [], "a running job on this focus keeps the wake back")
    assert.deepEqual(heldByJob.resumes, [])
  } finally {
    jobScheduler.stop()
  }

  const heldByTurn = resumeHarness([idleDoing("foc-turn", 31)])
  heldByTurn.clock.turn = true
  const turnScheduler = createScheduler(heldByTurn.deps, { debounceMs: 0 })
  try {
    turnScheduler.tick()
    assert.deepEqual(resumeStarts(heldByTurn), [], "a running turn keeps the wake back")
  } finally {
    turnScheduler.stop()
  }

  const tooFresh = resumeHarness([idleDoing("foc-fresh", 5)])
  const freshScheduler = createScheduler(tooFresh.deps, { debounceMs: 0 })
  try {
    freshScheduler.tick()
    assert.deepEqual(resumeStarts(tooFresh), [], "five minutes idle is under the default thirty")
  } finally {
    freshScheduler.stop()
  }

  const settled = resumeHarness([
    idleDoing("foc-done", 31, { state: "done" }),
    idleDoing("foc-dropped", 31, { state: "dropped" }),
  ])
  const settledScheduler = createScheduler(settled.deps, { debounceMs: 0 })
  try {
    settledScheduler.tick()
    assert.deepEqual(resumeStarts(settled), [], "done and dropped are not resumable")
    assert.deepEqual(settled.starts, [])
  } finally {
    settledScheduler.stop()
  }

  const due = resumeHarness([idleDoing("foc-due", 30)])
  const dueScheduler = createScheduler(due.deps, { debounceMs: 0 })
  try {
    assert.equal(dueScheduler.tick(), true, "exactly at the threshold is late enough")
    assert.equal(resumeStarts(due).length, 1)
  } finally {
    dueScheduler.stop()
  }
})

test("focusResumeMinutes=0 turns the doing wake off completely", () => {
  const h = resumeHarness([idleDoing("foc-off", 24 * 60)], { minutes: 0 })
  const scheduler = createScheduler(h.deps, { debounceMs: 0 })
  try {
    scheduler.tick()
    assert.deepEqual(resumeStarts(h), [], "zero means no resume wake, however long it has been idle")
    assert.deepEqual(h.resumes, [])
  } finally {
    scheduler.stop()
  }
})

test("the resume wake keeps a cooldown and a daily cap per focus", () => {
  const cooling = resumeHarness([idleDoing("foc-cool", 31)])
  cooling.resumes.push({ id: "foc-cool", at: NOW - 29 * MINUTE })
  const coolScheduler = createScheduler(cooling.deps, { debounceMs: 0 })
  try {
    coolScheduler.tick()
    assert.deepEqual(resumeStarts(cooling), [], "29 minutes after the last wake is still inside the cooldown")
    cooling.resumes.length = 0
    cooling.resumes.push({ id: "foc-cool", at: NOW - 31 * MINUTE })
    assert.equal(coolScheduler.tick(), true, "past the cooldown the wake is allowed again")
    assert.equal(resumeStarts(cooling).length, 1)
  } finally {
    coolScheduler.stop()
  }

  const capped = resumeHarness([idleDoing("foc-cap", 31)])
  for (let index = 0; index < FOCUS_RESUME_MAX_PER_WINDOW; index += 1) {
    capped.resumes.push({ id: "foc-cap", at: NOW - FOCUS_RESUME_COOLDOWN_MS - (index + 1) * MINUTE })
  }
  const capScheduler = createScheduler(capped.deps, { debounceMs: 0 })
  try {
    capScheduler.tick()
    assert.deepEqual(resumeStarts(capped), [], "three wakes in the window is the cap")
  } finally {
    capScheduler.stop()
  }

  const stale = resumeHarness([idleDoing("foc-stale-count", 31)])
  for (let index = 0; index < FOCUS_RESUME_MAX_PER_WINDOW; index += 1) {
    stale.resumes.push({ id: "foc-stale-count", at: NOW - FOCUS_RESUME_WINDOW_MS - (index + 1) * MINUTE })
  }
  const staleScheduler = createScheduler(stale.deps, { debounceMs: 0 })
  try {
    assert.equal(staleScheduler.tick(), true, "wakes older than the window do not count against the cap")
    assert.equal(resumeStarts(stale).length, 1)
  } finally {
    staleScheduler.stop()
  }
})

test("the resume text carries the plan, the stage, the checkpoint and three exits", () => {
  const text = schedulerResumeMessage(
    item("foc-plan", {
      state: "doing",
      text: "续上这条 focus",
      plan: [
        { id: "read", title: "读现状" },
        { id: "fix", title: "改代码" },
      ],
      stage: "fix",
      checkpoint: "跑 typecheck",
    }),
    42,
  )
  assert.match(text, /^\[ctrl\] 继续 focus foc-plan（doing 已闲置 42 分钟）：续上这条 focus$/mu)
  assert.match(text, /^计划：1\. 读现状 → 2\. 改代码$/mu)
  assert.match(text, /^当前阶段：2\/2 改代码$/mu)
  assert.match(text, /^断点：跑 typecheck$/mu)
  assert.match(text, /接着做这一条/u, "the exit starts by telling it to just carry on")
  assert.match(text, /open（交回队列）/, "the queue exit is spelled out")
  assert.match(text, /blocked（等谁）：把在等的人或信号写进 why/, "blocked names the why")
  assert.match(text, /dropped（不做了）：把不做的理由写进 reason/, "dropped names the reason")
})

test("a resume event is written only after the wake lands in the log", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = upsertFocus(db, {
      text: "doing 悬着的这条",
      state: "doing",
      now: new Date(NOW - 31 * MINUTE),
    })
    const wiring = (
      startOk: boolean,
    ): { scheduler: ReturnType<typeof createScheduler>; starts: Array<{ text: string; settle?: (ok: boolean) => void }> } => {
      const h = resumeHarness([], { startOk })
      const resume: SchedulerResumeDeps = {
        minutes: () => 30,
        focusJobRunning: () => false,
        lastResumeAt: (focusId) => lastFocusResumeAt(db, focusId),
        countResumes: (focusId, since) => countFocusResumes(db, focusId, since),
        recordResume: (focusId, at) => {
          appendFocusResumeEvent(db, { focusId, now: new Date(at) })
        },
      }
      const deps: SchedulerDeps = { ...h.deps, listFocus: () => [getFocus(db, created.id) as FocusItem], resume }
      return { scheduler: createScheduler(deps, { debounceMs: 0 }), starts: h.starts }
    }

    const refused = wiring(false)
    try {
      assert.equal(refused.scheduler.tick(), false, "a refused wake is not a wake")
      assert.equal(resumeStarts(refused).length, 1, "the wake text was handed to the turn starter")
      assert.deepEqual(listFocusResumeEvents(db, created.id, 0), [], "a wake that never started writes nothing")
      assert.equal(lastFocusResumeAt(db, created.id), null)
    } finally {
      refused.scheduler.stop()
    }

    const failed = wiring(true)
    try {
      assert.equal(failed.scheduler.tick(), true)
      failed.starts[0]?.settle?.(false)
      assert.deepEqual(listFocusResumeEvents(db, created.id, 0), [], "a turn that failed did not deliver the wake")
    } finally {
      failed.scheduler.stop()
    }

    const delivered = wiring(true)
    try {
      assert.equal(delivered.scheduler.tick(), true)
      assert.deepEqual(listFocusResumeEvents(db, created.id, 0), [], "the wake is only journalled once it settles")
      delivered.starts[0]?.settle?.(true)
      const events = listFocusResumeEvents(db, created.id, 0)
      assert.equal(events.length, 1, "a delivered wake is journalled exactly once")
      assert.equal(events[0]?.focusId, created.id)
      assert.equal(lastFocusResumeAt(db, created.id), NOW, "the journal carries the moment the wake landed")
      delivered.starts[0]?.settle?.(true)
      assert.equal(countFocusResumes(db, created.id, 0), 1, "settling twice cannot double count")
    } finally {
      delivered.scheduler.stop()
    }
  } finally {
    db.close()
  }
})
