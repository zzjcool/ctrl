import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { orderFocusForDisplay } from "../../src/kernel/focus/state.ts"
import { compareReadyFocus, readyQueue } from "../../src/kernel/schedule/readiness.ts"
import type { BlockedRef, FocusItem, ResolvedRef } from "../../src/kernel/focus/types.ts"
import { migrate, openMemoryDb } from "../../src/memory/db.ts"
import {
  DEFAULT_FOCUS_LEASE_MS,
  appendFocusRevision,
  attachTicketJob,
  claimTicketForDispatch,
  clearFocusLease,
  getFocus,
  incrementFocusRelayCount,
  leaseExhaustedWhy,
  listFocusIdsByOriginSeq,
  listFocusOrigins,
  listFocusRevisions,
  listPendingFocusRevisions,
  markFocusRevisionsConsumed,
  markFocusRevisionSteered,
  reconcileTickets,
  recordFocusOrigins,
  renewFocusLease,
  requeueSteeredRevisionsForJob,
  settleDispatchTicket,
  transitionFocus,
  upsertFocus,
  writeFocus,
} from "../../src/memory/focus.ts"
import { archiveSettledFocus, listArchivedFocus } from "../../src/memory/focus-archive.ts"
import { rmTreeSync } from "../support/scratch.ts"

const T0 = new Date("2026-11-23T10:00:00.000Z")

function bench(): ReturnType<typeof openMemoryDb> {
  return openMemoryDb(":memory:")
}

function met(ref: BlockedRef): ResolvedRef {
  const named = ("id" in ref ? ref.id : undefined) ?? ("name" in ref ? ref.name : undefined) ?? "ref"
  return { kind: ref.kind, id: named, met: true, detail: "met" }
}

function focus(id: string, extra: Partial<FocusItem> = {}): FocusItem {
  return { id, text: id, state: "open", updatedAt: "2026-01-01T00:00:00.000Z", ...extra }
}

test("an origin seq names every focus a single message was split into", () => {
  const db = bench()
  try {
    const first = upsertFocus(db, { text: "一条消息拆两件事", seq: 7 })
    assert.deepEqual(listFocusOrigins(db, first.id), [7], "the legacy seq lands in the origin ledger")
    assert.deepEqual(getFocus(db, first.id)?.originSeqs, [7])

    assert.deepEqual(recordFocusOrigins(db, first.id, [9, 9, 7]), [9], "a repeat is ignored, a new seq is not")
    assert.deepEqual(listFocusOrigins(db, first.id), [7, 9], "origins read back ascending")

    const second = writeFocus(db, {
      text: "同一条消息的第二件事",
      title: "第二件事",
      accept: "第二件事做完",
      originSeqs: [7],
    })
    assert.equal(second.outcome, "created")
    assert.deepEqual(listFocusIdsByOriginSeq(db, 7), [first.id, second.item.id].sort())
    assert.deepEqual(listFocusIdsByOriginSeq(db, 999), [])
    assert.deepEqual(getFocus(db, second.item.id)?.originSeqs, [7], "the item carries its origins")
    assert.deepEqual(recordFocusOrigins(db, first.id, [-1, 1.4]), [], "a seq is a whole number")
  } finally {
    db.close()
  }
})

