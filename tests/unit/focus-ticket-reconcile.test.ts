import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { LOG_FILENAME, writeJobMeta, writeJobOutcome } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  EXITED_WITHOUT_CODE_DETAIL,
  getFocus,
  transitionFocus,
  reconcileTickets,
  upsertFocus,
} from "../../src/memory/focus.ts"
import type { BlockedRef, FocusItem } from "../../src/memory/focus.ts"
import {
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
} from "../../src/server/scheduler.ts"
import type { SchedulerDeps } from "../../src/server/scheduler.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"
import { reconcileFocusTickets } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = Date.parse("2026-11-23T10:30:00.000Z")

const CLEAN = "20261123T101000Z-aaaaaa"
const FAILED = "20261123T101001Z-bbbbbb"
const RUNNING = "20261123T101006Z-111111"
const RECOVERED = "20261123T101007Z-777777"
const MISSING = "20261124T121212Z-zzz999"

const BUDGET = 10_000_000

interface Bench {
  dir: string
  db: DatabaseSync
  close(): void
}

function bench(): Bench {
  const dir = mkdtempSync(path.join(tmpdir(), "focus-reconcile-"))
  return {
    dir,
    db: openMemoryDb(":memory:"),
    close() {
      this.db.close()
      rmTreeSync(dir)
    },
  }
}

function seedJobs(dir: string): void {
  const base = { task: "job", cwd: dir, model: "fake-model", thinking: "off", startedAt: "2026-11-23T10:10:10.000Z" }
  writeJobMeta(dir, { ...base, id: CLEAN, pid: process.pid, exitedAt: "2026-11-23T10:20:00.000Z", code: 0 })
  writeJobMeta(dir, { ...base, id: FAILED, pid: process.pid, exitedAt: "2026-11-23T10:20:00.000Z", code: 143 })
  writeJobMeta(dir, { ...base, id: RUNNING, pid: process.pid })
  writeJobMeta(dir, {
    ...base,
    id: RECOVERED,
    pid: 0,
    exitedAt: "2026-11-23T10:20:00.000Z",
    code: null,
    signal: null,
    recovered: true,
  })
}

function blockedOn(db: DatabaseSync, id: string, why: string | undefined, refs: BlockedRef[]): void {
  const now = new Date(NOW)
  upsertFocus(db, {
    id,
    text: `等 ${id}`,
    state: "open",
    accept: "依赖落地",
    ...(why === undefined ? {} : { why }),
    blockedBy: refs,
    now,
  })
  db.prepare("UPDATE focus SET state = 'blocked', why = ? WHERE id = ?").run(why ?? null, id)
}

function snapshot(db: DatabaseSync): string {
  const rows = db.prepare("SELECT * FROM focus WHERE state IS NOT NULL").all() as unknown[]
  return JSON.stringify(
    rows.sort((a, b) => String((a as { id: string }).id).localeCompare(String((b as { id: string }).id))),
  )
}

function tableHash(db: DatabaseSync): string {
  return snapshot(db)
}

test("a stale blocked ticket whose dependency exited 0 converges to done and drops its park", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    blockedOn(h.db, "foc-stale", "等 job 跑完", [{ kind: "job", id: CLEAN }])
    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [
      { id: "foc-stale", rule: "dependencies-met", from: "blocked", to: "done" },
    ])
    assert.equal(result.whyFilled, 0)

    const after = getFocus(h.db, "foc-stale") as FocusItem
    assert.equal(after.state, "done")
    assert.equal(after.why, undefined, "the stale why is cleared once the dependency landed")
    assert.deepEqual(after.evidence, [{ kind: "job", id: CLEAN }, "exit=0"])
    assert.equal(after.updatedAt, new Date(NOW).toISOString())
    assert.equal(after.blockedBy, undefined, "a done row waits on nothing")
  } finally {
    h.close()
  }
})

