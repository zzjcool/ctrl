import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { LOG_FILENAME, META_FILENAME, jobsDir } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { jobRecordFromView, syncJobRecord } from "../../src/jobs/records.ts"
import { FOCUS_WATCHDOG_COLUMNS, migrate, openMemoryDb } from "../../src/memory/db.ts"
import {
  appendFocusRevision,
  attachTicketJob,
  bumpTransientRetries,
  claimTicketForDispatch,
  clearTransientRetries,
  extendFocusHeartbeat,
  getFocus,
  listDueWatchdogFocus,
  listFocusRevisions,
  markFocusRevisionSteered,
  openDispatchTicket,
  readTransientRetries,
  reconcileTickets,
  resetFocusWatchdog,
  transitionFocus,
  upsertFocus,
} from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import {
  DEFAULT_FOCUS_WATCHDOG_MINUTES,
  DEFAULT_MAX_TRANSIENT_RETRIES,
  DEFAULT_MAX_WATCHDOG_RENEWALS,
  TRANSIENT_RETRY_BACKOFF_MS,
  TRANSIENT_RETRY_SIGNAL,
  canRenewWatchdog,
  classifyJobFailure,
  focusWatchdogDueAt,
  isFocusWatchdogDue,
  nextWatchdogAt,
  transientRetryDelayMs,
} from "../../src/kernel/focus/watchdog.ts"
import { jobNeedsNotice } from "../../src/server/focus-notice.ts"
import { leaseHolderStillProducing, renewActiveFocusLeases } from "../../src/server/focus-lease-renew.ts"
import { settleJobFocus, transientRetryWhy } from "../../src/server/focus-settle.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-12-12T10:00:00.000Z")

function item(overrides: Partial<FocusItem> = {}): FocusItem {
  return {
    id: "foc-watch",
    text: "盯住这次交付",
    state: "doing",
    updatedAt: NOW.toISOString(),
    ...overrides,
  }
}

function scratchHome(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-focus-watchdog-"))
}

function jobView(id: string, focusId: string, overrides: Partial<JobView> = {}): JobView {
  return {
    id,
    task: `真活 ${id}`,
    cwd: "/tmp",
    model: "fake-model",
    thinking: "high",
    pid: 1,
    startedAt: NOW.toISOString(),
    elapsedMs: 1_000,
    state: "failed",
    code: 1,
    focusId,
    ...overrides,
  }
}

function seedJob(home: string, id: string, focusId: string, log: string, startedAt: string = NOW.toISOString()): void {
  mkdirSync(path.join(jobsDir(home), id), { recursive: true })
  writeFileSync(path.join(jobsDir(home), id, LOG_FILENAME), log)
  writeFileSync(
    path.join(jobsDir(home), id, META_FILENAME),
    JSON.stringify({
      id,
      task: `真活 ${id}`,
      cwd: "/tmp",
      model: "fake-model",
      thinking: "high",
      pid: 1,
      focusId,
      startedAt,
    }),
  )
}

function columns(db: ReturnType<typeof openMemoryDb>, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) =>
    String(row.name ?? ""),
  )
}

test("classifyJobFailure calls rate limits, gateways, resets, locks and stalls transient", () => {
  const transient = [
    "HTTP 429 Too Many Requests",
    "rate limit reached, retry later",
    "server overloaded",
    "HTTP 500 internal server error",
    "bad gateway from the proxy",
    "503 service unavailable",
    "504 gateway timeout",
    "read ECONNRESET",
    "connect ETIMEDOUT 10.0.0.1:443",
    "getaddrinfo EAI_AGAIN api.example.dev",
    "getaddrinfo ENOTFOUND api.example.dev",
    "socket hang up",
    "fetch failed",
    "network error talking to the model",
    "error: Unable to create '/repo/.git/index.lock': File exists",
    "ctrl: no output for 8m — stopped",
    "ctrl: no worker output for 9m — stopped",
  ]
  for (const logTail of transient) {
    const reported = classifyJobFailure({ state: "failed", code: 1, logTail })
    assert.equal(reported.kind, "transient", `${logTail} must be retryable`)
    assert.ok(reported.reason.length > 0, "a transient verdict says why")
  }
})

