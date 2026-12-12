import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { isDelegateRefusal } from "../../src/jobs/delegate-worktree.ts"
import {
  markJobNoResume,
  schedulerReworkSession,
  sessionResumeTask,
  sessionWorktreeIsolation,
} from "../../src/jobs/rework.ts"
import {
  LOG_FILENAME,
  createJobPaths,
  readJob,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import { DEFAULT_MAX_ORPHAN_AUTO_RESUMES, ORPHAN_RESUME_DETAIL, ticketOutcome } from "../../src/kernel/focus/ticket.ts"
import { candidateItems, pumpableState } from "../../src/kernel/schedule/readiness.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  appendFocusRevision,
  attachTicketJob,
  claimTicketForDispatch,
  getFocus,
  listFocus,
  listPendingFocusRevisions,
  markFocusRevisionSteered,
  openDispatchTicket,
  reconcileTickets,
  resolveRef,
  settleDeadDependencies,
  upsertFocus,
} from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { orphanResumeCount } from "../../src/memory/focus-orphan-resume.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-12-01T09:00:00.000Z")

const INTERRUPTED = "server restarted while the job was running"

interface OrphanSpec {
  focusId?: string
  worktree?: string
  branch?: string
  repoRoot?: string
  session?: boolean
  exitedAt?: string
}

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-orphan-resume-"))
}

function seedOrphanedJob(agentHome: string, spec: OrphanSpec = {}): string {
  const paths = createJobPaths(agentHome)
  if (spec.session !== false) {
    writeFileSync(path.join(paths.piDir, "session.jsonl"), '{"type":"session","cwd":"/tmp"}\n', "utf8")
  }
  writeFileSync(path.join(paths.dir, LOG_FILENAME), "改到一半，单测还没跑\n", "utf8")
  writeJobMeta(agentHome, {
    id: paths.id,
    task: `真活 ${paths.id}`,
    cwd: agentHome,
    model: "fake-model",
    thinking: "high",
    pid: 0,
    startedAt: "2026-12-01T08:00:00.000Z",
    exitedAt: spec.exitedAt ?? "2026-12-01T08:30:00.000Z",
    code: null,
    signal: null,
    orphaned: true,
    orphanReason: INTERRUPTED,
    ...(spec.focusId === undefined ? {} : { focusId: spec.focusId }),
    ...(spec.worktree === undefined ? {} : { worktree: spec.worktree }),
    ...(spec.branch === undefined ? {} : { branch: spec.branch }),
    ...(spec.repoRoot === undefined ? {} : { repoRoot: spec.repoRoot }),
  })
  return paths.id
}

function doingTicket(db: ReturnType<typeof openMemoryDb>, jobId: string): FocusItem {
  const ticket = openDispatchTicket(db, { task: `重启前的那一单 ${jobId}`, source: "chat", now: NOW })
  claimTicketForDispatch(db, { focusId: ticket.id, now: NOW })
  attachTicketJob(db, { focusId: ticket.id, jobId, now: NOW })
  return getFocus(db, ticket.id) as FocusItem
}

function claimAgain(db: ReturnType<typeof openMemoryDb>, focusId: string, jobId: string): void {
  claimTicketForDispatch(db, { focusId, now: NOW })
  attachTicketJob(db, { focusId, jobId, now: NOW })
}

function readyIds(db: ReturnType<typeof openMemoryDb>, agentHome: string): string[] {
  const items = listFocus(db, { limit: "all" })
  return candidateItems(
    items,
    (ref) => resolveRef({ db, agentHome }, ref, NOW.getTime()),
    pumpableState,
  ).map((item) => item.id)
}

test("an orphaned worker with its pi session on disk reopens the focus for the next tick", () => {
  const agentHome = home()
  const db = openMemoryDb(":memory:")
  try {
    const jobId = seedOrphanedJob(agentHome)
    const ticket = doingTicket(db, jobId)
    const revision = appendFocusRevision(db, { focusId: ticket.id, kind: "append", text: "顺手补一条" })
    markFocusRevisionSteered(db, revision.id, jobId)

    const result = reconcileTickets({ db, agentHome, now: NOW })
    assert.deepEqual(result.changed, [{ id: ticket.id, rule: "orphan-resumed", from: "doing", to: "open" }])

    const after = getFocus(db, ticket.id) as FocusItem
    assert.equal(after.state, "open", "the scheduler can pick the focus up again")
    assert.notEqual(after.state, "done", "a restart in the middle is still never a delivery")
    assert.equal(after.why ?? "", "", "the old why of the interrupted run is cleared")
    assert.equal(after.leaseJobId, undefined, "the lease of the interrupted job is dropped")
    assert.deepEqual(after.blockedBy ?? [], [], "the dead job ref no longer pins the focus")
    assert.ok(
      (after.evidence ?? []).some((entry) => typeof entry === "string" && entry.includes(ORPHAN_RESUME_DETAIL)),
      JSON.stringify(after.evidence),
    )
    assert.deepEqual(
      listPendingFocusRevisions(db, ticket.id).map((entry) => entry.id),
      [revision.id],
      "the revision the interrupted worker took is pending again",
    )
    assert.equal(orphanResumeCount(db, ticket.id), 1)
    assert.deepEqual(readyIds(db, agentHome), [ticket.id], "the ready queue sees it at once")
    assert.deepEqual(settleDeadDependencies({ db, agentHome }, NOW), [], "no dead dependency sweep re-parks it")
    assert.equal(getFocus(db, ticket.id)?.state, "open")
    assert.deepEqual(reconcileTickets({ db, agentHome, now: NOW }).changed, [], "the resume is written once")
    assert.equal(orphanResumeCount(db, ticket.id), 1)
  } finally {
    db.close()
    rmTreeSync(agentHome)
  }
})

