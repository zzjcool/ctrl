import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { LOG_FILENAME, META_FILENAME } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  EXITED_WITHOUT_CODE_DETAIL,
  MAX_FOCUS_LIMIT,
  getFocus,
  listFocus,
  readJobRef,
  resolveBlocked,
  resolveRef,
  settleDeadDependencies,
  upsertFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import type { BlockedRef, FocusItem } from "../../src/memory/focus.ts"
import {
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDay,
} from "../../src/server/scheduler.ts"
import type { SchedulerDeps } from "../../src/server/scheduler.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = Date.parse("2026-11-23T10:30:00.000Z")
const DAY = schedulerDay(NOW)
const BUDGET = 10_000_000

const CLEAN = "20261123T101000Z-aaaaaa"
const FAILED = "20261123T101001Z-bbbbbb"
const NO_CODE = "20261123T101002Z-cccccc"
const LOST = "20261123T101003Z-dddddd"
const KILLED = "20261123T101004Z-eeeeee"
const ORPHANED = "20261123T101005Z-ffffff"
const RUNNING = "20261123T101006Z-111111"
const RECOVERED = "20261123T101007Z-777777"

interface Bench {
  dir: string
  db: DatabaseSync
  dispatches: string[]
  logs: string[]
  attempts: Map<string, number>
  live: Set<string>
  close(): void
}

function bench(): Bench {
  const dir = mkdtempSync(path.join(tmpdir(), "focus-job-dependency-"))
  return {
    dir,
    db: openMemoryDb(":memory:"),
    dispatches: [],
    logs: [],
    attempts: new Map<string, number>(),
    live: new Set<string>(),
    close() {
      this.db.close()
      rmTreeSync(dir)
    },
  }
}

function writeJobMeta(dir: string, id: string, meta: Record<string, unknown>): void {
  const jobs = path.join(dir, "jobs", id)
  mkdirSync(jobs, { recursive: true })
  writeFileSync(
    path.join(jobs, META_FILENAME),
    JSON.stringify({
      id,
      task: "dependency probe",
      cwd: dir,
      model: "fake-model",
      thinking: "off",
      startedAt: "2026-11-23T10:00:00.000Z",
      pid: process.pid,
      ...meta,
    }),
  )
}

function deadPid(): number {
  return 999_999_999
}

function writeJobLog(dir: string, id: string, text: string): void {
  mkdirSync(path.join(dir, "jobs", id), { recursive: true })
  writeFileSync(path.join(dir, "jobs", id, LOG_FILENAME), text)
}

function seedJobs(dir: string): void {
  writeJobMeta(dir, CLEAN, { exitedAt: "2026-11-23T10:20:00.000Z", code: 0 })
  writeJobMeta(dir, FAILED, { exitedAt: "2026-11-23T10:20:00.000Z", code: 7 })
  writeJobMeta(dir, NO_CODE, { exitedAt: "2026-11-23T10:20:00.000Z" })
  writeJobMeta(dir, LOST, { pid: deadPid() })
  writeJobMeta(dir, KILLED, { exitedAt: "2026-11-23T10:20:00.000Z", code: null, signal: "SIGTERM" })
  writeJobMeta(dir, ORPHANED, {
    exitedAt: "2026-11-23T10:20:00.000Z",
    code: null,
    signal: null,
    orphaned: true,
    orphanReason: "server restarted while the job was running",
  })
  writeJobMeta(dir, RUNNING, {})
  writeJobMeta(dir, RECOVERED, { exitedAt: "2026-11-23T10:20:00.000Z", code: null, signal: null, recovered: true })
}

function waitingOn(db: DatabaseSync, id: string, text: string, refs: BlockedRef[]): FocusItem {
  return upsertFocus(db, {
    id,
    text,
    state: "open",
    accept: "依赖的 job 干净退出",
    blockedBy: refs,
    now: new Date(NOW),
  })
}