test("classifyJobFailure leaves real failures deterministic", () => {
  const deterministic = [
    "npm test failed: 1 failing test",
    "src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'",
    "EACCES: permission denied, open '/etc/hosts'",
    "exit 1 plain business logic error",
    "AssertionError [ERR_ASSERTION]: 3 !== 4",
  ]
  for (const logTail of deterministic) {
    assert.equal(classifyJobFailure({ state: "failed", code: 1, logTail }).kind, "deterministic", logTail)
  }
  assert.equal(
    classifyJobFailure({ state: "killed", code: null, signal: "SIGTERM", logTail: "ctrl: stopped by user" }).kind,
    "deterministic",
    "a user stop without a stall note is not retried",
  )
  assert.equal(
    classifyJobFailure({ state: "failed", code: 1, logTail: "429 Too Many Requests", orphaned: true }).kind,
    "deterministic",
    "orphaned work belongs to the resume path",
  )
  assert.equal(classifyJobFailure({ state: "running", logTail: "429" }).kind, "deterministic")
})

test("the retry backoff walks the ladder and saturates at its tail", () => {
  assert.deepEqual([...TRANSIENT_RETRY_BACKOFF_MS], [30_000, 120_000])
  assert.equal(transientRetryDelayMs(0), 30_000)
  assert.equal(transientRetryDelayMs(1), 120_000)
  assert.equal(transientRetryDelayMs(2), 120_000)
  assert.equal(transientRetryDelayMs(9), 120_000)
  assert.equal(transientRetryDelayMs(-3), 30_000)
  assert.equal(transientRetryDelayMs(Number.NaN), 30_000)
})

test("nextWatchdogAt stamps the plain minute offset", () => {
  assert.equal(nextWatchdogAt(NOW, 30), "2026-12-12T10:30:00.000Z")
  assert.equal(nextWatchdogAt(NOW, 0), NOW.toISOString())
  assert.equal(nextWatchdogAt(NOW, -5), NOW.toISOString())
})

test("canRenewWatchdog counts renewals against the cap", () => {
  assert.equal(DEFAULT_MAX_WATCHDOG_RENEWALS, 3)
  assert.equal(DEFAULT_FOCUS_WATCHDOG_MINUTES, 30)
  assert.equal(DEFAULT_MAX_TRANSIENT_RETRIES, 2)
  assert.equal(canRenewWatchdog({}), true)
  assert.equal(canRenewWatchdog({ watchdogRenewals: 2 }), true)
  assert.equal(canRenewWatchdog({ watchdogRenewals: 3 }), false)
  assert.equal(canRenewWatchdog({ watchdogRenewals: 3 }, 4), true)
  assert.equal(canRenewWatchdog({ watchdogRenewals: 0 }, 0), false)
})

test("isFocusWatchdogDue fires only on a due, unsettled, unblocked item", () => {
  const nowMs = NOW.getTime()
  const minutes = 30
  const dueNow = new Date(nowMs - 60_000).toISOString()

  assert.equal(isFocusWatchdogDue(item(), { nowMs, watchdogMinutes: minutes }), false, "fresh work waits")
  assert.equal(
    isFocusWatchdogDue(item({ updatedAt: new Date(nowMs - 31 * 60_000).toISOString() }), {
      nowMs,
      watchdogMinutes: minutes,
    }),
    true,
    "an idle item is due",
  )
  assert.equal(
    isFocusWatchdogDue(item({ updatedAt: dueNow }), { nowMs, watchdogMinutes: 0 }),
    false,
    "0 turns the watchdog off",
  )
  assert.equal(isFocusWatchdogDue(item({ state: "done", updatedAt: dueNow }), { nowMs, watchdogMinutes: minutes }), false)
  assert.equal(
    isFocusWatchdogDue(item({ state: "dropped", updatedAt: dueNow }), { nowMs, watchdogMinutes: minutes }),
    false,
  )
  assert.equal(
    isFocusWatchdogDue(item({ updatedAt: dueNow, nextCheckAt: new Date(nowMs + 5 * 60_000).toISOString() }), {
      nowMs,
      watchdogMinutes: minutes,
    }),
    false,
    "a booked heartbeat wins over the idle stamp",
  )
  assert.equal(
    isFocusWatchdogDue(item({ nextCheckAt: dueNow }), { nowMs, watchdogMinutes: minutes }),
    true,
    "the booked heartbeat is due",
  )
  assert.equal(
    isFocusWatchdogDue(
      item({ updatedAt: dueNow, state: "blocked", blockedBy: [{ kind: "user", id: "q1", note: "等你回答" }] }),
      { nowMs, watchdogMinutes: minutes, hasOpenUserQuestion: true },
    ),
    false,
    "an open question is not a stall",
  )
  assert.equal(
    isFocusWatchdogDue(
      item({ updatedAt: dueNow, state: "blocked", blockedBy: [{ kind: "signal", name: "schedule", until: new Date(nowMs + 60_000).toISOString() }] }),
      { nowMs, watchdogMinutes: minutes },
    ),
    false,
    "a pending signal is not a stall",
  )
  assert.equal(
    isFocusWatchdogDue(
      item({
        updatedAt: new Date(nowMs - 31 * 60_000).toISOString(),
        state: "blocked",
        blockedBy: [{ kind: "signal", name: "schedule", until: dueNow }],
      }),
      { nowMs, watchdogMinutes: minutes },
    ),
    true,
    "a signal that already fired no longer holds the watchdog back",
  )
  assert.equal(
    focusWatchdogDueAt(item({ nextCheckAt: dueNow }), minutes),
    Date.parse(dueNow),
    "the due stamp is the booked heartbeat",
  )
})