test("the resume drops only the dead job ref and keeps the real dependencies", () => {
  const agentHome = home()
  const db = openMemoryDb(":memory:")
  try {
    const ticket = doingTicket(db, seedOrphanedJob(agentHome))
    upsertFocus(db, {
      id: ticket.id,
      blockedBy: [...(ticket.blockedBy ?? []), { kind: "user", note: "等你确认范围" }],
      now: NOW,
    })
    const result = reconcileTickets({ db, agentHome, now: NOW })
    assert.deepEqual(result.changed, [{ id: ticket.id, rule: "orphan-resumed", from: "doing", to: "open" }])
    const after = getFocus(db, ticket.id) as FocusItem
    assert.equal(after.state, "open")
    assert.deepEqual(
      (after.blockedBy ?? []).map((ref) => ref.kind),
      ["user"],
      "the human question survives, the interrupted job does not",
    )
    assert.deepEqual(readyIds(db, agentHome), [], "a focus that still waits on the human is not pumped")
  } finally {
    db.close()
    rmTreeSync(agentHome)
  }
})

test("the scheduler continues the interrupted job on its own session and worktree", () => {
  const agentHome = home()
  try {
    const worktree = path.join(agentHome, "worktrees", "delegate", "20261201T080000Z-aaaaaa")
    mkdirSync(worktree, { recursive: true })
    const jobId = seedOrphanedJob(agentHome, {
      focusId: "foc-resume",
      worktree,
      branch: "delegate/20261201T080000Z-aaaaaa",
      repoRoot: "/repo",
    })

    const session = schedulerReworkSession({ agentHome, focusId: "foc-resume", warn: () => {} })
    assert.ok(session !== undefined, "an orphaned job with a session is a rework candidate")
    assert.equal(session.jobId, jobId)
    assert.match(session.sessionPath, /session\.jsonl$/u, "the same pi session is handed over")
    assert.equal(session.cwd, worktree, "the original worktree is reused, half-done edits stay")
    assert.equal(session.orphaned, true)
    assert.deepEqual(session.resume, { cwd: worktree, root: "/repo", branch: "delegate/20261201T080000Z-aaaaaa" })

    const task = sessionResumeTask("自动派单：focus foc-resume\n\n要做什么：把落下的部分补完", session)
    assert.match(task, /断点续跑/u)
    assert.match(task, new RegExp(jobId, "u"))
    assert.match(task, /git status/u)
    assert.match(task, /FOCUS_OUTCOME_JSON/u)
    assert.ok(task.trimEnd().endsWith("把落下的部分补完"), "the original task text stays intact at the end")

    const isolation = sessionWorktreeIsolation(session, task)
    assert.ok(isolation !== undefined && !isDelegateRefusal(isolation))
    assert.equal(isolation.cwd, worktree)
    assert.equal(isolation.worktree, worktree)
    assert.equal(isolation.root, "/repo")
    assert.equal(isolation.branch, "delegate/20261201T080000Z-aaaaaa")
    assert.match(isolation.preamble ?? "", /delegate\/20261201T080000Z-aaaaaa/u)
  } finally {
    rmTreeSync(agentHome)
  }
})

test("a vanished worktree still hands the session over, without an in-place resume", () => {
  const agentHome = home()
  try {
    const jobId = seedOrphanedJob(agentHome, {
      focusId: "foc-gone",
      worktree: path.join(agentHome, "worktrees", "delegate", "20261201T080000Z-bbbbbb"),
      branch: "delegate/20261201T080000Z-bbbbbb",
      repoRoot: "/repo",
    })
    const session = schedulerReworkSession({ agentHome, focusId: "foc-gone", warn: () => {} })
    assert.equal(session?.jobId, jobId)
    assert.equal(session?.cwd, agentHome, "a missing worktree falls back to the job cwd for a fresh one")
    assert.equal(session?.resume, undefined, "nothing is reused when the tree is gone")
    assert.equal(sessionWorktreeIsolation(session as NonNullable<typeof session>, "task"), undefined)
  } finally {
    rmTreeSync(agentHome)
  }
})