test("a revision appends words without rewriting the original ask", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "原始需求", seq: 3 })
    const first = appendFocusRevision(db, {
      focusId: item.id,
      kind: "append",
      text: "  补充：先跑类型检查  ",
      now: T0,
    })
    assert.equal(first.status, "pending")
    assert.equal(first.text, "补充：先跑类型检查")
    assert.equal(first.createdAt, T0.toISOString())
    assert.equal(getFocus(db, item.id)?.text, "原始需求", "the row keeps the words it was opened with")
    assert.deepEqual(listPendingFocusRevisions(db, item.id).map((entry) => entry.id), [first.id])

    const later = new Date(T0.getTime() + 1000)
    const second = appendFocusRevision(db, {
      focusId: item.id,
      kind: "redirect",
      text: "改成先跑单元测试",
      seq: 11,
      now: later,
    })
    assert.equal(second.kind, "redirect")
    assert.deepEqual(
      listFocusRevisions(db, item.id).map((entry) => entry.id),
      [first.id, second.id],
      "the log keeps both, in write order",
    )
    assert.deepEqual(listFocusRevisions(db, item.id, { status: ["superseded"] }).map((entry) => entry.id), [first.id])
    assert.deepEqual(listFocusOrigins(db, item.id), [3, 11], "a revision seq is an origin too")
    assert.equal(listFocusRevisions(db, item.id, { status: ["pending"] }).length, 1)
    assert.throws(() => appendFocusRevision(db, { focusId: item.id, kind: "append", text: "   " }), /needs text/u)
    assert.throws(
      () => appendFocusRevision(db, { focusId: "foc-missing", kind: "append", text: "x" }),
      /does not exist/u,
    )
  } finally {
    db.close()
  }
})

test("a steered revision is consumed by its worker and requeued when that worker dies", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "巡检" })
    const revision = appendFocusRevision(db, { focusId: item.id, kind: "append", text: "顺手看一眼缓存" })
    const steered = markFocusRevisionSteered(db, revision.id, "job-1")
    assert.equal(steered?.status, "steered")
    assert.equal(steered?.deliveredJobId, "job-1")
    assert.equal(markFocusRevisionSteered(db, revision.id, "job-2"), undefined, "only a pending revision is steered")
    assert.equal(requeueSteeredRevisionsForJob(db, item.id, "job-2"), 0, "another job's revision is left alone")
    assert.equal(requeueSteeredRevisionsForJob(db, item.id, "job-1"), 1)
    assert.deepEqual(listPendingFocusRevisions(db, item.id).map((entry) => entry.id), [revision.id])

    markFocusRevisionSteered(db, revision.id, "job-3")
    assert.equal(markFocusRevisionsConsumed(db, item.id, [revision.id], "job-2", T0), 0, "only its own worker consumes it")
    assert.equal(markFocusRevisionsConsumed(db, item.id, [revision.id], "job-3", T0), 1)
    assert.equal(listFocusRevisions(db, item.id, { status: ["consumed"] })[0]?.id, revision.id)
    assert.equal(requeueSteeredRevisionsForJob(db, item.id, "job-3"), 0, "a consumed revision never comes back")
  } finally {
    db.close()
  }
})


test("a failed worker hands its steered revision back instead of consuming it", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "跑一张会失败的单", accept: "跑完", now: T0 })
    claimTicketForDispatch(db, { focusId: item.id, now: T0 })
    attachTicketJob(db, { focusId: item.id, jobId: "job-fail", now: T0 })
    const revision = appendFocusRevision(db, { focusId: item.id, kind: "append", text: "失败也别丢" })
    markFocusRevisionSteered(db, revision.id, "job-fail")

    const settled = settleDispatchTicket(db, {
      focusId: item.id,
      jobId: "job-fail",
      state: "exited",
      code: 1,
      now: T0,
    })
    assert.equal(settled?.state, "blocked")
    assert.deepEqual(listPendingFocusRevisions(db, item.id).map((entry) => entry.id), [revision.id])
    assert.equal(listFocusRevisions(db, item.id, { status: ["consumed"] }).length, 0, "a failure consumes nothing")
    assert.equal(getFocus(db, item.id)?.leaseJobId, undefined, "the lease is cleared after the revision is safe")
  } finally {
    db.close()
  }
})

