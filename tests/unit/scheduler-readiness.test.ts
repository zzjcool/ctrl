import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { META_FILENAME } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  MAX_FOCUS_LIMIT,
  getFocus,
  listFocus,
  noteFocusExhausted,
  resolveRef,
  settleDeadDependencies,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import type { BlockedRef, FocusItem, ResolvedRef, UpsertFocusInput } from "../../src/memory/focus.ts"
import { createScheduler, pickNext, schedulerBudgetState, schedulerDay } from "../../src/server/scheduler.ts"
import type { SchedulerDeps } from "../../src/server/scheduler.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const PAUSE_LINE = "scheduler paused — the daily token budget is spent"
const RESUME_LINE = "scheduler resumed — the daily token budget is available"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const noAttempts = (): number => 0

function resolveAt(db: DatabaseSync): (ref: BlockedRef) => ResolvedRef {
  return (ref) => resolveRef(db, ref, NOW)
}

function items(db: DatabaseSync): FocusItem[] {
  return listFocus(db, { limit: MAX_FOCUS_LIMIT })
}

function seed(db: DatabaseSync, id: string, input: Partial<UpsertFocusInput> = {}): void {
  upsertFocusStrict(db, {
    id,
    text: `条目 ${id}`,
    accept: "面板能用",
    evidence: ["做到一半"],
    why: "在等人",
    ...input,
  })
}

function pickFirst(db: DatabaseSync, state?: FocusItem["state"]): string | undefined {
  const list = items(db).filter((item) => state === undefined || item.state === state)
  return pickNext(list, resolveAt(db), noAttempts, 3)?.id
}

function writeJobMeta(home: string, id: string, meta: Record<string, unknown>): void {
  const dir = path.join(home, "jobs", id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, META_FILENAME),
    JSON.stringify({
      id,
      task: "scheduler probe",
      cwd: home,
      model: "fake-model",
      thinking: "off",
      startedAt: "2026-11-23T10:10:10.000Z",
      ...meta,
    }),
  )
}

interface Probe {
  deps: SchedulerDeps
  clock: { now: number }
  dispatches: string[]
  tasks: string[]
  attentions: Array<{ focusId: string; kind: string; summary: string }>
  logs: string[]
  attempts: Map<string, number>
  failures: Map<string, number>
}

function probe(db: DatabaseSync, opts: { dispatchOk?: boolean } = {}): Probe {
  const clock = { now: NOW }
  const dispatches: string[] = []
  const tasks: string[] = []
  const attentions: Array<{ focusId: string; kind: string; summary: string }> = []
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const failures = new Map<string, number>()
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items(db),
    resolveRef: (ref) => resolveRef(db, ref, clock.now),
    budget: () => schedulerBudgetState(0, 0, 0),
    dispatch: (focusId, task) => {
      if (opts.dispatchOk === false) return undefined
      dispatches.push(focusId)
      tasks.push(task)
      return `job-${dispatches.length}`
    },
    slots: () => ({ running: 0, max: 2 }),
    jobAlive: () => false,
    noteAttention: (input) => {
      attentions.push({ focusId: input.focusId, kind: input.kind, summary: input.summary })
    },
    clearAttention: () => {},
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (id, day) => attempts.get(`${id}:${day}`) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(`${id}:${day}`, n)
    },
    markExhausted: (id, why) => {
      noteFocusExhausted(db, id, why)
    },
    readFailures: (id, day) => failures.get(`${id}:${day}`) ?? 0,
    writeFailures: (id, day, n) => {
      failures.set(`${id}:${day}`, n)
    },
  }
  return { deps, clock, dispatches, tasks, attentions, logs, attempts, failures }
}

function attemptsOn(p: Probe, id: string): number {
  for (const [key, value] of p.attempts) if (key.startsWith(`${id}:`)) return value
  return 0
}

function failuresOn(p: Probe, id: string): number {
  for (const [key, value] of p.failures) if (key.startsWith(`${id}:`)) return value
  return 0
}

function budgetLines(p: Probe): string[] {
  return p.logs.filter((line) => line.startsWith("scheduler paused") || line.startsWith("scheduler resumed"))
}

test("a focus in review is dispatched and it still unlocks the item that waits on it", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-review", { state: "review" })
    seed(db, "foc-next", { blockedBy: [{ kind: "focus", id: "foc-review" }] })

    assert.deepEqual(
      resolveRef(db, { kind: "focus", id: "foc-review" }, NOW),
      { kind: "focus", id: "foc-review", met: true, detail: "state=review" },
      "review means the work is done enough to unblock whatever depends on it",
    )
    assert.equal(pickFirst(db), "foc-review", "the review is the next task, not a dead end waiting for a person")
  } finally {
    db.close()
  }
})

