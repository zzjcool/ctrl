import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { reconcileOrphanedJobs } from "../../src/jobs/reconcile.ts"
import { LOG_FILENAME, META_FILENAME, isProcessAlive, jobsDir, readJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  REVIEW_VERIFY_NOTE,
  appendFocusRevision,
  attachTicketJob,
  claimTicketForDispatch,
  getFocus,
  listFocusRevisions,
  listPendingFocusRevisions,
  markFocusRevisionSteered,
  openDispatchTicket,
  reconcileTickets,
  upsertFocus,
} from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { settleJobFocus } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-11-30T10:30:00.000Z")

const ORPHAN_JOB = "20261130T101010Z-1c8eb0"

const SILENT_JOB = "20261130T101011Z-eb34e5"

const DECLARED_JOB = "20261130T101012Z-aaaa01"

const STRUCTURED_JOB = "20261130T101013Z-aaaa02"

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-false-done-"))
}

function deadPid(): number {
  for (let pid = 900_000; pid < 900_400; pid += 1) {
    if (!isProcessAlive(pid)) return pid
  }
  throw new Error("no dead pid in the scanned range")
}

function seedJob(homeDir: string, id: string, log: string, meta: Record<string, unknown> = {}): void {
  const dir = path.join(jobsDir(homeDir), id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, META_FILENAME),
    JSON.stringify({
      id,
      task: `真活 ${id}`,
      cwd: homeDir,
      model: "fake-model",
      thinking: "high",
      startedAt: "2026-11-30T10:00:00.000Z",
      pid: 1,
      ...meta,
    }),
  )
  writeFileSync(path.join(dir, LOG_FILENAME), log)
}

function jobView(id: string, focusId: string, over: Partial<JobView> = {}): JobView {
  return {
    id,
    task: `真活 ${id}`,
    cwd: "/tmp",
    model: "fake-model",
    thinking: "high",
    pid: 1,
    startedAt: "2026-11-30T10:00:00.000Z",
    elapsedMs: 1_000,
    state: "exited",
    code: 0,
    focusId,
    ...over,
  }
}

function doingTicket(db: ReturnType<typeof openMemoryDb>, jobId: string, task: string): FocusItem {
  const ticket = openDispatchTicket(db, { task, source: "chat", now: NOW })
  claimTicketForDispatch(db, { focusId: ticket.id, now: NOW })
  attachTicketJob(db, { focusId: ticket.id, jobId, now: NOW })
  return getFocus(db, ticket.id) as FocusItem
}

function steeredRevision(db: ReturnType<typeof openMemoryDb>, focusId: string, jobId: string): string {
  const revision = appendFocusRevision(db, { focusId, kind: "append", text: "顺手补一条" })
  markFocusRevisionSteered(db, revision.id, jobId)
  return revision.id
}

test("a job the restart interrupted is blocked, never done, and hands its revision back", () => {
  const homeDir = home()
  const db = openMemoryDb(":memory:")
  const pid = deadPid()
  seedJob(homeDir, ORPHAN_JOB, "改到一半，单测还没跑\n", { pid })
  try {
    const ticket = doingTicket(db, ORPHAN_JOB, "重启前的那一单")
    const revision = steeredRevision(db, ticket.id, ORPHAN_JOB)

    assert.deepEqual(reconcileOrphanedJobs({ agentHome: homeDir, warn: () => {} }), [ORPHAN_JOB])
    const meta = readJobMeta(homeDir, ORPHAN_JOB)
    assert.equal(meta?.orphaned, true)
    assert.equal(meta?.code, null)

    const result = reconcileTickets({ db, agentHome: homeDir, now: NOW })
    assert.deepEqual(result.changed, [{ id: ticket.id, rule: "exited", from: "doing", to: "blocked" }])
    const after = getFocus(db, ticket.id) as FocusItem
    assert.equal(after.state, "blocked", "an orphaned worker is unknown, so the ticket waits for a human")
    assert.notEqual(after.state, "done", "a restart in the middle is never a delivery")
    assert.match(after.why ?? "", new RegExp(ORPHAN_JOB, "u"))
    assert.match(after.why ?? "", /orphaned/u)
    assert.match(after.why ?? "", /未确认完成/u)
    assert.ok((after.evidence ?? []).some((entry) => typeof entry === "string" && entry.includes("orphaned")))
    assert.deepEqual(
      listPendingFocusRevisions(db, ticket.id).map((entry) => entry.id),
      [revision],
      "the revision the interrupted worker took is pending again",
    )
    assert.deepEqual(listFocusRevisions(db, ticket.id, { status: ["consumed"] }), [])
    assert.deepEqual(reconcileTickets({ db, agentHome: homeDir, now: NOW }).changed, [], "a second sweep leaves it parked")
  } finally {
    db.close()
    rmTreeSync(homeDir)
  }
})