test("the migration adds the three watchdog columns to focus and focus_archive, twice over", () => {
  const db = openMemoryDb(":memory:")
  try {
    const names = FOCUS_WATCHDOG_COLUMNS.map((column) => column.name)
    assert.deepEqual(names, ["next_check_at", "watchdog_renewals", "watchdog_note"])
    db.exec("CREATE TABLE focus_archive (archived_at TEXT NOT NULL)")
    migrate(db)
    migrate(db)
    for (const table of ["focus", "focus_archive"]) {
      const found = columns(db, table)
      for (const name of names) assert.ok(found.includes(name), `${table} keeps ${name}`)
    }
    const defaults = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
    const renewals = defaults.find((row) => String(row.name) === "watchdog_renewals")
    assert.equal(Number(renewals?.dflt_value), 0)
  } finally {
    db.close()
  }
})

test("extendFocusHeartbeat renews three times and then reports exhausted", () => {
  const db = openMemoryDb(":memory:")
  try {
    const focus = upsertFocus(db, { id: "foc-heart", text: "慢慢做", state: "doing", now: NOW })
    assert.equal(extendFocusHeartbeat(db, { id: "missing", extendMinutes: 30 }).ok, false)
    const first = extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 30, note: "还在写测试", now: NOW })
    assert.equal(first.ok, true)
    assert.equal(first.ok ? first.renewals : 0, 1)
    assert.equal(first.ok ? first.remaining : 0, 2)
    assert.equal(first.ok ? first.nextCheckAt : "", "2026-12-12T10:30:00.000Z")
    const second = extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 30, now: NOW })
    const third = extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 45, note: "还在写测试", now: NOW })
    assert.equal(second.ok ? second.renewals : 0, 2)
    assert.equal(third.ok ? third.renewals : 0, 3)
    assert.equal(third.ok ? third.nextCheckAt : "", "2026-12-12T10:45:00.000Z")
    const fourth = extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 30, now: NOW })
    assert.equal(fourth.ok, false)
    assert.equal(!fourth.ok ? fourth.reason : "", "exhausted")
    assert.equal(!fourth.ok && fourth.reason === "exhausted" ? fourth.renewals : 0, 3)
    assert.equal(!fourth.ok && fourth.reason === "exhausted" ? fourth.maxRenewals : 0, 3)
    const stored = getFocus(db, focus.id)
    assert.equal(stored?.watchdogRenewals, 3)
    assert.equal(stored?.nextCheckAt, "2026-12-12T10:45:00.000Z")
    assert.equal(stored?.watchdogNote, "还在写测试")
  } finally {
    db.close()
  }
})