test("a blocked row with no why gets one built from the dependency detail", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    blockedOn(h.db, "foc-why", undefined, [{ kind: "job", id: RUNNING }])
    assert.equal((getFocus(h.db, "foc-why") as FocusItem).why, undefined)

    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.equal(result.whyFilled, 1)
    assert.deepEqual(result.changed, [{ id: "foc-why", rule: "why-filled", from: "blocked", to: "blocked" }])
    const filled = (getFocus(h.db, "foc-why") as FocusItem).why ?? ""
    assert.ok(filled.trim().length > 0, "a blocked row never keeps an empty why")
    assert.match(filled, new RegExp(RUNNING, "u"), "the why names the dependency")
    assert.match(filled, /running/u, "the why carries the dependency detail")
    assert.equal((getFocus(h.db, "foc-why") as FocusItem).state, "blocked")
  } finally {
    h.close()
  }
})

test("the write layer fills a missing why when the row lands blocked", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    const fresh = upsertFocus(h.db, {
      id: "foc-write",
      text: "写库就没有 why",
      state: "blocked",
      blockedBy: [{ kind: "job", id: CLEAN }],
      agentHome: h.dir,
      now: new Date(NOW),
    })
    assert.ok((fresh.why ?? "").trim().length > 0, "upsertFocus never stores blocked without a why")
    assert.match(fresh.why ?? "", new RegExp(CLEAN, "u"))
    assert.match(fresh.why ?? "", /exit=0/u)

    const lost = upsertFocus(h.db, {
      id: "foc-write-lost",
      text: "依赖丢了",
      state: "blocked",
      blockedBy: [{ kind: "job", id: MISSING }],
      agentHome: h.dir,
      now: new Date(NOW),
    })
    assert.match(lost.why ?? "", /丢失/u, "a missing dependency says so instead of leaving the why blank")

    const kept = upsertFocus(h.db, {
      id: "foc-write-kept",
      text: "已经有 why",
      state: "blocked",
      why: "等用户拍板",
      blockedBy: [{ kind: "job", id: CLEAN }],
      agentHome: h.dir,
      now: new Date(NOW),
    })
    assert.equal(kept.why, "等用户拍板", "a real why is never overwritten by the fallback")
  } finally {
    h.close()
  }
})

test("reconciling twice leaves the focus table untouched the second time", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    blockedOn(h.db, "foc-stale", "等 job 跑完", [{ kind: "job", id: CLEAN }])
    blockedOn(h.db, "foc-why", undefined, [{ kind: "job", id: RUNNING }])
    blockedOn(h.db, "foc-fail", "没成功，等你确认", [{ kind: "job", id: FAILED }])

    const first = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.equal(first.changed.length, 2)
    const afterFirst = tableHash(h.db)

    const second = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW + 3_600_000) })
    assert.deepEqual(second.changed, [], "the second pass writes nothing")
    assert.equal(second.whyFilled, 0)
    assert.equal(tableHash(h.db), afterFirst, "no updated_at churn when nothing changed")
  } finally {
    h.close()
  }
})

test("a real failure keeps its blocked state and its own why", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    blockedOn(h.db, "foc-fail", "没成功，等你确认", [{ kind: "job", id: FAILED }])
    const before = getFocus(h.db, "foc-fail") as FocusItem
    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [])
    assert.equal(result.whyFilled, 0)
    const after = getFocus(h.db, "foc-fail") as FocusItem
    assert.equal(after.state, "blocked")
    assert.equal(after.why, "没成功，等你确认", "the human note survives the sweep")
    assert.equal(after.updatedAt, before.updatedAt)
  } finally {
    h.close()
  }
})

test("a running dependency leaves the blocked ticket exactly as it was", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    blockedOn(h.db, "foc-live", "等 job 跑完", [{ kind: "job", id: RUNNING }])
    const before = tableHash(h.db)
    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [])
    assert.equal(tableHash(h.db), before)
  } finally {
    h.close()
  }
})

