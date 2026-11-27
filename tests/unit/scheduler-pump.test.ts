import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { clearFocusExhausted, getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import {
  SCHEDULER_PREFIX,
  SCHEDULER_PUMP_CLAIM_MS,
  SCHEDULER_PUMP_PREFIX,
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDay,
  schedulerExhaustedNote,
  schedulerExhaustedWhy,
  schedulerFailureKey,
  schedulerPumpMessage,
  type BlockedRef,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
} from "../../src/server/scheduler.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const BUDGET = 1_000_000
const PUMP_BUDGET = 250_000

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

interface Harness {
  deps: SchedulerDeps
  items: FocusItem[]
  clock: Clock
  starts: Array<{ text: string; settle?: (ok: boolean) => void }>
  logs: string[]
  attempts: Map<string, number>
  failures: Map<string, number>
  exhausted: Array<{ id: string; why: string }>
  cleared: string[]
}

function harness(items: FocusItem[], met: Record<string, boolean> = {}, startOk = true): Harness {
  const clock: Clock = { now: NOW, turn: false, job: true, running: 1, max: 3, billable: 0, limit: BUDGET }
  const starts: Array<{ text: string; settle?: (ok: boolean) => void }> = []
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const failures = new Map<string, number>()
  const exhausted: Array<{ id: string; why: string }> = []
  const cleared: string[] = []
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: resolver(met),
    turnRunning: () => clock.turn,
    jobRunning: () => clock.job,
    budget: () => schedulerBudgetState(clock.billable, clock.billable, clock.limit),
    start: (text, settled) => {
      starts.push({ text, settle: settled })
      return startOk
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
    clearExhausted: (id) => {
      cleared.push(id)
    },
  }
  return { deps, items, clock, starts, logs, attempts, failures, exhausted, cleared }
}

function attemptsFor(h: Harness, id: string, day: string = schedulerDay(h.clock.now)): number {
  return h.attempts.get(schedulerAttemptKey(id, day)) ?? 0
}

function failuresFor(h: Harness, id: string, day: string = schedulerDay(h.clock.now)): number {
  return h.failures.get(schedulerFailureKey(id, day)) ?? 0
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
    pumpTokenBudget?: number
  } = {},
) {
  return createScheduler(h.deps, {
    debounceMs: 0,
    cooldownMs: opts.cooldownMs ?? 0,
    maxAttemptsPerDay: opts.maxAttemptsPerDay ?? 3,
    tickMs: 0,
    ...(opts.pumpWakesPerDay === undefined ? {} : { pumpWakesPerDay: opts.pumpWakesPerDay }),
    ...(opts.pumpTokenBudget === undefined ? {} : { pumpTokenBudget: opts.pumpTokenBudget }),
  })
}

test("a free worker slot and a ready focus wake the agent with the ready list", () => {
  const h = harness([item("f1"), item("f2", { state: "doing" })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true, "the pump counts as a dispatch")
    assert.equal(h.starts.length, 1, "the agent is woken once")
    const text = h.starts[0].text
    assert.ok(text.startsWith(SCHEDULER_PUMP_PREFIX), "the wake says why it happened")
    assert.match(text, /f1：条目 f1/u)
    assert.match(text, /f2：条目 f2/u)
    assert.match(text, /空闲 worker 槽位 2\/3/u)
    assert.match(text, /自己判断先推进哪一条/u)
    assert.equal(attemptsFor(h, "f1"), 1, "the pump charges the focus it advances")
    assert.equal(attemptsFor(h, "f2"), 1)
    const pump = scheduler.activity().pump
    assert.equal(pump.enabled, true)
    assert.equal(pump.pumped, 1)
    assert.equal(pump.ready, 2)
    assert.deepEqual(pump.claimed, ["f1", "f2"], "both are in flight until the turn settles")
    assert.equal(pump.lastPumpAt, NOW)
    h.starts[0].settle?.(true)
    assert.deepEqual(scheduler.activity().pump.claimed, [], "the claim is released on settle")
  } finally {
    scheduler.stop()
  }
})

test("a free slot without a ready focus does not pump", () => {
  const h = harness([item("f1", WAITING), item("f2", { state: "blocked" })])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 0)
    assert.equal(scheduler.activity().pump.lastReason, "no-ready")
    assert.ok(h.logs.includes("scheduler pump skipped: no-ready (0 ready, 0 pumpable, slot 1/3)"))
    assert.equal(pumpLines(h).length, 1, "every skip writes exactly one line")
  } finally {
    scheduler.stop()
  }
})

