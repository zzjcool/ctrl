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
import { createScheduler, pickNext, schedulerBudgetState } from "../../src/server/scheduler.ts"
import type { SchedulerDeps } from "../../src/server/scheduler.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const SKIP_LINE = "scheduler skipped: turn or job running (from ticker)"
const JOB_SKIP_LINE = "scheduler skipped: job running (from ticker)"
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
  clock: { now: number; turn: boolean; job: boolean }
  starts: Array<{ text: string; settled?: (ok: boolean) => void }>
  logs: string[]
  attempts: Map<string, number>
}

function probe(db: DatabaseSync): Probe {
  const clock = { now: NOW, turn: false, job: false }
  const starts: Array<{ text: string; settled?: (ok: boolean) => void }> = []
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items(db),
    resolveRef: (ref) => resolveRef(db, ref, clock.now),
    turnRunning: () => clock.turn,
    jobRunning: () => clock.job,
    budget: () => schedulerBudgetState(0, 0, 0),
    start: (text, settled) => {
      starts.push({ text, settled })
      return true
    },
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
  }
  return { deps, clock, starts, logs, attempts }
}

function attemptsOn(p: Probe, id: string): number {
  for (const [key, value] of p.attempts) if (key.startsWith(`${id}:`)) return value
  return 0
}

function idleLines(p: Probe): string[] {
  return p.logs.filter((line) => line.startsWith("scheduler idle —"))
}

function idleLine(p: Probe): string | undefined {
  return idleLines(p)[0]
}

function heldLines(p: Probe): string[] {
  return p.logs.filter((line) => line.startsWith("scheduler skipped"))
}

function budgetLines(p: Probe): string[] {
  return p.logs.filter((line) => line.startsWith("scheduler paused") || line.startsWith("scheduler resumed"))
}

test("a focus in review is never dispatched and it unlocks the item that waits on it", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-review", { state: "review" })
    seed(db, "foc-next", { blockedBy: [{ kind: "focus", id: "foc-review" }] })

    assert.equal(pickFirst(db), "foc-next", "the dependent must become ready while its blocker sits in review")
    assert.deepEqual(
      resolveRef(db, { kind: "focus", id: "foc-review" }, NOW),
      { kind: "focus", id: "foc-review", met: true, detail: "state=review" },
      "review means the work is done enough to unblock whatever depends on it",
    )
    assert.equal(pickFirst(db, "review"), undefined, "a review item waits for a person, not for us")
  } finally {
    db.close()
  }
})