test("a killed worker also requeues the revision it had been given", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "跑一张会被杀的单", accept: "跑完", now: T0 })
    claimTicketForDispatch(db, { focusId: item.id, now: T0 })
    attachTicketJob(db, { focusId: item.id, jobId: "job-killed", now: T0 })
    const revision = appendFocusRevision(db, { focusId: item.id, kind: "append", text: "被杀也别丢" })
    markFocusRevisionSteered(db, revision.id, "job-killed")

    const settled = settleDispatchTicket(db, {
      focusId: item.id,
      jobId: "job-killed",
      state: "killed",
      signal: "SIGKILL",
      now: T0,
    })
    assert.equal(settled?.state, "blocked")
    assert.deepEqual(listPendingFocusRevisions(db, item.id).map((entry) => entry.id), [revision.id])
  } finally {
    db.close()
  }
})

test("a worker that finishes consumes the revision it was given", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "跑一张会成功的单", accept: "跑完", now: T0 })
    claimTicketForDispatch(db, { focusId: item.id, now: T0 })
    attachTicketJob(db, { focusId: item.id, jobId: "job-ok", now: T0 })
    const revision = appendFocusRevision(db, { focusId: item.id, kind: "append", text: "做完就消费" })
    markFocusRevisionSteered(db, revision.id, "job-ok")

    const settled = settleDispatchTicket(db, {
      focusId: item.id,
      jobId: "job-ok",
      state: "exited",
      code: 0,
      declaredOutcome: true,
      now: T0,
    })
    assert.equal(settled?.state, "done")
    assert.deepEqual(listPendingFocusRevisions(db, item.id), [])
    const consumed = listFocusRevisions(db, item.id, { status: ["consumed"] })
    assert.deepEqual(consumed.map((entry) => entry.id), [revision.id])
    assert.equal(consumed[0]?.deliveredJobId, "job-ok")
    assert.equal(consumed[0]?.consumedAt, T0.toISOString())
    assert.equal(getFocus(db, item.id)?.leaseJobId, undefined)
  } finally {
    db.close()
  }
})

test("a pending revision the scheduler used can be consumed without being steered first", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "调度器直接拼进 prompt", accept: "跑完", now: T0 })
    const revision = appendFocusRevision(db, { focusId: item.id, kind: "append", text: "直接消费" })
    assert.equal(markFocusRevisionsConsumed(db, item.id, [revision.id], "job-new", T0), 1)
    const consumed = listFocusRevisions(db, item.id, { status: ["consumed"] })
    assert.deepEqual(consumed.map((entry) => entry.id), [revision.id])
    assert.equal(consumed[0]?.deliveredJobId, "job-new", "consuming a pending revision records its job")
    assert.equal(consumed[0]?.consumedAt, T0.toISOString())
    assert.equal(requeueSteeredRevisionsForJob(db, item.id, "job-new"), 0, "a consumed revision never requeues")
  } finally {
    db.close()
  }
})

test("a later write under a live key is kept as a revision instead of overwriting the ask", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "文档收口", key: "docs", seq: 5 })
    const again = writeFocus(db, { text: "文档收口：补上变更日志", key: "docs" })
    assert.equal(again.outcome, "reused-key")
    assert.equal(again.item.text, "文档收口", "the original ask is not clobbered")
    assert.deepEqual(again.changed, [])
    assert.deepEqual(listPendingFocusRevisions(db, item.id).map((entry) => entry.text), ["文档收口：补上变更日志"])
    assert.deepEqual(listFocusOrigins(db, item.id), [5], "the reused key keeps its origin")
    const same = writeFocus(db, { text: "文档收口", key: "docs" })
    assert.equal(same.item.id, item.id)
    assert.equal(listFocusRevisions(db, item.id).length, 1, "the same words write no revision")
    const overwritten = writeFocus(db, { text: "文档收口：全量重写", key: "docs", overwriteText: true })
    assert.equal(overwritten.item.text, "文档收口：全量重写")
    assert.equal(listFocusRevisions(db, item.id).length, 1, "an explicit overwrite is not a revision")
  } finally {
    db.close()
  }
})