test("the exit handler of an orphaned job blocks the ticket it rode", () => {
  const homeDir = home()
  const db = openMemoryDb(":memory:")
  seedJob(homeDir, ORPHAN_JOB, "改到一半，单测还没跑\n", {
    exitedAt: "2026-11-30T10:20:00.000Z",
    code: null,
    signal: null,
    orphaned: true,
    orphanReason: "server restarted while the job was running",
  })
  try {
    const ticket = doingTicket(db, ORPHAN_JOB, "重启后回收的那一单")
    const settled = settleJobFocus({
      db,
      agentHome: homeDir,
      job: jobView(ORPHAN_JOB, ticket.id, {
        code: null,
        orphaned: true,
        orphanReason: "server restarted while the job was running",
      }),
    })
    assert.equal(settled?.state, "blocked")
    assert.notEqual(settled?.state, "done")
    assert.match(settled?.why ?? "", /orphaned/u)
    assert.match(settled?.why ?? "", /等你确认或重派/u)
    assert.equal(getFocus(db, ticket.id)?.state, "blocked")
  } finally {
    db.close()
    rmTreeSync(homeDir)
  }
})

test("a worker that exits 0 with no closing declaration lands review, never done", () => {
  const homeDir = home()
  const db = openMemoryDb(":memory:")
  seedJob(homeDir, SILENT_JOB, "我改完了 src/jobs/store.ts\n单测还没跑，先收工\n", {
    exitedAt: "2026-11-30T10:20:00.000Z",
    code: 0,
  })
  try {
    const ticket = doingTicket(db, SILENT_JOB, "改完就收工的那一单")
    const revision = steeredRevision(db, ticket.id, SILENT_JOB)

    const settled = settleJobFocus({ db, agentHome: homeDir, job: jobView(SILENT_JOB, ticket.id) })
    assert.equal(settled?.state, "review")
    assert.notEqual(settled?.state, "done", "an exit code is not a closing declaration")
    assert.match(settled?.why ?? "", /未给出 FOCUS_OUTCOME 结案声明/u)
    assert.match(settled?.why ?? "", /待核实/u)
    assert.ok((settled?.evidence ?? []).includes("exit=0（无结案声明）"), JSON.stringify(settled?.evidence))
    assert.deepEqual(
      (settled?.blockedBy ?? []).filter((ref) => ref.kind === "user").map((ref) => (ref.kind === "user" ? ref.note : "")),
      [REVIEW_VERIFY_NOTE],
      "the review waits on the human who has to confirm the delivery",
    )
    assert.deepEqual(listPendingFocusRevisions(db, ticket.id).map((entry) => entry.id), [revision])
    assert.deepEqual(listFocusRevisions(db, ticket.id, { status: ["consumed"] }), [])
    assert.deepEqual(reconcileTickets({ db, agentHome: homeDir, now: NOW }).changed, [], "the sweep never promotes it")
    assert.equal(getFocus(db, ticket.id)?.state, "review")
  } finally {
    db.close()
    rmTreeSync(homeDir)
  }
})