test("a focus that keeps dying across restarts stops auto-resuming at the limit", () => {
  const agentHome = home()
  const db = openMemoryDb(":memory:")
  try {
    const ticket = doingTicket(db, seedOrphanedJob(agentHome))
    assert.deepEqual(reconcileTickets({ db, agentHome, now: NOW }).changed, [
      { id: ticket.id, rule: "orphan-resumed", from: "doing", to: "open" },
    ])

    claimAgain(db, ticket.id, seedOrphanedJob(agentHome, { focusId: ticket.id }))
    assert.deepEqual(reconcileTickets({ db, agentHome, now: NOW }).changed, [
      { id: ticket.id, rule: "orphan-resumed", from: "doing", to: "open" },
    ])
    assert.equal(orphanResumeCount(db, ticket.id), DEFAULT_MAX_ORPHAN_AUTO_RESUMES)

    claimAgain(db, ticket.id, seedOrphanedJob(agentHome, { focusId: ticket.id }))
    assert.deepEqual(reconcileTickets({ db, agentHome, now: NOW }).changed, [
      { id: ticket.id, rule: "exited", from: "doing", to: "blocked" },
    ])
    const parked = getFocus(db, ticket.id) as FocusItem
    assert.equal(parked.state, "blocked", "a third restart waits for a human instead of looping")
    assert.notEqual(parked.state, "done")
    assert.match(parked.why ?? "", /连续重启中断已达自动续跑上限（2 次），等你确认/u)
    assert.equal(orphanResumeCount(db, ticket.id), DEFAULT_MAX_ORPHAN_AUTO_RESUMES, "a parked attempt is not a resume")
    assert.deepEqual(reconcileTickets({ db, agentHome, now: NOW }).changed, [], "it stays parked")
  } finally {
    db.close()
    rmTreeSync(agentHome)
  }
})

test("an orphaned worker with no session on disk parks the focus, never done and never open", () => {
  const agentHome = home()
  const db = openMemoryDb(":memory:")
  try {
    const ticket = doingTicket(db, seedOrphanedJob(agentHome, { session: false }))
    assert.deepEqual(reconcileTickets({ db, agentHome, now: NOW }).changed, [
      { id: ticket.id, rule: "exited", from: "doing", to: "blocked" },
    ])
    const parked = getFocus(db, ticket.id) as FocusItem
    assert.equal(parked.state, "blocked")
    assert.notEqual(parked.state, "open")
    assert.notEqual(parked.state, "done")
    assert.match(parked.why ?? "", /等你确认或重派/u)
    assert.equal(orphanResumeCount(db, ticket.id), 0)
  } finally {
    db.close()
    rmTreeSync(agentHome)
  }
})

test("a no-resume marker keeps an orphaned worker from silently resuming", () => {
  const agentHome = home()
  const db = openMemoryDb(":memory:")
  try {
    const jobId = seedOrphanedJob(agentHome)
    markJobNoResume(agentHome, jobId)
    const ticket = doingTicket(db, jobId)
    assert.deepEqual(reconcileTickets({ db, agentHome, now: NOW }).changed, [
      { id: ticket.id, rule: "exited", from: "doing", to: "blocked" },
    ])
    const parked = getFocus(db, ticket.id) as FocusItem
    assert.equal(parked.state, "blocked")
    assert.notEqual(parked.state, "done")
    assert.equal(orphanResumeCount(db, ticket.id), 0)
    assert.equal(schedulerReworkSession({ agentHome, focusId: ticket.id, warn: () => {} }), undefined)
    assert.equal(readJob(agentHome, jobId)?.orphaned, true)
  } finally {
    db.close()
    rmTreeSync(agentHome)
  }
})

test("the pure orphan rule resumes at most the budget and never answers done", () => {
  const first = ticketOutcome({
    jobId: "j",
    state: "exited",
    code: 0,
    orphaned: true,
    resumableSession: true,
    orphanResumes: 0,
  })
  assert.deepEqual(first, { state: "open", detail: ORPHAN_RESUME_DETAIL, why: "", resumed: true })
  assert.equal(
    ticketOutcome({
      jobId: "j",
      state: "exited",
      code: 0,
      orphaned: true,
      resumableSession: true,
      orphanResumes: DEFAULT_MAX_ORPHAN_AUTO_RESUMES - 1,
    })?.state,
    "open",
  )
  const exhausted = ticketOutcome({
    jobId: "j",
    state: "exited",
    code: 0,
    orphaned: true,
    resumableSession: true,
    orphanResumes: DEFAULT_MAX_ORPHAN_AUTO_RESUMES,
  })
  assert.equal(exhausted?.state, "blocked")
  assert.equal(exhausted?.resumed, undefined)
  assert.equal(exhausted?.why, `worker j 连续重启中断已达自动续跑上限（${DEFAULT_MAX_ORPHAN_AUTO_RESUMES} 次），等你确认`)
  for (const facts of [
    { state: "exited", code: 0 },
    { state: "exited", code: 0, declaredOutcome: true },
    { state: "killed", signal: "SIGKILL" },
    { state: "exited", code: null, hasOutput: true, orphanResumes: 9 },
  ]) {
    const outcome = ticketOutcome({ jobId: "j", orphaned: true, ...facts })
    assert.notEqual(outcome?.state, "done", `${JSON.stringify(facts)} must never settle as done`)
    assert.notEqual(outcome?.state, "open", `${JSON.stringify(facts)} has no session to resume`)
    assert.equal(outcome?.state, "blocked")
  }
})