test("a missing dependency stays blocked and its why says the job is gone", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    blockedOn(h.db, "foc-gone", undefined, [{ kind: "job", id: MISSING }])
    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.equal(result.whyFilled, 1)
    const after = getFocus(h.db, "foc-gone") as FocusItem
    assert.equal(after.state, "blocked")
    assert.match(after.why ?? "", new RegExp(MISSING, "u"))
    assert.match(after.why ?? "", /丢失/u)
    assert.deepEqual(after.blockedBy, [{ kind: "job", id: MISSING }], "a lost reference is not silently dropped")
  } finally {
    h.close()
  }
})

test("a doing ticket whose job exited without a closing declaration lands review in the sweep", () => {
  const h = bench()
  seedJobs(h.dir)
  try {
    upsertFocus(h.db, {
      id: "foc-doing",
      text: "派单票",
      state: "open",
      accept: "worker 干净退出",
      blockedBy: [{ kind: "job", id: CLEAN }],
      now: new Date(NOW),
    })
    h.db.prepare("UPDATE focus SET state = 'doing' WHERE id = ?").run("foc-doing")
    assert.equal((getFocus(h.db, "foc-doing") as FocusItem).state, "doing", "nothing settles it on its own")

    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [{ id: "foc-doing", rule: "exited", from: "doing", to: "review" }])
    const after = getFocus(h.db, "foc-doing") as FocusItem
    assert.equal(after.state, "review", "an undeclared exit is not a delivery")
    assert.match(after.why ?? "", /未给出 FOCUS_OUTCOME 结案声明/u)
    assert.ok((after.evidence ?? []).some((entry) => typeof entry !== "string" && entry.id === CLEAN))
    assert.ok(
      (after.blockedBy ?? []).some((ref) => ref.kind === "user"),
      "the review waits on a human, so the next sweep cannot promote it on its own",
    )
    assert.deepEqual(reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) }).changed, [], "the review stays put")
  } finally {
    h.close()
  }
})

test("a doing ticket whose job left output but no exit code lands review without a declaration", () => {
  const h = bench()
  seedJobs(h.dir)
  mkdirSync(path.join(h.dir, "jobs", RECOVERED), { recursive: true })
  writeFileSync(path.join(h.dir, "jobs", RECOVERED, LOG_FILENAME), "四条改动都通过\n")
  try {
    upsertFocus(h.db, {
      id: "foc-recovered",
      text: "派单票",
      state: "open",
      accept: "worker 报出结论",
      blockedBy: [{ kind: "job", id: RECOVERED }],
      now: new Date(NOW),
    })
    h.db.prepare("UPDATE focus SET state = 'doing' WHERE id = ?").run("foc-recovered")

    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [{ id: "foc-recovered", rule: "exited", from: "doing", to: "review" }])
    const after = getFocus(h.db, "foc-recovered") as FocusItem
    assert.equal(after.state, "review", "output alone is not a closing declaration")
    assert.match(after.why ?? "", /未给出 FOCUS_OUTCOME 结案声明/u)
    assert.ok((after.evidence ?? []).some((entry) => entry === EXITED_WITHOUT_CODE_DETAIL))
    assert.ok(
      (after.evidence ?? []).some((entry) => typeof entry !== "string" && entry.id === RECOVERED),
      JSON.stringify(after.evidence),
    )
  } finally {
    h.close()
  }
})

test("a doing ticket whose job did declare its outcome lands review in the sweep", () => {
  const h = bench()
  seedJobs(h.dir)
  writeJobOutcome(h.dir, CLEAN, { state: "done", detail: "四条改动都通过" })
  try {
    upsertFocus(h.db, {
      id: "foc-declared",
      text: "派单票",
      state: "open",
      accept: "worker 报出结论",
      blockedBy: [{ kind: "job", id: CLEAN }],
      now: new Date(NOW),
    })
    h.db.prepare("UPDATE focus SET state = 'doing' WHERE id = ?").run("foc-declared")

    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [{ id: "foc-declared", rule: "exited", from: "doing", to: "review" }])
    const after = getFocus(h.db, "foc-declared") as FocusItem
    assert.equal(after.state, "review")
    assert.match(String(after.why), /没有可机器执行的检查/u, "the sweep names the missing checks")
  } finally {
    h.close()
  }
})