test("claiming a ticket issues a lease, binding a job keeps the one attempt", () => {
  const db = bench()
  try {
    const item = upsertFocus(db, { text: "派一张单", accept: "跑完", now: T0 })
    const claimed = claimTicketForDispatch(db, { focusId: item.id, now: T0 })
    assert.equal(claimed?.state, "doing")
    assert.equal(claimed?.leaseAttempt, 1)
    assert.equal(claimed?.leaseJobId, undefined, "a claim has a lease before it has a worker")
    assert.equal(claimed?.leaseUntil, new Date(T0.getTime() + DEFAULT_FOCUS_LEASE_MS).toISOString())

    const attached = attachTicketJob(db, { focusId: item.id, jobId: "job-1", now: T0 })
    assert.equal(attached?.leaseJobId, "job-1")
    assert.equal(attached?.leaseAttempt, 1, "binding the worker does not spend a second attempt")

    const renewed = renewFocusLease(db, item.id, "job-1", 60_000, new Date(T0.getTime() + 60_000))
    assert.equal(renewed?.leaseUntil, new Date(T0.getTime() + 120_000).toISOString())
    const stranger = renewFocusLease(db, item.id, "job-other", 60_000, T0)
    assert.equal(stranger?.leaseJobId, "job-1", "no other worker renews this lease")

    const cleared = clearFocusLease(db, item.id)
    assert.equal(cleared?.leaseJobId, undefined)
    assert.equal(cleared?.leaseUntil, undefined)
    assert.equal(cleared?.leaseAttempt, 1, "the attempt count survives for the retry cap")
    assert.equal(incrementFocusRelayCount(db, item.id), 1)
    assert.equal(incrementFocusRelayCount(db, item.id), 2)
    assert.equal(getFocus(db, item.id)?.relayCount, 2)
  } finally {
    db.close()
  }
})

function leaseHome(): string {
  return mkdtempSync(join(tmpdir(), "ctrl-focus-lease-"))
}