test("no worker slot does not pump and the api reason says no-slot", () => {
  const h = harness([item("f1"), item("f2")])
  h.clock.running = 3
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 0)
    const pump = scheduler.activity().pump
    assert.equal(pump.lastReason, "no-slot")
    assert.equal(pump.ready, 2)
    assert.equal(pump.pumpable, 2, "the ready items are counted even when no slot holds them")
    assert.equal(attemptsFor(h, "f1"), 0)
    assert.ok(h.logs.includes("scheduler pump skipped: no-slot (2 ready, 2 pumpable, slot 3/3)"))

    h.clock.max = 0
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.activity().pump.lastReason, "no-slot", "a zero cap never looks like a free slot")
    assert.equal(h.starts.length, 0)
  } finally {
    scheduler.stop()
  }
})

test("a focus already in flight is not pumped twice, and a stuck claim expires", () => {
  const h = harness([item("f1")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "the second tick has nothing left to claim")
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.activity().pump.lastReason, "already-pumping")
    assert.equal(attemptsFor(h, "f1"), 1, "an in-flight focus is charged once")

    h.clock.now += SCHEDULER_PUMP_CLAIM_MS
    assert.equal(scheduler.tick(), true, "a claim that never settled cannot stop the pump forever")
    assert.equal(h.starts.length, 2)
    assert.ok(h.logs.some((line) => line.includes("scheduler pump claim expired")), "the expiry is logged")
    assert.deepEqual(scheduler.activity().pump.claimed, ["f1"])
  } finally {
    scheduler.stop()
  }
})

test("a focus out of daily attempts stops pumping while the others keep going", () => {
  const h = harness([item("f1"), item("f2")])
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 3)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    const text = h.starts[0].text
    assert.doesNotMatch(text, /f1/u, "the spent focus is not offered again")
    assert.match(text, /f2/u)
    assert.equal(attemptsFor(h, "f1"), 3, "the spent focus keeps its count")
    assert.equal(attemptsFor(h, "f2"), 1)
    h.starts[0].settle?.(true)

    h.items.length = 0
    h.items.push(item("f1"))
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false)
    const quiet = scheduler.activity().pump
    assert.equal(quiet.lastReason, "all-exhausted")
    assert.equal(quiet.ready, 1, "the exhausted focus is still ready")
    assert.equal(quiet.pumpable, 0, "but nothing can be offered")
    assert.equal(pumpLines(h).filter((line) => line.includes("all-exhausted")).length, 1)
  } finally {
    scheduler.stop()
  }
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
    assert.equal(scheduler.tick(), false, "the last millisecond of the day is still spent")
    assert.equal(scheduler.activity().pump.lastReason, "all-exhausted")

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

test("a success clears the failure count and two consecutive failures back the focus off", () => {
  const h = harness([item("f1")])
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    h.starts[0].settle?.(false)
    assert.equal(attemptsFor(h, "f1"), 0, "a failed pump gives the attempt back")
    assert.equal(failuresFor(h, "f1"), 1)

    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true, "one failure is not enough to back off")
    h.starts[1].settle?.(true)
    assert.equal(failuresFor(h, "f1"), 0, "a settled turn clears the consecutive failures")
    assert.equal(attemptsFor(h, "f1"), 1)

    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true)
    h.starts[2].settle?.(false)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true)
    h.starts[3].settle?.(false)
    assert.equal(failuresFor(h, "f1"), 2)

    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 4, "two consecutive failures stop the automatic push")
    assert.equal(scheduler.activity().pump.lastReason, "backed-off")

    const tomorrow = new Date(h.clock.now)
    tomorrow.setHours(24, 0, 1, 0)
    h.clock.now = tomorrow.getTime()
    assert.equal(scheduler.tick(), true, "a new local day clears the backoff")
    assert.equal(h.starts.length, 5)
  } finally {
    scheduler.stop()
  }
})

test("a backed-off focus leaves the other ready focus pumpable", () => {
  const h = harness([item("f1"), item("f2")])
  h.failures.set(schedulerFailureKey("f1", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.doesNotMatch(h.starts[0].text, /f1/u)
    assert.match(h.starts[0].text, /f2/u)
    assert.equal(attemptsFor(h, "f2"), 1)
    assert.equal(attemptsFor(h, "f1"), 0, "a backed-off focus is not charged")
  } finally {
    scheduler.stop()
  }
})

test("a spent pump budget stops the pump with the budget-stop reason", () => {
  const h = harness([item("f1")])
  h.clock.billable = PUMP_BUDGET
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 0)
    const pump = scheduler.activity().pump
    assert.equal(pump.lastReason, "budget-stop")
    assert.equal(pump.tokenBudget, PUMP_BUDGET)
    assert.equal(attemptsFor(h, "f1"), 0, "a stopped pump spends no quota either")

    h.clock.billable = PUMP_BUDGET - 1
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), true, "one billable token below the cap still pumps")
    h.starts[0].settle?.(true)

    h.clock.billable = BUDGET
    h.clock.limit = BUDGET
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false, "the scheduler budget itself still pauses the pump")
    assert.equal(scheduler.activity().pump.lastReason, "budget-stop")
  } finally {
    scheduler.stop()
  }
})