test("a doing ticket whose job declared its outcome only in the log lands review too", () => {
  const h = bench()
  seedJobs(h.dir)
  mkdirSync(path.join(h.dir, "jobs", CLEAN), { recursive: true })
  writeFileSync(path.join(h.dir, "jobs", CLEAN, LOG_FILENAME), "四条改动都通过\nFOCUS_OUTCOME: done — 四条改动都通过\n")
  try {
    upsertFocus(h.db, {
      id: "foc-log-declared",
      text: "派单票",
      state: "open",
      accept: "worker 报出结论",
      blockedBy: [{ kind: "job", id: CLEAN }],
      now: new Date(NOW),
    })
    h.db.prepare("UPDATE focus SET state = 'doing' WHERE id = ?").run("foc-log-declared")

    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [{ id: "foc-log-declared", rule: "exited", from: "doing", to: "review" }])
    assert.equal((getFocus(h.db, "foc-log-declared") as FocusItem).state, "review")
  } finally {
    h.close()
  }
})

test("the scheduler tick reconciles the tickets on every pump", () => {
  const h = bench()
  seedJobs(h.dir)
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const source = { db: h.db, agentHome: h.dir }
  const deps: SchedulerDeps = {
    now: () => NOW,
    listFocus: () => [],
    resolveRef: (ref) => ({
      kind: ref.kind,
      id: ref.kind === "user" ? ref.note : ref.kind === "signal" ? ref.name : ref.id,
      met: true,
      detail: "met",
    }),
    budget: () => schedulerBudgetState(0, 0, BUDGET),
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (focusId, day) => attempts.get(schedulerAttemptKey(focusId, day)) ?? 0,
    writeAttempts: (focusId, day, n) => {
      attempts.set(schedulerAttemptKey(focusId, day), n)
    },
    markExhausted: () => undefined,
    slots: () => ({ running: 0, max: 1 }),
    readFailures: () => 0,
    writeFailures: () => undefined,
    settleDependencies: () => {
      reconcileFocusTickets({
        db: h.db,
        agentHome: h.dir,
        warn: (line) => logs.push(line),
      })
    },
  }
  const scheduler = createScheduler(deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 3, tickMs: 0 })
  try {
    blockedOn(h.db, "foc-tick", "等 job 跑完", [{ kind: "job", id: CLEAN }])
    scheduler.tick()
    assert.equal((getFocus(h.db, "foc-tick") as FocusItem).state, "done")
    assert.ok(
      logs.some((line) => /foc-tick reconciled blocked -> done/u.test(line)),
      `the sweep leaves a trace: ${logs.join(" | ")}`,
    )

    scheduler.tick()
    assert.equal(
      logs.filter((line) => /foc-tick reconciled/u.test(line)).length,
      1,
      "a second pump does not reconcile it again",
    )
  } finally {
    scheduler.stop()
    h.close()
  }
})

test("focus_set never stores a blocked ticket without a why", async () => {
  const h = bench()
  seedJobs(h.dir)
  const tool = createFocusSetTool({ db: h.db, agentHome: h.dir })
  try {
    const result = await tool.execute(
      { text: "工具写进来的票", title: "工具写的票", state: "blocked", blocked_by: [{ kind: "job", id: CLEAN }] },
      { cwd: h.dir, allowBash: false, timeoutMs: 5_000, maxOutputChars: 4_000 },
    )
    assert.equal(result.ok, true)
    const rows = h.db.prepare("SELECT id, why FROM focus").all() as { id: string; why: string | null }[]
    assert.equal(rows.length, 1)
    const why = rows[0]?.why ?? ""
    assert.ok(why.trim().length > 0, "focus_set never leaves a blocked row without a why")
    assert.match(why, new RegExp(CLEAN, "u"))
    assert.match(why, /exit=0/u)
  } finally {
    h.close()
  }
})