function schedulerFor(h: Bench) {
  const source = { db: h.db, agentHome: h.dir }
  const deps: SchedulerDeps = {
    now: () => NOW,
    listFocus: () => listFocus(h.db, { limit: MAX_FOCUS_LIMIT }),
    resolveRef: (ref) => resolveRef(source, ref),
    budget: () => schedulerBudgetState(0, 0, BUDGET),
    dispatch: (focusId) => {
      h.dispatches.push(focusId)
      const jobId = `job-${h.dispatches.length}`
      h.live.add(jobId)
      return jobId
    },
    jobAlive: (jobId) => h.live.has(jobId),
    log: (line) => {
      h.logs.push(line)
    },
    readAttempts: (focusId, day) => h.attempts.get(schedulerAttemptKey(focusId, day)) ?? 0,
    writeAttempts: (focusId, day, n) => {
      h.attempts.set(schedulerAttemptKey(focusId, day), n)
    },
    markExhausted: () => undefined,
    slots: () => ({ running: 0, max: 3 }),
    readFailures: () => 0,
    writeFailures: () => undefined,
    settleDependencies: () => {
      settleDeadDependencies(source, new Date(NOW))
    },
  }
  return createScheduler(deps, {
    debounceMs: 0,
    cooldownMs: 0,
    maxAttemptsPerDay: 3,
    pumpBackoff: 2,
    tickMs: 0,
  })
}

function ticks(scheduler: ReturnType<typeof schedulerFor>, count: number): void {
  for (let index = 0; index < count; index += 1) scheduler.tick()
}