test("a dispatch is never doubled by a pump inside the cooldown", () => {
  const h = harness([item("f1")])
  h.clock.job = false
  const scheduler = schedulerFor(h, { cooldownMs: MINUTE })
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_PREFIX), "the normal dispatch still goes first")
    h.starts[0].settle?.(true)

    h.clock.now += 5_000
    h.clock.job = true
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 1, "the pump waits out the cooldown of the dispatch just made")
    assert.equal(scheduler.activity().pump.lastReason, "cooldown")

    h.clock.now += MINUTE
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 2)
    assert.ok(h.starts[1].text.startsWith(SCHEDULER_PUMP_PREFIX))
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
    assert.equal(h.starts.length, 0)
    assert.ok(
      h.logs.includes("scheduler pump failed: slot probe failed"),
      "a pump failure degrades to one log line",
    )
    h.clock.job = false
    assert.equal(scheduler.tick(), true, "the ordinary dispatch path still works")
    assert.equal(h.starts.length, 1)
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_PREFIX))
  } finally {
    scheduler.stop()
  }
})

test("the pump clears a stale quota note and rewrites it only at the cap", () => {
  const h = harness([item("f1"), item("f2")])
  h.attempts.set(schedulerAttemptKey("f1", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.exhausted, [{ id: "f1", why: "今日自动调度 3 次未完成，明天自动重试" }])
    assert.deepEqual(h.cleared, ["f2"], "a focus below its cap drops yesterday's note")
  } finally {
    scheduler.stop()
  }
})

test("the pump message lists at most five focus and names the free slots", () => {
  const items = Array.from({ length: 7 }, (_, index) => item(`f${index + 1}`))
  const text = schedulerPumpMessage(items, { running: 2, max: 3 })
  assert.match(text, /空闲 worker 槽位 1\/3/u)
  assert.match(text, /f5：/u)
  assert.doesNotMatch(text, /f6：/u)
})

test("the api exposes the ready count and the pump reason", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/agent-routes.ts"), "utf8")
  assert.match(source, /pump: activity\.pump/)
  const schedulerSource = readFileSync(path.join(repoRoot, "src/server/scheduler.ts"), "utf8")
  for (const reason of ["no-slot", "already-pumping", "all-exhausted", "budget-stop", "backed-off"]) {
    assert.ok(schedulerSource.includes(`"${reason}"`), `${reason} must stay part of the reason enum`)
  }
})

test("a refused pump start charges nothing and is retried later", () => {
  const h = harness([item("f1")], {}, false)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 1, "the wake was offered once")
    assert.equal(attemptsFor(h, "f1"), 0, "a refused start spends no quota")
    assert.deepEqual(scheduler.activity().pump.claimed, [])
    assert.equal(scheduler.activity().pump.lastReason, "turn-running")
    assert.equal(scheduler.activity().pump.pumped, 0)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 2, "the next tick offers it again instead of giving up")
    assert.equal(failuresFor(h, "f1"), 0, "a refused start is not a failure")
  } finally {
    scheduler.stop()
  }
})

test("a hard daily wake cap stops the pump even when the token budget is fine", () => {
  const h = harness([item("f1")])
  const scheduler = schedulerFor(h, { pumpWakesPerDay: 1 })
  try {
    assert.equal(scheduler.tick(), true)
    h.starts[0].settle?.(true)
    assert.equal(scheduler.activity().pump.wakesToday, 1)
    h.clock.now += 1_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.starts.length, 1)
    assert.equal(scheduler.activity().pump.lastReason, "wake-cap")
    assert.equal(scheduler.activity().pump.wakeCap, 1)
    const tomorrow = new Date(h.clock.now)
    tomorrow.setHours(24, 0, 1, 0)
    h.clock.now = tomorrow.getTime()
    assert.equal(scheduler.tick(), true, "the cap is per local day")
    assert.equal(scheduler.activity().pump.wakesToday, 1)
  } finally {
    scheduler.stop()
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

test("the dispatch path skips a backed-off focus and counts a failed turn", () => {
  const h = harness([item("f1"), item("f2")])
  h.clock.job = false
  h.failures.set(schedulerFailureKey("f1", schedulerDay(NOW)), 2)
  const scheduler = schedulerFor(h)
  try {
    assert.equal(scheduler.tick(), true)
    assert.equal(h.starts.length, 1)
    assert.ok(h.starts[0].text.startsWith(SCHEDULER_PREFIX), "the deterministic next step still goes first")
    assert.match(h.starts[0].text, /条目 f2/u)
    assert.doesNotMatch(h.starts[0].text, /条目 f1/u)
    h.starts[0].settle?.(false)
    assert.equal(failuresFor(h, "f2"), 1, "a failed dispatch counts against that focus")
    assert.equal(attemptsFor(h, "f2"), 0, "and gives the attempt back")
  } finally {
    scheduler.stop()
  }
})