test("a row that re-arms gives up a key another live row already took", () => {
  const h = bench()
  const now = new Date(NOW)
  try {
    const first = upsertFocus(h.db, {
      text: "站会",
      key: "standup",
      schedule: "every 30m",
      state: "open",
      accept: "开完",
      now,
    })
    transitionFocus(h.db, { id: first.id, state: "done", evidence: ["开完了"], system: true, systemKind: "internal-migration", systemReason: "test", now })
    const second = upsertFocus(h.db, { text: "再开一次", key: "standup", accept: "开完", now })
    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW + 60_000) })
    assert.deepEqual(
      result.changed.map((entry) => [entry.id, entry.rule]),
      [[first.id, "schedule-rearm"]],
      "the sweep re-arms instead of throwing a duplicate key out",
    )
    const rearmed = getFocus(h.db, first.id)
    assert.equal(rearmed?.state, "blocked", "the row repeats as blocked, waiting on its signal")
    assert.equal(rearmed?.key, undefined, "the previous round releases the key: the live row is the key now")
    assert.equal(rearmed?.schedule, "every 30m", "the schedule stays on the row that repeats")
    assert.equal(getFocus(h.db, second.id)?.key, "standup", "the live row keeps its key")
    assert.equal(getFocus(h.db, second.id)?.state, "open", "the live row is otherwise untouched")
    assert.equal(
      (h.db.prepare("SELECT count(*) AS n FROM focus WHERE key = 'standup' AND state <> 'done'").get() as { n: number }).n,
      1,
      "one live row per key survives the re-arm",
    )
  } finally {
    h.close()
  }
})

test("a row the sweep cannot write is reported and never stops the rest of the pass", () => {
  const h = bench()
  const now = new Date(NOW)
  const written: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  try {
    const poison = upsertFocus(h.db, {
      text: "有毒的定时项",
      key: "poison",
      schedule: "every 30m",
      state: "open",
      accept: "跑一次",
      now,
    })
    transitionFocus(h.db, { id: poison.id, state: "done", evidence: ["跑过"], system: true, systemKind: "internal-migration", systemReason: "test", now })
    h.db.exec(
      `CREATE TRIGGER poison_focus BEFORE UPDATE ON focus WHEN OLD.id = '${poison.id}' ` +
        "BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: focus.key'); END",
    )
    const sibling = upsertFocus(h.db, {
      text: "正常的定时项",
      key: "fine",
      schedule: "every 30m",
      state: "open",
      accept: "跑一次",
      now,
    })
    transitionFocus(h.db, { id: sibling.id, state: "done", evidence: ["跑过"], system: true, systemKind: "internal-migration", systemReason: "test", now })
    const goal = upsertFocus(h.db, { text: "收尾的目标", kind: "goal", now })
    upsertFocus(h.db, { text: "做完了的子任务", parent: goal.id, state: "done", evidence: ["done"], now })
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    const result = reconcileTickets({ db: h.db, agentHome: h.dir, now: new Date(NOW + 60_000) })
    assert.deepEqual(
      result.changed.map((entry) => [entry.id, entry.rule]),
      [
        [sibling.id, "schedule-rearm"],
        [goal.id, "goal-settled"],
      ],
      "the sibling behind the poisoned row still re-arms and the goal behind the re-arm still settles",
    )
    assert.equal(getFocus(h.db, poison.id)?.state, "done", "the row that could not be written keeps its state")
    const said = written.join("")
    assert.ok(said.includes(poison.id), `the report names the ticket: ${said}`)
    assert.ok(said.includes("key=poison"), `the report names the key: ${said}`)
    assert.match(said, /could not reconcile/u)
  } finally {
    process.stderr.write = original
    h.close()
  }
})
