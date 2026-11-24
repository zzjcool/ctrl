import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import type { BlockedRef, FocusItem, ResolvedRef, UpsertFocusInput } from "../../src/memory/focus.ts"
import { createScheduler, pickNext, schedulerBudgetState } from "../../src/server/scheduler.ts"
import type { SchedulerDeps } from "../../src/server/scheduler.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const SKIP_LINE = "scheduler skipped: turn or job running"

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

function idleLine(p: Probe): string | undefined {
  return p.logs.find((line) => line.startsWith("scheduler idle —"))
}

function skips(p: Probe): string[] {
  return p.logs.filter((line) => line === SKIP_LINE)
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

test("a held dispatcher says so, once every ten minutes", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "foc-held")
    const p = probe(db)
    const scheduler = createScheduler(p.deps, { debounceMs: 0, cooldownMs: 0 })
    try {
      p.clock.turn = true
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(p.starts, [])
      assert.deepEqual(skips(p), [SKIP_LINE], "the first skip must leave a trace")

      for (let i = 1; i <= 5; i += 1) {
        p.clock.now = NOW + i * MINUTE
        assert.equal(scheduler.tick(), false)
      }
      assert.deepEqual(skips(p), [SKIP_LINE], "five more skipped ticks must not repeat the line")

      p.clock.now = NOW + 10 * MINUTE
      assert.equal(scheduler.tick(), false)
      assert.deepEqual(skips(p), [SKIP_LINE, SKIP_LINE], "ten minutes is the throttle window")

      p.clock.turn = false
      p.clock.job = true
      p.clock.now = NOW + 20 * MINUTE
      assert.equal(scheduler.tick(), false)
      assert.equal(skips(p).length, 3, "a running job is the same reason")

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

test("a job whose process died stops blocking instead of pinning the item forever", () => {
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
      met: true,
      detail: "lost",
    })
    assert.deepEqual(resolveRef(source, { kind: "job", id: live }, NOW), {
      kind: "job",
      id: live,
      met: false,
      detail: "running",
    })
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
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