test("extendFocusHeartbeat refuses a settled focus and truncates its note", () => {
  const db = openMemoryDb(":memory:")
  try {
    const done = upsertFocus(db, { id: "foc-done", text: "收工", state: "doing", now: NOW })
    transitionFocus(db, {
      id: done.id,
      state: "done",
      evidence: ["job 20261212T100000Z-aaa111"],
      system: true,
      systemKind: "worker-settle",
      systemReason: "test",
      now: NOW,
    })
    assert.deepEqual(extendFocusHeartbeat(db, { id: done.id, extendMinutes: 30 }), {
      ok: false,
      reason: "settled",
    })
    assert.deepEqual(extendFocusHeartbeat(db, { id: "nope", extendMinutes: 30 }), { ok: false, reason: "not-found" })

    const live = upsertFocus(db, { id: "foc-live", text: "继续", state: "doing", now: NOW })
    const extended = extendFocusHeartbeat(db, { id: live.id, extendMinutes: 30, note: "x".repeat(400), now: NOW })
    assert.equal(extended.ok, true)
    assert.equal(getFocus(db, live.id)?.watchdogNote?.length, 200)
  } finally {
    db.close()
  }
})

test("a real advance resets the watchdog, an unrelated write does not", () => {
  const db = openMemoryDb(":memory:")
  try {
    const focus = upsertFocus(db, {
      id: "foc-advance",
      text: "分三步",
      state: "doing",
      plan: [
        { id: "build", title: "Build" },
        { id: "test", title: "Test" },
      ],
      now: NOW,
    })
    extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 30, note: "第一步", now: NOW })
    transitionFocus(db, { id: focus.id, state: "doing", text: "分三步，补充一句", now: NOW })
    const kept = getFocus(db, focus.id)
    assert.equal(kept?.watchdogRenewals, 1, "a text-only write keeps the heartbeat")
    assert.equal(kept?.watchdogNote, "第一步")

    transitionFocus(db, { id: focus.id, stage: "test", now: NOW })
    const afterStage = getFocus(db, focus.id)
    assert.equal(afterStage?.watchdogRenewals ?? 0, 0, "a stage change restarts the clock")
    assert.equal(afterStage?.nextCheckAt, undefined)
    assert.equal(afterStage?.watchdogNote, undefined)

    extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 30, note: "第二步", now: NOW })
    transitionFocus(db, { id: focus.id, checkpoint: "写完了 parser", now: NOW })
    assert.equal(getFocus(db, focus.id)?.watchdogRenewals ?? 0, 0, "a checkpoint change restarts the clock")

    extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 30, note: "第三步", now: NOW })
    transitionFocus(db, {
      id: focus.id,
      state: "blocked",
      blockedBy: [{ kind: "user", id: "q1", note: "等你回答" }],
      now: NOW,
    })
    assert.equal(getFocus(db, focus.id)?.watchdogRenewals ?? 0, 0, "a state change restarts the clock")
  } finally {
    db.close()
  }
})

test("resetFocusWatchdog clears the whole ledger for one focus", () => {
  const db = openMemoryDb(":memory:")
  try {
    const focus = upsertFocus(db, { id: "foc-reset", text: "重置", state: "doing", now: NOW })
    extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 30, note: "记一笔", now: NOW })
    const reset = resetFocusWatchdog(db, focus.id)
    assert.equal(reset?.watchdogRenewals ?? 0, 0)
    assert.equal(reset?.nextCheckAt, undefined)
    assert.equal(reset?.watchdogNote, undefined)
    assert.equal(resetFocusWatchdog(db, "missing"), undefined)
  } finally {
    db.close()
  }
})

test("listDueWatchdogFocus lists the stalest first and skips parked signals", () => {
  const db = openMemoryDb(":memory:")
  try {
    upsertFocus(db, { id: "foc-old", text: "最久", state: "doing", now: NOW })
    upsertFocus(db, { id: "foc-new", text: "刚动过", state: "doing", now: NOW })
    transitionFocus(db, { id: "foc-new", text: "刚动过，补一条", now: NOW })
    db.prepare("UPDATE focus SET updated_at = ? WHERE id = ?").run("2026-12-12T09:00:00.000Z", "foc-old")
    db.prepare("UPDATE focus SET updated_at = ? WHERE id = ?").run("2026-12-12T09:50:00.000Z", "foc-new")
    const parked = upsertFocus(db, { id: "foc-parked", text: "等定时", state: "blocked", now: NOW })
    transitionFocus(db, {
      id: parked.id,
      blockedBy: [{ kind: "signal", name: "schedule", until: "2026-12-12T11:00:00.000Z" }],
      now: NOW,
    })
    db.prepare("UPDATE focus SET updated_at = ? WHERE id = ?").run("2026-12-12T08:00:00.000Z", parked.id)

    const due = listDueWatchdogFocus(db, { now: NOW, watchdogMinutes: 30 })
    assert.deepEqual(
      due.map((entry) => entry.id),
      ["foc-old"],
      "the parked signal and the fresh write are not stalls",
    )
    const loose = listDueWatchdogFocus(db, { now: NOW, watchdogMinutes: 5 })
    assert.deepEqual(
      loose.map((entry) => entry.id),
      ["foc-old", "foc-new"],
      "the stalest item comes first",
    )
    assert.deepEqual(listDueWatchdogFocus(db, { now: NOW, watchdogMinutes: 0 }), [], "0 turns the ledger off")
  } finally {
    db.close()
  }
})