test("a focus in review does not inflate the waiting count", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-review", { state: "review" })
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0 })
    try {
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(p.starts, [])
      assert.equal(idleLine(p), "scheduler idle — 0 ready (0 dispatchable today), 0 waiting")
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
      assert.equal(p.starts.length, 1)

      p.clock.now += DAY
      assert.equal(scheduler.tick(), true, "the next day brings the item back without a person")
      assert.equal(p.starts.length, 2)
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

test("a failed turn gives the attempt back", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-429")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 2 })
    try {
      assert.equal(scheduler.tick(), true)
      const first = p.starts[0]
      assert.equal(typeof first.settled, "function", "the scheduler has to learn how the turn went")
      assert.equal(attemptsOn(p, "foc-429"), 1)
      first.settled?.(false)
      assert.equal(attemptsOn(p, "foc-429"), 0, "an infra failure must not spend the item quota")
      first.settled?.(false)
      assert.equal(attemptsOn(p, "foc-429"), 0, "settling twice must not roll back twice")
      assert.ok(
        p.logs.some((line) => line.includes("foc-429") && line.includes("given back")),
        p.logs.join("\n"),
      )

      assert.equal(scheduler.tick(), true)
      p.starts[1].settled?.(false)
      assert.equal(attemptsOn(p, "foc-429"), 0, "two failures still cost nothing")

      assert.equal(scheduler.tick(), true)
      p.starts[2].settled?.(true)
      assert.equal(attemptsOn(p, "foc-429"), 1, "a turn that ran keeps its attempt")
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("a held dispatcher speaks on a new reason and again after ten quiet minutes", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-held")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      p.clock.turn = true
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(p.starts, [])
      assert.deepEqual(heldLines(p), [SKIP_LINE], "the first skip must leave a trace")

      for (let i = 1; i <= 5; i += 1) {
        p.clock.now = NOW + i * MINUTE
        assert.equal(scheduler.tick(), false)
      }
      assert.deepEqual(heldLines(p), [SKIP_LINE], "five more skipped ticks must not repeat the line")

      p.clock.now = NOW + 10 * MINUTE
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(heldLines(p), [SKIP_LINE, SKIP_LINE], "ten quiet minutes still leave one heartbeat")

      p.clock.turn = false
      p.clock.job = true
      p.clock.now = NOW + 10 * MINUTE + 1
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(
        heldLines(p),
        [SKIP_LINE, SKIP_LINE, JOB_SKIP_LINE],
        "a changed reason is logged even inside the throttle window",
      )

      p.clock.job = false
      assert.equal(scheduler.tick(), true)
      assert.equal(p.starts.length, 1)
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("five identical holds write one line while the counter keeps all five", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-quiet")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      p.clock.turn = true
      for (let i = 0; i < 5; i += 1) {
        p.clock.now = NOW + i * MINUTE
        assert.equal(scheduler.tick(), false)
      }
      assert.deepEqual(p.starts, [])
      assert.deepEqual(heldLines(p), [SKIP_LINE], "one state is one line however often it is redrawn")
      assert.deepEqual(scheduler.activity().skipped, {
        turnRunning: 5,
        jobRunning: 0,
        overBudget: 0,
        cooldown: 0,
        other: 0,
      })
      assert.equal(scheduler.activity().suppressed, 4)
      assert.equal(scheduler.activity().lastSkipReason, "turnRunning")
      assert.equal(scheduler.activity().lastSkipAt, NOW + 4 * MINUTE)
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("a changed hold reason earns its own line and its own counter", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-shift")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      p.clock.turn = true
      assert.equal(scheduler.tick(), false)
      p.clock.turn = false
      p.clock.job = true
      p.clock.now = NOW + MINUTE
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(heldLines(p), [SKIP_LINE, JOB_SKIP_LINE], "the second line must name the new reason")
      assert.deepEqual(scheduler.activity().skipped, {
        turnRunning: 1,
        jobRunning: 1,
        overBudget: 0,
        cooldown: 0,
        other: 0,
      })
      assert.equal(scheduler.activity().suppressed, 0)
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
      assert.deepEqual(p.starts, [])
      assert.deepEqual(budgetLines(p), [PAUSE_LINE], "a paused budget is one line, not five")
      assert.equal(scheduler.activity().skipped.overBudget, 5)

      spent = false
      p.clock.now = NOW + 6 * MINUTE
      assert.equal(scheduler.tick(), true, "the freed budget lets the item through")
      assert.deepEqual(budgetLines(p), [PAUSE_LINE, RESUME_LINE])
      assert.equal(p.starts.length, 1)
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("a redrawn idle line needs a changed count to be written again", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-wait", { blockedBy: [{ kind: "user", note: "等用户拍板" }] })
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0 })
    try {
      for (let i = 0; i < 4; i += 1) {
        p.clock.now = NOW + i * MINUTE
        assert.equal(scheduler.tick(), false)
      }
      assert.deepEqual(
        idleLines(p),
        ["scheduler idle — 0 ready (0 dispatchable today), 1 waiting (top: user × 1)"],
        "four identical idle ticks are one line",
      )

      seed(db, "foc-wait-2", { blockedBy: [{ kind: "user", note: "等用户验收" }] })
      p.clock.now = NOW + 5 * MINUTE
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(idleLines(p), [
        "scheduler idle — 0 ready (0 dispatchable today), 1 waiting (top: user × 1)",
        "scheduler idle — 0 ready (0 dispatchable today), 2 waiting (top: user × 2)",
      ])
      assert.equal(scheduler.activity().suppressed, 3)
    } finally {
      scheduler.stop()
    }
  } finally {
    db.close()
  }
})

test("every brake still holds after the logs learned to stay quiet", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-brake")
    const held = probe(db)
    const heldScheduler = createScheduler(held.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      held.clock.turn = true
      assert.equal(heldScheduler.tick(), false, "a running turn still blocks")
      held.clock.turn = false
      held.clock.job = true
      assert.equal(heldScheduler.tick(), false, "a running job still blocks")
      assert.deepEqual(held.starts, [])
    } finally {
      heldScheduler.stop()
    }

    const cooled = probe(db)
    const cooledScheduler = createScheduler(cooled.deps, { debounceMs: 0, cooldownMs: MINUTE })
    try {
      assert.equal(cooledScheduler.tick(), true)
      cooled.clock.now = NOW + MINUTE - 1
      assert.equal(cooledScheduler.tick(), false, "the cooldown still blocks")
      assert.equal(cooled.starts.length, 1)
      assert.equal(cooledScheduler.activity().skipped.cooldown, 1)
      cooled.clock.now = NOW + MINUTE + 1
      assert.equal(cooledScheduler.tick(), true)
      assert.equal(cooled.starts.length, 2)
    } finally {
      cooledScheduler.stop()
    }

    const capped = probe(db)
    const cappedScheduler = createScheduler(capped.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 1 })
    try {
      assert.equal(cappedScheduler.tick(), true)
      assert.equal(cappedScheduler.tick(), false, "a spent daily quota still blocks")
      assert.equal(capped.starts.length, 1)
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
      assert.equal(p.starts.length, 1)
      assert.ok(p.starts[0].text.includes("条目 foc-doing"), p.starts[0].text)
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
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      p.clock.turn = true
      assert.equal(scheduler.tick(), false)
      assert.equal(scheduler.activity().lastTickAt, NOW, "the held tick still records the moment it entered")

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
      assert.deepEqual(p.starts, [])
    } finally {
      scheduler.stop()
    }

    const paused = probe(db)
    const pausedScheduler = createScheduler(
      { ...paused.deps, budget: () => schedulerBudgetState(10, 10, 10) },
      { debounceMs: 0, cooldownMs: 0 },
    )
    try {
      paused.clock.now = NOW + 20 * MINUTE
      assert.equal(pausedScheduler.tick(), false, "a spent budget still blocks the tick")
      assert.equal(
        pausedScheduler.activity().lastTickAt,
        NOW + 20 * MINUTE,
        "the budget brake is downstream of the tick clock, so it cannot freeze it",
      )
      assert.equal(pausedScheduler.activity().lastSkipReason, "overBudget")
    } finally {
      pausedScheduler.stop()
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
      assert.deepEqual(p.starts, [])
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