test("an orphaned job never unlocks a blocked or a review focus into done", () => {
  const homeDir = home()
  const db = openMemoryDb(":memory:")
  seedJob(homeDir, ORPHAN_JOB, "重启前报告已经写完\n", {
    exitedAt: "2026-11-30T10:20:00.000Z",
    code: null,
    signal: null,
    orphaned: true,
    orphanReason: "server restarted while the job was running",
  })
  try {
    upsertFocus(db, {
      id: "foc-blocked-orphan",
      text: "等孤儿 job",
      state: "blocked",
      blockedBy: [{ kind: "job", id: ORPHAN_JOB }],
      agentHome: homeDir,
      now: NOW,
    })
    upsertFocus(db, {
      id: "foc-review-orphan",
      text: "复核孤儿 job",
      state: "review",
      evidence: ["报告写完了"],
      blockedBy: [{ kind: "job", id: ORPHAN_JOB }],
      now: NOW,
    })

    reconcileTickets({ db, agentHome: homeDir, now: NOW })
    const blocked = getFocus(db, "foc-blocked-orphan") as FocusItem
    assert.equal(blocked.state, "blocked", "an interrupted dependency never lands the blocked row as done")
    assert.match(blocked.why ?? "", /orphaned/u)
    const review = getFocus(db, "foc-review-orphan") as FocusItem
    assert.equal(review.state, "review", "a review waiting on an interrupted job keeps waiting for its check")
  } finally {
    db.close()
    rmTreeSync(homeDir)
  }
})

test("a worker that declared FOCUS_OUTCOME done lands review when the accept has no checks", () => {
  const homeDir = home()
  const db = openMemoryDb(":memory:")
  seedJob(homeDir, DECLARED_JOB, "改了 store.ts\nFOCUS_OUTCOME: done — npm test 全绿\n", {
    exitedAt: "2026-11-30T10:20:00.000Z",
    code: 0,
  })
  try {
    const ticket = doingTicket(db, DECLARED_JOB, "声明了结案的那一单")
    const revision = steeredRevision(db, ticket.id, DECLARED_JOB)

    const settled = settleJobFocus({ db, agentHome: homeDir, job: jobView(DECLARED_JOB, ticket.id) })
    assert.equal(settled?.state, "review", "exit 0 plus a done line is not a delivery without checks")
    assert.match(String(settled?.why), /没有可机器执行的检查/u)
    assert.equal(getFocus(db, ticket.id)?.leaseJobId, undefined, "a declared delivery drops the lease it held")
    assert.deepEqual(listPendingFocusRevisions(db, ticket.id), [])
    assert.deepEqual(
      listFocusRevisions(db, ticket.id, { status: ["consumed"] }).map((entry) => entry.id),
      [revision],
    )
  } finally {
    db.close()
    rmTreeSync(homeDir)
  }
})

test("a worker that declared a structured done lands review instead of done", () => {
  const homeDir = home()
  const db = openMemoryDb(":memory:")
  const declaration = JSON.stringify({ outcome: "done", summary: "三条断言都跑了" })
  seedJob(homeDir, STRUCTURED_JOB, `改了 runner.ts\nFOCUS_OUTCOME_JSON: ${declaration}\n`, {
    exitedAt: "2026-11-30T10:20:00.000Z",
    code: 0,
  })
  try {
    const ticket = doingTicket(db, STRUCTURED_JOB, "结构化结案的那一单")
    const revision = steeredRevision(db, ticket.id, STRUCTURED_JOB)

    const settled = settleJobFocus({ db, agentHome: homeDir, job: jobView(STRUCTURED_JOB, ticket.id) })
    assert.equal(settled?.state, "review")
    assert.ok((settled?.evidence ?? []).includes("三条断言都跑了"))
    assert.deepEqual(
      listFocusRevisions(db, ticket.id, { status: ["consumed"] }).map((entry) => entry.id),
      [revision],
    )
  } finally {
    db.close()
    rmTreeSync(homeDir)
  }
})