test("the transient retry counter round-trips through the meta table", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(readTransientRetries(db, "foc-x"), 0)
    assert.equal(bumpTransientRetries(db, "foc-x"), 1)
    assert.equal(bumpTransientRetries(db, "foc-x"), 2)
    assert.equal(readTransientRetries(db, "foc-x"), 2)
    clearTransientRetries(db, "foc-x")
    assert.equal(readTransientRetries(db, "foc-x"), 0)
  } finally {
    db.close()
  }
})

test("a producing worker keeps its lease, so reconcile never reclaims it", () => {
  const home = scratchHome()
  const db = openMemoryDb(":memory:")
  try {
    const jobId = "20261212T100000Z-lease1"
    seedJob(home, jobId, "foc-lease", "still working\n")
    const log = path.join(jobsDir(home), jobId, LOG_FILENAME)
    utimesSync(log, new Date(NOW.getTime() - 60_000), new Date(NOW.getTime() - 60_000))
    const ticket = openDispatchTicket(db, { task: "长活", source: "chat", now: NOW })
    attachTicketJob(db, { focusId: ticket.id, jobId, now: NOW, leaseMs: 60_000 })
    const before = getFocus(db, ticket.id)?.leaseUntil

    const renewed = renewActiveFocusLeases({
      db,
      agentHome: home,
      stallMs: 8 * 60_000,
      jobTimeoutMs: 30 * 60_000,
      now: NOW,
      jobAlive: () => true,
    })
    assert.deepEqual(renewed, [ticket.id])
    const after = getFocus(db, ticket.id)?.leaseUntil ?? ""
    assert.ok(Date.parse(after) > Date.parse(before ?? ""), "the lease moved forward")

    const reconciled = reconcileTickets({
      db,
      agentHome: home,
      now: new Date(NOW.getTime() + 90_000),
      isJobAlive: () => true,
    })
    assert.deepEqual(reconciled.changed, [], "a renewed lease is not reclaimed")
    assert.equal(getFocus(db, ticket.id)?.state, "doing")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a quiet or capped worker gets no renewal, so the lease still expires", () => {
  const home = scratchHome()
  const db = openMemoryDb(":memory:")
  try {
    const jobId = "20261212T100000Z-lease2"
    seedJob(home, jobId, "foc-quiet", "old output\n")
    const quiet = path.join(jobsDir(home), jobId, LOG_FILENAME)
    utimesSync(quiet, new Date(NOW.getTime() - 60 * 60_000), new Date(NOW.getTime() - 60 * 60_000))
    const ticket = openDispatchTicket(db, { task: "安静了", source: "chat", now: NOW })
    attachTicketJob(db, { focusId: ticket.id, jobId, now: NOW, leaseMs: 60_000 })

    assert.deepEqual(
      renewActiveFocusLeases({ db, agentHome: home, stallMs: 8 * 60_000, jobTimeoutMs: 30 * 60_000, now: NOW }),
      [],
      "a silent worker is left to the stall sweep",
    )
    assert.equal(
      leaseHolderStillProducing(
        { db, agentHome: home, stallMs: 8 * 60_000, jobTimeoutMs: 30 * 60_000, now: NOW, jobAlive: () => true },
        jobId,
        NOW,
      ),
      false,
    )
    const reconciled = reconcileTickets({
      db,
      agentHome: home,
      now: new Date(NOW.getTime() + 120_000),
      isJobAlive: () => true,
    })
    assert.deepEqual(
      reconciled.changed.map((entry) => [entry.id, entry.rule, entry.to]),
      [[ticket.id, "lease-expired", "open"]],
    )
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a worker past the hard timeout never renews its lease", () => {
  const home = scratchHome()
  const db = openMemoryDb(":memory:")
  try {
    const jobId = "20261212T100000Z-lease3"
    seedJob(home, jobId, "foc-slow", "still typing\n", "2026-12-12T09:00:00.000Z")
    const ticket = openDispatchTicket(db, { task: "跑太久", source: "chat", now: NOW })
    attachTicketJob(db, { focusId: ticket.id, jobId, now: NOW, leaseMs: 60_000 })
    assert.deepEqual(
      renewActiveFocusLeases({ db, agentHome: home, stallMs: 8 * 60_000, jobTimeoutMs: 30 * 60_000, now: NOW }),
      [],
      "the hard timeout is the ceiling",
    )
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

interface FailureCase {
  home: string
  db: ReturnType<typeof openMemoryDb>
  focusId: string
  now: Date
}

function failedFocus(log: string, jobId: string): FailureCase {
  const home = scratchHome()
  const db = openMemoryDb(":memory:")
  seedJob(home, jobId, "foc-retry", log)
  const ticket = openDispatchTicket(db, { task: "会抖的任务", source: "chat", now: NOW })
  attachTicketJob(db, { focusId: ticket.id, jobId, now: NOW })
  return { home, db, focusId: ticket.id, now: NOW }
}

function closeCase(c: FailureCase): void {
  c.db.close()
  rmTreeSync(c.home)
}

function retryAgain(c: FailureCase, nextJobId: string, log: string): void {
  reconcileTickets({
    db: c.db,
    agentHome: c.home,
    now: new Date(c.now.getTime() + 10 * 60_000),
    isJobAlive: () => false,
  })
  assert.equal(getFocus(c.db, c.focusId)?.state, "open", "the fired signal unlocks the retry")
  claimTicketForDispatch(c.db, { focusId: c.focusId, now: c.now })
  seedJob(c.home, nextJobId, c.focusId, log)
  attachTicketJob(c.db, { focusId: c.focusId, jobId: nextJobId, now: c.now })
}

test("a 429 failure parks the focus on a quiet +30s retry and requeues the steered revisions", () => {
  const jobId = "20261212T100000Z-flaky1"
  const c = failedFocus("asking the model\nHTTP 429 Too Many Requests\n", jobId)
  try {
    const revision = appendFocusRevision(c.db, { focusId: c.focusId, kind: "append", text: "顺带把日志也改了", now: c.now })
    markFocusRevisionSteered(c.db, revision.id, jobId)
    const job = jobView(jobId, c.focusId)
    const settled = settleJobFocus({ db: c.db, agentHome: c.home, job, advance: { now: () => NOW } })
    assert.equal(settled?.state, "blocked")
    assert.deepEqual(settled?.blockedBy, [
      { kind: "signal", name: TRANSIENT_RETRY_SIGNAL, until: "2026-12-12T10:00:30.000Z" },
    ])
    assert.equal(settled?.leaseJobId, undefined, "the dead worker's lease is cleared")
    assert.equal(readTransientRetries(c.db, c.focusId), 1)
    assert.equal(
      settled?.why,
      transientRetryWhy(1, 2, 30_000, "日志出现瞬时故障特征 429"),
      "the why names the attempt, the delay and the signal",
    )
    assert.deepEqual(
      listFocusRevisions(c.db, c.focusId, { status: ["pending"] }).map((entry) => entry.id),
      [revision.id],
      "the steered revision goes back to pending for the retry",
    )
    assert.equal(jobNeedsNotice(job, settled), false, "an automatic retry must not wake a human")
    assert.equal(jobNeedsNotice(job, getFocus(c.db, c.focusId)), false)
  } finally {
    closeCase(c)
  }
})

test("the second transient failure waits +120s, and the third one escalates", () => {
  const first = "20261212T100000Z-flaky2"
  const c = failedFocus("asking the model\nread ECONNRESET\n", first)
  try {
    const job = jobView(first, c.focusId)
    assert.equal(settleJobFocus({ db: c.db, agentHome: c.home, job, advance: { now: () => NOW } })?.state, "blocked")
    assert.equal(readTransientRetries(c.db, c.focusId), 1)

    retryAgain(c, "20261212T100100Z-flaky3", "asking the model\nsocket hang up\n")
    const second = settleJobFocus({
      db: c.db,
      agentHome: c.home,
      job: jobView("20261212T100100Z-flaky3", c.focusId),
      advance: { now: () => NOW },
    })
    assert.equal(second?.state, "blocked")
    assert.deepEqual(second?.blockedBy, [
      { kind: "signal", name: TRANSIENT_RETRY_SIGNAL, until: "2026-12-12T10:02:00.000Z" },
    ])
    assert.equal(readTransientRetries(c.db, c.focusId), 2)
    assert.ok(second?.why?.includes("第 2/2 次"), "the second attempt is labelled")

    retryAgain(c, "20261212T100200Z-flaky4", "asking the model\nHTTP 502 Bad Gateway\n")
    const third = settleJobFocus({
      db: c.db,
      agentHome: c.home,
      job: jobView("20261212T100200Z-flaky4", c.focusId),
      advance: { now: () => NOW },
    })
    assert.equal(third?.state, "blocked")
    assert.ok(
      (third?.blockedBy ?? []).some((ref) => ref.kind === "job" && ref.id === "20261212T100200Z-flaky4"),
      "the cap is spent, so the normal failure settlement owns the row",
    )
    assert.ok(third?.why?.includes("失败"), "the escalation says the worker failed")
    assert.equal(readTransientRetries(c.db, c.focusId), 2, "the cap stops counting")
    assert.equal(jobNeedsNotice(jobView("20261212T100200Z-flaky4", c.focusId), third), true, "the cap is loud")
  } finally {
    closeCase(c)
  }
})

test("a deterministic failure is never retried", () => {
  const jobId = "20261212T100000Z-red1"
  const c = failedFocus("npm test failed: 1 failing test\n", jobId)
  try {
    const job = jobView(jobId, c.focusId)
    const settled = settleJobFocus({ db: c.db, agentHome: c.home, job, advance: { now: () => NOW } })
    assert.equal(settled?.state, "blocked")
    assert.equal(readTransientRetries(c.db, c.focusId), 0)
    assert.deepEqual(
      settled?.blockedBy,
      [{ kind: "job", id: jobId }],
      "a real failure goes straight to the failure settlement",
    )
    assert.equal(jobNeedsNotice(job, settled), true, "a real failure still wakes a human")
  } finally {
    closeCase(c)
  }
})

test("maxTransientRetries=0 turns automatic retries off", () => {
  const db0 = openMemoryDb(":memory:")
  try {
    setSettings(db0, { maxTransientRetries: 0 })
    const jobId = "20261212T100000Z-off1"
    const c = failedFocus("asking the model\nHTTP 429 Too Many Requests\n", jobId)
    try {
      const settled = settleJobFocus({
        db: c.db,
        agentHome: c.home,
        job: jobView(jobId, c.focusId),
        advance: { now: () => NOW },
      })
      assert.equal(settled?.state, "blocked")
      assert.equal(readTransientRetries(c.db, c.focusId), 0)
      assert.deepEqual(settled?.blockedBy, [{ kind: "job", id: jobId }])
    } finally {
      closeCase(c)
    }
  } finally {
    clearSettingsCache()
    db0.close()
  }
})

test("a successful run clears the retry ledger", () => {
  const db = openMemoryDb(":memory:")
  try {
    const focus = upsertFocus(db, { id: "foc-clear", text: "重试完", state: "doing", now: NOW })
    bumpTransientRetries(db, focus.id)
    assert.equal(readTransientRetries(db, focus.id), 1)
    transitionFocus(db, {
      id: focus.id,
      state: "done",
      evidence: ["job 20261212T100000Z-ok0001"],
      system: true,
      systemKind: "worker-settle",
      systemReason: "test",
      now: NOW,
    })
    assert.equal(readTransientRetries(db, focus.id), 0, "a done landing drops the counter")
  } finally {
    db.close()
  }
})

test("a green job settles its focus without touching the retry ledger", () => {
  const jobId = "20261212T100000Z-ok0002"
  const c = failedFocus("all good\n", jobId)
  try {
    syncJobRecord(c.db, jobRecordFromView(jobView(jobId, c.focusId, { state: "exited", code: 0 })))
    const job = jobView(jobId, c.focusId, { state: "exited", code: 0 })
    const settled = settleJobFocus({ db: c.db, agentHome: c.home, job })
    assert.equal(settled?.state, "review")
    assert.equal(readTransientRetries(c.db, c.focusId), 0)
  } finally {
    closeCase(c)
  }
})