test("a focus in review goes out to a worker instead of counting as idle", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-review", { state: "review" })
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0 })
    try {
      assert.equal(scheduler.tick(), true)
      assert.deepEqual(p.dispatches, ["foc-review"], "a review is handed to a worker instead of being parked")
      assert.equal(attemptsOn(p, "foc-review"), 1, "the review pass spends an attempt like any other task")
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("an exhausted daily quota keeps the item open and the next day brings it back", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-quota")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 1 })
    try {
      assert.equal(scheduler.tick(), true)
      assert.equal(attemptsOn(p, "foc-quota"), 1)

      const spent = getFocus(db, "foc-quota")
      assert.equal(spent?.state, "open", "a spent quota is not a blocked item")
      assert.match(String(spent?.why), /明天/, "the note must say when the item comes back")
      assert.deepEqual(spent?.blockedBy ?? [], [], "no user ref may pin the item shut")

      assert.equal(scheduler.tick(), false, "the rest of today is spent")
      assert.equal(p.dispatches.length, 1)

      p.clock.now += DAY
      assert.equal(scheduler.tick(), true, "the next day brings the item back without a person")
      assert.equal(p.dispatches.length, 2)
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("the server answers a spent quota with a note, never with a blocked row", () => {
  const server = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(server, /noteFocusExhausted/, "the quota note must keep the row where the scheduler can retry it")
  assert.doesNotMatch(server, /state: "blocked"/, "a spent quota must not become a terminal blocked state")
})

test("a refused dispatch counts a failure without spending the daily attempt", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-429")
    const p = probe(db, { dispatchOk: false })
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 2, pumpBackoff: 0 })
    try {
      assert.equal(scheduler.tick(), false, "a dispatch that cannot start starts nothing")
      assert.deepEqual(p.dispatches, [])
      assert.equal(attemptsOn(p, "foc-429"), 0, "an infra failure must not spend the item quota")
      assert.equal(failuresOn(p, "foc-429"), 1, "the failure is counted against that focus")
      assert.equal((getFocus(db, "foc-429") as FocusItem).state, "open", "the row stays where the next tick can retry it")
      assert.ok(
        p.logs.some((line) => line.includes("foc-429") && line.includes("stays ready for the next tick")),
        p.logs.join("\n"),
      )
      assert.deepEqual(scheduler.activity().pump.claimed, [], "a dispatch that never started leaves no claim")

      assert.equal(scheduler.tick(), false, "the retry is the next tick's business")
      assert.equal(failuresOn(p, "foc-429"), 2, "a second refusal counts a second failure")
      assert.equal(attemptsOn(p, "foc-429"), 0, "two refusals still cost nothing")
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("a spent budget speaks once on the way in and once on the way out", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-budget")
    const p = probe(db)
    let spent = true
    const deps: SchedulerDeps = {
      ...p.deps,
      budget: () => schedulerBudgetState(spent ? 10 : 9, spent ? 10 : 9, 10),
    }
    const scheduler = createScheduler(deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      for (let i = 0; i < 5; i += 1) {
        p.clock.now = NOW + i * MINUTE
        assert.equal(scheduler.tick(), false)
      }
      assert.deepEqual(p.dispatches, [])
      assert.deepEqual(budgetLines(p), [PAUSE_LINE], "a paused budget is one line, not five")
      assert.equal(scheduler.activity().skipped.overBudget, 5)
      assert.equal(scheduler.activity().suppressed, 4, "the four quiet ticks are counted, not reprinted")

      spent = false
      p.clock.now = NOW + 6 * MINUTE
      assert.equal(scheduler.tick(), true, "the freed budget lets the item through")
      assert.deepEqual(budgetLines(p), [PAUSE_LINE, RESUME_LINE])
      assert.equal(p.dispatches.length, 1)
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("every brake still holds: the budget, the cooldown and the spent quota", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-brake")
    const paused = probe(db)
    const pausedScheduler = createScheduler(
      { ...paused.deps, budget: () => schedulerBudgetState(1, 1, 1) },
      { debounceMs: 0, cooldownMs: 0 },
    )
    try {
      assert.equal(pausedScheduler.tick(), false, "a spent budget still blocks")
      assert.deepEqual(paused.dispatches, [])
      assert.equal(pausedScheduler.activity().skipped.overBudget, 1)
    } finally {
      pausedScheduler.stop()
    }

    const cooled = probe(db)
    const cooledScheduler = createScheduler(cooled.deps, { debounceMs: 0, cooldownMs: MINUTE })
    try {
      assert.equal(cooledScheduler.tick(), true)
      cooled.clock.now = NOW + MINUTE - 1
      assert.equal(cooledScheduler.tick(), false, "the cooldown still blocks")
      assert.equal(cooled.dispatches.length, 1)
      assert.equal(cooledScheduler.activity().skipped.cooldown, 1)
      cooled.clock.now = NOW + MINUTE + 1
      assert.equal(cooledScheduler.tick(), true)
      assert.equal(cooled.dispatches.length, 2)
    } finally {
      cooledScheduler.stop()
    }

    const capped = probe(db)
    capped.attempts.set(`foc-brake:${schedulerDay(NOW)}`, 1)
    const cappedScheduler = createScheduler(capped.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 1 })
    try {
      assert.equal(cappedScheduler.tick(), false, "a spent daily quota still blocks")
      assert.deepEqual(capped.dispatches, [])
      assert.equal(capped.attentions.length, 1, "the exhausted focus is handed to a human instead")
      assert.equal(capped.attentions[0]?.kind, "blocked_user")
      assert.match(capped.attentions[0]?.summary ?? "", /派单次数已经用完/u)
    } finally {
      cappedScheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("a job whose process died is never a success, and the sweep unpins the item it held", () => {
  const home = mkdtempSync(path.join(tmpdir(), "scheduler-lost-"))
  const db = openMemoryDb(":memory:")
  const lost = "20261123T101010Z-lost01"
  const live = "20261123T101011Z-live01"
  try {
    writeJobMeta(home, lost, { pid: 0 })
    writeJobMeta(home, live, { pid: process.pid })
    const source = { db, agentHome: home }

    assert.deepEqual(resolveRef(source, { kind: "job", id: lost }, NOW), {
      kind: "job",
      id: lost,
      met: false,
      detail: "lost",
    })
    assert.deepEqual(resolveRef(source, { kind: "job", id: live }, NOW), {
      kind: "job",
      id: live,
      met: false,
      detail: "running",
    })

    upsertFocusStrict(db, {
      id: "foc-lost",
      text: "等一个已经死掉的 job",
      state: "blocked",
      why: "等 job 收尾",
      blockedBy: [{ kind: "job", id: lost }],
    })
    upsertFocusStrict(db, {
      id: "foc-live",
      text: "等一个还在跑的 job",
      state: "blocked",
      why: "等 job 收尾",
      blockedBy: [{ kind: "job", id: live }],
    })
    const settled = settleDeadDependencies(source, new Date(NOW))
    assert.deepEqual(settled.map((entry) => entry.id), ["foc-lost"], "only the dead job unpins its item")
    const unpinned = getFocus(db, "foc-lost") as FocusItem
    assert.equal(unpinned.state, "blocked")
    assert.equal(unpinned.blockedBy, undefined, "nothing is left waiting on a process that is gone")
    assert.match(unpinned.why ?? "", /lost/u, "the note records what the job did instead of finishing")
    const stillLive = getFocus(db, "foc-live") as FocusItem
    assert.deepEqual(stillLive.blockedBy, [{ kind: "job", id: live }], "a running job keeps pinning its item")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("open and doing items that are ready are still picked", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-blocked", { state: "blocked", blockedBy: [{ kind: "user", note: "等用户拍板" }] })
    seed(db, "foc-open")
    seed(db, "foc-doing", { state: "doing" })

    assert.equal(pickFirst(db), "foc-doing", "doing still outranks open")
    assert.equal(pickFirst(db, "open"), "foc-open")

    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0 })
    try {
      assert.equal(scheduler.tick(), true)
      assert.deepEqual(p.dispatches, ["foc-open"], "doing belongs to the agent, so the pump sends the open one")
      assert.match(p.tasks[0] ?? "", /条目 foc-open/u)
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("a held scheduler still moves its tick clock, which is not the dispatch clock", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-tick-held")
    const p = probe(db)
    const scheduler = createScheduler(
      { ...p.deps, budget: () => schedulerBudgetState(1, 1, 1) },
      { debounceMs: 0, cooldownMs: 0 },
    )
    try {
      assert.equal(scheduler.tick(), false, "a spent budget still blocks the tick")
      assert.equal(scheduler.activity().lastTickAt, NOW, "the held tick still records the moment it entered")
      assert.equal(scheduler.activity().lastSkipReason, "overBudget")

      p.clock.now = NOW + 3 * MINUTE
      assert.equal(scheduler.tick(), false)
      assert.equal(
        scheduler.activity().lastTickAt,
        NOW + 3 * MINUTE,
        "a blocked tick keeps the tick clock moving, so a stuck clock means the tick never ran at all",
      )
      assert.equal(scheduler.activity().lastSkipAt, NOW + 3 * MINUTE, "the skip clock moves with the hold")
      assert.equal(
        scheduler.stats().lastDispatchAt,
        null,
        "the dispatch clock never moved because nothing was ever dispatched",
      )
      assert.deepEqual(p.dispatches, [])
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("the scheduler tick clock advances even when nothing is dispatchable", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-tick-idle", { blockedBy: [{ kind: "user", note: "等用户拍板" }] })
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0 })
    try {
      assert.equal(scheduler.tick(), false)
      assert.equal(scheduler.activity().lastTickAt, NOW, "an idle tick is still a tick")
      p.clock.now = NOW + 2 * MINUTE
      assert.equal(scheduler.tick(), false)
      assert.equal(scheduler.activity().lastTickAt, NOW + 2 * MINUTE, "and it keeps advancing while idle")
      assert.deepEqual(p.dispatches, [])
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("the skip clock keeps its old behaviour: a blocked tick moves it and an idle tick does not", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-tick-skip")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: MINUTE })
    try {
      assert.equal(scheduler.tick(), true)
      assert.equal(scheduler.activity().lastSkipAt, null, "a dispatch is not a skip")
      p.clock.now = NOW + 30_000
      assert.equal(scheduler.tick(), false, "the cooldown still blocks")
      assert.equal(scheduler.activity().lastSkipAt, NOW + 30_000, "a blocked tick still stamps the skip clock")
      assert.equal(scheduler.activity().lastTickAt, NOW + 30_000, "the tick clock agrees on that same blocked tick")
      assert.equal(scheduler.stats().lastDispatchAt, NOW, "the dispatch clock stays where the dispatch left it")
    } finally {
      scheduler.stop()
    }

    const quietDb = openMemoryDb(":memory:")
    try {
      seed(quietDb, "foc-tick-quiet", { blockedBy: [{ kind: "user", note: "等用户验收" }] })
      const q = probe(quietDb)
      const quiet = createScheduler(q.deps, { debounceMs: 0 })
      try {
        q.clock.now = NOW + 10 * MINUTE
        assert.equal(quiet.tick(), false)
        q.clock.now = NOW + 12 * MINUTE
        assert.equal(quiet.tick(), false)
        assert.equal(quiet.activity().lastSkipAt, null, "two idle ticks leave the skip clock null, exactly as before")
        assert.equal(
          quiet.activity().lastTickAt,
          NOW + 12 * MINUTE,
          "the tick clock is the one that moves while the skip clock stays null",
        )
      } finally {
        quiet.stop()
      }
    } finally {
      quietDb.close()
    }
  } finally {
    db.close()
  }
})

test("a scheduler that never ticked reports a null tick clock rather than zero or undefined", () => {
  const db = openMemoryDb(":memory:")
  try {
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0 })
    try {
      assert.equal(scheduler.activity().lastTickAt, null)
      assert.notEqual(scheduler.activity().lastTickAt, 0, "zero would read as the epoch, a tick that never happened")
      assert.equal(scheduler.activity().lastTickAt === undefined, false, "the key exists and holds null")
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("the dispatch stats keep their three keys and gain no tick clock", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-tick-stats")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      assert.equal(scheduler.tick(), true)
      assert.deepEqual(Object.keys(scheduler.stats()).sort(), ["dispatched", "lastDispatchAt", "notified"])
      assert.equal(scheduler.stats().dispatched, 1)
      assert.equal(scheduler.activity().lastTickAt, NOW, "the tick clock lives on activity(), not on stats()")
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("a stopped scheduler leaves the tick clock where the last live tick put it", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-tick-stop")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0 })
    assert.equal(scheduler.tick(), true)
    assert.equal(scheduler.activity().lastTickAt, NOW)
    scheduler.stop()
    p.clock.now = NOW + MINUTE
    assert.equal(scheduler.tick(), false, "a stopped scheduler refuses the tick")
    assert.equal(
      scheduler.activity().lastTickAt,
      NOW,
      "stop does not refresh the tick clock, so a frozen clock plus a stopped scheduler is explainable",
    )
  } finally {
    db.close()
  }
})