test("an expired lease releases the ticket and hands its steered revision back", () => {
  const db = bench()
  const home = leaseHome()
  try {
    const item = upsertFocus(db, { text: "跑一张会超时的单", accept: "跑完", now: T0 })
    claimTicketForDispatch(db, { focusId: item.id, now: T0 })
    attachTicketJob(db, { focusId: item.id, jobId: "job-1", now: T0 })
    const revision = appendFocusRevision(db, { focusId: item.id, kind: "append", text: "补一条要求" })
    markFocusRevisionSteered(db, revision.id, "job-1")

    const late = new Date(T0.getTime() + DEFAULT_FOCUS_LEASE_MS + 1)
    const result = reconcileTickets({ db, agentHome: home, now: late, isJobAlive: () => true })
    assert.deepEqual(result.changed, [{ id: item.id, rule: "lease-expired", from: "doing", to: "open" }])
    const released = getFocus(db, item.id)
    assert.equal(released?.state, "open")
    assert.equal(released?.leaseUntil, undefined)
    assert.equal(released?.leaseJobId, undefined)
    assert.deepEqual(listPendingFocusRevisions(db, item.id).map((entry) => entry.id), [revision.id])
    assert.equal(reconcileTickets({ db, agentHome: home, now: late, isJobAlive: () => true }).changed.length, 0)
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a done pass proves a missing worker, and a live one keeps its lease", () => {
  const db = bench()
  const home = leaseHome()
  try {
    const lost = upsertFocus(db, { text: "worker 不见了", accept: "跑完", now: T0 })
    claimTicketForDispatch(db, { focusId: lost.id, now: T0 })
    attachTicketJob(db, { focusId: lost.id, jobId: "job-missing", now: T0 })
    const alive = upsertFocus(db, { text: "worker 还在", accept: "跑完", now: T0 })
    claimTicketForDispatch(db, { focusId: alive.id, now: T0 })
    attachTicketJob(db, { focusId: alive.id, jobId: "job-live", now: T0 })

    const result = reconcileTickets({
      db,
      agentHome: home,
      now: new Date(T0.getTime() + 1000),
      isJobAlive: (jobId) => jobId === "job-live",
    })
    assert.deepEqual(result.changed, [{ id: lost.id, rule: "lease-expired", from: "doing", to: "open" }])
    assert.equal(getFocus(db, alive.id)?.state, "doing", "a live worker is never preempted by the sweep")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a lease that keeps expiring parks the ticket once the retry budget is spent", () => {
  const db = bench()
  const home = leaseHome()
  try {
    const item = upsertFocus(db, { text: "反复超时的单", accept: "跑完", now: T0 })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      claimTicketForDispatch(db, { focusId: item.id, now: T0 })
      clearFocusLease(db, item.id)
      upsertFocus(db, { id: item.id, state: "open" })
    }
    claimTicketForDispatch(db, { focusId: item.id, now: T0 })
    assert.equal(getFocus(db, item.id)?.leaseAttempt, 3)
    const late = new Date(T0.getTime() + DEFAULT_FOCUS_LEASE_MS + 1)
    const result = reconcileTickets({ db, agentHome: home, now: late })
    assert.deepEqual(result.changed, [{ id: item.id, rule: "lease-exhausted", from: "doing", to: "blocked" }])
    const parked = getFocus(db, item.id)
    assert.equal(parked?.state, "blocked")
    assert.equal(parked?.why, leaseExhaustedWhy(3))
    assert.match(String(parked?.why), /等你确认/u)
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("the ready queue answers revisions first, then unlocks, then age", () => {
  const hub = [
    focus("foc-open-old", { updatedAt: "2026-11-19T00:00:00.000Z" }),
    focus("foc-doing", { state: "doing", updatedAt: "2026-11-22T00:00:00.000Z" }),
    focus("foc-hub", { updatedAt: "2026-11-22T00:00:00.000Z" }),
    focus("dep-1", { blockedBy: [{ kind: "focus", id: "foc-hub" }] }),
    focus("dep-2", { blockedBy: [{ kind: "focus", id: "foc-hub" }] }),
  ]
  assert.equal(readyQueue(hub, met)[0]?.id, "foc-hub", "the item two live rows wait on wins")

  const revised = [
    focus("foc-quiet", { updatedAt: "2026-11-01T00:00:00.000Z" }),
    focus("foc-revised", { updatedAt: "2026-11-20T00:00:00.000Z", pendingRevisions: 1 }),
  ]
  assert.deepEqual(readyQueue(revised, met).map((entry) => entry.id), ["foc-revised", "foc-quiet"])

  const queue = [
    focus("foc-open-late", { updatedAt: "2026-11-03T00:00:00.000Z" }),
    focus("foc-doing", { state: "doing", updatedAt: "2026-11-02T00:00:00.000Z" }),
    focus("foc-review", { state: "review", updatedAt: "2026-11-01T00:00:00.000Z" }),
    focus("foc-open-twin", { updatedAt: "2026-11-01T00:00:00.000Z" }),
    focus("foc-open-early", { updatedAt: "2026-11-01T00:00:00.000Z" }),
  ]
  assert.deepEqual(
    readyQueue(queue, met).map((entry) => entry.id),
    ["foc-doing", "foc-open-early", "foc-open-twin", "foc-review", "foc-open-late"],
    "doing leads, open and review share one rank, then the oldest id breaks the tie",
  )
  const context = { unlocks: (id: string): number => (id === "foc-doing" ? 0 : 2), pendingRevisions: () => 0 }
  assert.ok(compareReadyFocus(focus("foc-doing", { state: "doing" }), focus("foc-open-early"), context) > 0)
  assert.equal(readyQueue(queue, met, { blocked: (id) => id === "foc-doing" })[0]?.id, "foc-open-early")
})

test("the display order groups by state before the queue order decides inside a group", () => {
  const items = [
    focus("foc-done", { state: "done", updatedAt: "2026-01-01T00:00:00.000Z" }),
    focus("foc-open-new", { updatedAt: "2026-01-03T00:00:00.000Z" }),
    focus("foc-doing", { state: "doing", updatedAt: "2026-01-04T00:00:00.000Z" }),
    focus("foc-open-old", { updatedAt: "2026-01-02T00:00:00.000Z" }),
  ]
  assert.deepEqual(
    orderFocusForDisplay(items).map((entry) => entry.id),
    ["foc-doing", "foc-open-old", "foc-open-new", "foc-done"],
    "unsettled rows come first and each group runs oldest first",
  )
  assert.deepEqual(
    orderFocusForDisplay(items, { newestFirst: true }).map((entry) => entry.id),
    ["foc-doing", "foc-open-new", "foc-open-old", "foc-done"],
    "a display that wants the newest first only flips that one dimension",
  )
})

test("archiving a settled row keeps its origins, revisions and lease columns", () => {
  const db = bench()
  try {
    const old = new Date("2026-10-01T00:00:00.000Z")
    const item = upsertFocus(db, { text: "旧事", seq: 42, now: old })
    appendFocusRevision(db, { focusId: item.id, kind: "append", text: "后来补充", now: old })
    claimTicketForDispatch(db, { focusId: item.id, now: old })
    attachTicketJob(db, { focusId: item.id, jobId: "job-old", now: old })
    incrementFocusRelayCount(db, item.id)
    transitionFocus(db, {
      id: item.id,
      state: "doing",
      evidence: ["开工"],
      now: old,
      system: true,
      systemKind: "internal-migration",
      systemReason: "test",
    })
    const done = transitionFocus(db, { id: item.id, state: "done", evidence: ["落地"], now: old })

    const result = archiveSettledFocus(db, { now: new Date("2026-12-04T00:00:00.000Z") })
    assert.deepEqual(result.archived, [done.id])
    const columns = db.prepare("PRAGMA table_info(focus_archive)").all() as Array<Record<string, unknown>>
    const names = new Set(columns.map((row) => String(row.name ?? "")))
    for (const name of ["lease_job_id", "lease_until", "lease_attempt", "relay_count"]) {
      assert.ok(names.has(name), `${name} follows the live columns`)
    }
    const archived = db.prepare("SELECT * FROM focus_archive WHERE id = ?").get(item.id) as Record<string, unknown>
    assert.equal(archived.lease_job_id, "job-old")
    assert.equal(Number(archived.lease_attempt), 1)
    assert.equal(Number(archived.relay_count), 1)
    assert.deepEqual(listArchivedFocus(db).map((entry) => entry.id), [item.id])
    assert.deepEqual(listFocusOrigins(db, item.id), [42], "the origin ledger survives the move")
    assert.equal(listFocusRevisions(db, item.id).length, 1, "the revision log survives too")
  } finally {
    db.close()
  }
})

test("an old focus table gains the lease columns without losing a row", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-focus-ledger-"))
  const file = join(dir, "memory.db")
  try {
    const db = new DatabaseSync(file)
    try {
      db.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT)")
      db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
      db.prepare("INSERT INTO focus(id, text, state, updated_at) VALUES (?, ?, ?, ?)").run(
        "foc-old",
        "老库里的行",
        "open",
        T0.toISOString(),
      )
      migrate(db)
      const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
      const types = new Map(columns.map((row) => [String(row.name ?? ""), String(row.type ?? "")]))
      assert.equal(types.get("lease_job_id"), "TEXT")
      assert.equal(types.get("lease_until"), "TEXT")
      assert.equal(types.get("lease_attempt"), "INTEGER")
      assert.equal(types.get("relay_count"), "INTEGER")
      const row = db.prepare("SELECT lease_attempt, relay_count FROM focus WHERE id = ?").get("foc-old")
      assert.equal(Number(row?.lease_attempt), 0)
      assert.equal(Number(row?.relay_count), 0)
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('focus_origins', 'focus_revisions')")
        .all()
        .map((entry) => String(entry.name))
      assert.deepEqual(tables.sort(), ["focus_origins", "focus_revisions"])
      migrate(db)
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM focus").get()?.n), 1)
    } finally {
      db.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})