test("a clean job exit still unlocks the dependency and the worker gets it", () => {
  const h = bench()
  seedJobs(h.dir)
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-clean", "等 job 成功", [{ kind: "job", id: CLEAN }])
    const source = { db: h.db, agentHome: h.dir }
    assert.deepEqual(resolveRef(source, { kind: "job", id: CLEAN }), {
      kind: "job",
      id: CLEAN,
      met: true,
      detail: "exit=0",
    })

    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.dispatches, ["foc-clean"], "a clean exit keeps the item dispatchable")
    assert.equal((getFocus(h.db, "foc-clean") as FocusItem).state, "open", "nothing is parked over a clean exit")
    assert.equal((getFocus(h.db, "foc-clean") as FocusItem).blockedBy?.length, 1)
    assert.equal(h.attempts.get(schedulerAttemptKey("foc-clean", DAY)), 1)
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("a job that is still running keeps the dependency and nothing is dispatched", () => {
  const h = bench()
  seedJobs(h.dir)
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-running", "等 job 跑完", [{ kind: "job", id: RUNNING }])
    const source = { db: h.db, agentHome: h.dir }
    assert.deepEqual(resolveRef(source, { kind: "job", id: RUNNING }), {
      kind: "job",
      id: RUNNING,
      met: false,
      detail: "running",
    })

    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.dispatches, [], "a live dependency holds the item")
    const kept = getFocus(h.db, "foc-running") as FocusItem
    assert.equal(kept.state, "open")
    assert.deepEqual(kept.blockedBy, [{ kind: "job", id: RUNNING }])
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("a job that exited non zero is not a success: the dependent is parked, never redispatched", () => {
  const h = bench()
  seedJobs(h.dir)
  writeJobLog(h.dir, FAILED, "worker wrote a partial report before it died\n")
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-failed", "等 job 成功", [{ kind: "job", id: FAILED }])
    const source = { db: h.db, agentHome: h.dir }
    assert.deepEqual(resolveRef(source, { kind: "job", id: FAILED }), {
      kind: "job",
      id: FAILED,
      met: false,
      detail: "exit=7",
    })

    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.dispatches, [], "a failed dependency never unlocks the item")
    const parked = getFocus(h.db, "foc-failed") as FocusItem
    assert.equal(parked.state, "blocked", "the item is parked for a human instead of re-run")
    assert.equal(parked.blockedBy, undefined, "the dead reference is no longer something to wait for")
    assert.match(parked.why ?? "", /20261123T101001Z-bbbbbb/u, "the note names the job that failed")
    assert.match(parked.why ?? "", /exit=7/u, "the note keeps the exit code")
    assert.deepEqual(parked.evidence, [{ kind: "job", id: FAILED }], "the failed job stays as evidence")
    assert.equal(h.attempts.get(schedulerAttemptKey("foc-failed", DAY)), undefined, "no quota is burned")
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("a job that exited without a code but left its output counts as completed, so its dependent is not parked", () => {
  const h = bench()
  seedJobs(h.dir)
  writeJobLog(h.dir, RECOVERED, "审计跑完\n完整报告：五条损坏里零条成立\n")
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-recovered", "等 job 报告", [{ kind: "job", id: RECOVERED }])
    const source = { db: h.db, agentHome: h.dir }
    assert.deepEqual(readJobRef(h.dir, RECOVERED), {
      outcome: "succeeded",
      detail: EXITED_WITHOUT_CODE_DETAIL,
      code: null,
    })
    assert.deepEqual(resolveRef(source, { kind: "job", id: RECOVERED }), {
      kind: "job",
      id: RECOVERED,
      met: true,
      detail: EXITED_WITHOUT_CODE_DETAIL,
    })

    assert.equal(scheduler.tick(), true)
    assert.deepEqual(h.dispatches, ["foc-recovered"], "the completed dependency unlocks the item")
    const item = getFocus(h.db, "foc-recovered") as FocusItem
    assert.equal(item.state, "open", "a job without an exit code but with its report never parks the dependent")
    assert.equal(item.why, undefined, "no failure note is written for a completed job")
    assert.deepEqual(item.blockedBy, [{ kind: "job", id: RECOVERED }])
    assert.deepEqual(settleDeadDependencies(source, new Date(NOW)), [], "the sweep leaves it alone")
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("a job that exited without a code and left no output is still parked", () => {
  const h = bench()
  seedJobs(h.dir)
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-silent-recovered", "等 job 结算", [{ kind: "job", id: RECOVERED }])
    assert.deepEqual(readJobRef(h.dir, RECOVERED), { outcome: "failed", detail: "exit=?", code: null })

    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.dispatches, [], "no output means no proof the job did anything")
    const parked = getFocus(h.db, "foc-silent-recovered") as FocusItem
    assert.equal(parked.state, "blocked")
    assert.match(parked.why ?? "", /exit=\?/u)
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("an orphaned job that left its output is still never read as completed", () => {
  const h = bench()
  seedJobs(h.dir)
  writeJobLog(h.dir, ORPHANED, "重启前报告已经写完\n")
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-orphan-output", "等 job 报告", [{ kind: "job", id: ORPHANED }])
    assert.deepEqual(readJobRef(h.dir, ORPHANED), { outcome: "orphaned", detail: "orphaned", code: null })

    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.dispatches, [], "an interrupted worker never unlocks a dependent")
    const parked = getFocus(h.db, "foc-orphan-output") as FocusItem
    assert.equal(parked.state, "blocked", "the dependent is parked for a human, not re-run")
    assert.match(parked.why ?? "", new RegExp(ORPHANED, "u"))
    assert.match(parked.why ?? "", /orphaned/u)
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("an exited job with no code and no output, a lost job and a killed job are never read as success", () => {
  const h = bench()
  seedJobs(h.dir)
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-no-code", "等 job 结算", [{ kind: "job", id: NO_CODE }])
    waitingOn(h.db, "foc-lost", "等 job 回来", [{ kind: "job", id: LOST }])
    waitingOn(h.db, "foc-killed", "等 job 收尾（被杀）", [{ kind: "job", id: KILLED }])
    waitingOn(h.db, "foc-orphan", "等 job 收尾（孤儿）", [{ kind: "job", id: ORPHANED }])
    const source = { db: h.db, agentHome: h.dir }

    assert.deepEqual(readJobRef(h.dir, NO_CODE), { outcome: "failed", detail: "exit=?", code: null })
    assert.deepEqual(readJobRef(h.dir, LOST), { outcome: "lost", detail: "lost", code: null })
    assert.deepEqual(readJobRef(h.dir, KILLED), { outcome: "killed", detail: "signal=SIGTERM", code: null })
    assert.deepEqual(readJobRef(h.dir, ORPHANED), { outcome: "orphaned", detail: "orphaned", code: null })
    for (const id of [NO_CODE, LOST, KILLED, ORPHANED]) {
      assert.equal(resolveRef(source, { kind: "job", id }).met, false, `${id} must never count as met`)
    }

    assert.equal(scheduler.tick(), false)
    assert.deepEqual(h.dispatches, [], "none of the four outcomes unlocks an item")
    for (const focusId of ["foc-no-code", "foc-lost", "foc-killed", "foc-orphan"]) {
      const parked = getFocus(h.db, focusId) as FocusItem
      assert.equal(parked.state, "blocked", `${focusId} is parked instead of waiting on a dead job`)
      assert.equal(parked.blockedBy, undefined, `${focusId} keeps no dead reference`)
      assert.equal(parked.evidence?.length, 1, `${focusId} keeps the failed job as evidence`)
    }
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("a doing item belongs to the ticket reconciler, so the dead-dependency sweep leaves it alone", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    waitingOn(h.db, "foc-doing", "跑着", [{ kind: "job", id: FAILED }])
    upsertFocusStrict(h.db, { id: "foc-doing", state: "doing", evidence: [`job ${FAILED}`] }, undefined)
    const settled = settleDeadDependencies({ db: h.db, agentHome: h.dir }, new Date(NOW))
    assert.deepEqual(settled, [], "an item holding a dispatch ticket keeps its refs for the settle path")
    const item = getFocus(h.db, "foc-doing") as FocusItem
    assert.equal(item.state, "doing")
    assert.deepEqual(item.blockedBy, [{ kind: "job", id: FAILED }])
  } finally {
    h.close()
  }
})

test("a parked dependency is never picked up again, however many ticks run", () => {
  const h = bench()
  seedJobs(h.dir)
  const scheduler = schedulerFor(h)
  try {
    waitingOn(h.db, "foc-parked", "等 job 成功", [{ kind: "job", id: FAILED }])
    ticks(scheduler, 6)
    assert.deepEqual(h.dispatches, [], "six ticks never start a worker for a dead dependency")
    assert.equal(h.attempts.get(schedulerAttemptKey("foc-parked", DAY)), undefined, "not one attempt is spent")
    const parked = getFocus(h.db, "foc-parked") as FocusItem
    assert.equal(parked.state, "blocked")
    assert.equal(parked.blockedBy, undefined)
    const settled = settleDeadDependencies({ db: h.db, agentHome: h.dir }, new Date(NOW))
    assert.deepEqual(settled, [], "a second sweep is a no-op, so the note is never stacked twice")

    const dispatchability = scheduler.dispatchability().get("foc-parked")
    assert.equal(dispatchability?.whyNotDispatchable, "not-ready", "the scheduler says why it stays put")
    assert.equal(resolveBlocked({ db: h.db, agentHome: h.dir }, parked).ready, true, "nothing is left to wait for")
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("a parked item is still reachable: the agent can move it out of blocked", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    waitingOn(h.db, "foc-handover", "等 job 成功", [{ kind: "job", id: FAILED }])
    const settled = settleDeadDependencies({ db: h.db, agentHome: h.dir }, new Date(NOW))
    assert.deepEqual(settled.map((entry) => entry.id), ["foc-handover"])
    assert.deepEqual(settled[0]?.refs.map((ref) => [ref.kind, ref.met, ref.detail]), [["job", false, "exit=7"]])

    const revived = upsertFocusStrict(h.db, {
      id: "foc-handover",
      state: "doing",
      evidence: [{ kind: "job", id: FAILED }],
      now: new Date(NOW + 60_000),
    })
    assert.equal(revived.state, "doing")
    assert.equal(revived.blockedBy, undefined, "the parked item carries no stale reference")
  } finally {
    h.close()
  }
})

test("settling leaves a live dependency and a satisfied one exactly as they were", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    waitingOn(h.db, "foc-mixed", "等两个 job", [
      { kind: "job", id: RUNNING },
      { kind: "job", id: CLEAN },
    ])
    waitingOn(h.db, "foc-user", "等用户拍板", [{ kind: "user", note: "等接口联调" }])
    assert.deepEqual(settleDeadDependencies({ db: h.db, agentHome: h.dir }, new Date(NOW)), [])

    const mixed = getFocus(h.db, "foc-mixed") as FocusItem
    assert.equal(mixed.state, "open")
    assert.deepEqual(mixed.blockedBy, [
      { kind: "job", id: RUNNING },
      { kind: "job", id: CLEAN },
    ])
    assert.equal(mixed.why, undefined, "a clean exit never writes a failure note")
    const user = getFocus(h.db, "foc-user") as FocusItem
    assert.equal(user.state, "open")
    assert.deepEqual(user.blockedBy, [{ kind: "user", note: "等接口联调" }])
  } finally {
    h.close()
  }
})

test("a review item whose dependency died is parked by the sweep instead of waiting forever", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    upsertFocus(h.db, {
      id: "foc-review",
      text: "活干完了等复核",
      state: "review",
      blockedBy: [{ kind: "job", id: FAILED }],
      now: new Date(NOW),
    })
    const settled = settleDeadDependencies({ db: h.db, agentHome: h.dir }, new Date(NOW))
    assert.deepEqual(settled.map((entry) => entry.id), ["foc-review"])
    const review = getFocus(h.db, "foc-review") as FocusItem
    assert.equal(review.state, "blocked", "a review whose dependency died is parked, not left waiting")
    assert.match(review.why ?? "", new RegExp(FAILED, "u"))
  } finally {
    h.close()
  }
})
