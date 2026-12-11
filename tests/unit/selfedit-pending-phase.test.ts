import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import { migrate, memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocus } from "../../src/memory/focus.ts"
import {
  claimPendingEdit,
  getPendingEdit,
  listPendingEdits,
  pendingEditPhase,
  setPendingEditPhase,
  startingJobId,
} from "../../src/memory/pending-edits.ts"
import type { PendingEditRow } from "../../src/memory/pending-edits.ts"
import { createProposal, getProposal } from "../../src/memory/proposals.ts"
import { STARTING_PLACEHOLDER_GRACE_MS, SelfEditGate, selfEditBranchName, selfEditProposalId } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranchExists } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {

    }
  }
  for (const dir of dirs) await rmTree(dir)
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-phase-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "phase@example.com"])
  await mustGit(repo, ["config", "user.name", "phase"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# phase\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-phase-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const NOW = new Date(2026, 10, 21, 15, 58, 59)

const BRANCH = selfEditBranchName(NOW)

const PROPOSAL_ID = selfEditProposalId(NOW)

const GREEN = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) =>
    String(row.name ?? ""),
  )
}

function phaseRaw(db: DatabaseSync, jobId: string): string | undefined {
  const row = db.prepare("SELECT phase FROM self_edit_pending WHERE job_id = ?").get(jobId)
  const value = (row as Record<string, unknown> | undefined)?.phase
  return typeof value === "string" ? value : undefined
}

function runner(reply: () => { ok: boolean; output: string; id?: string }): SelfEditRunner {
  return { delegate: () => reply() }
}

function gateFor(opts: {
  repo: string
  db: DatabaseSync
  runner?: SelfEditRunner
  home?: string
  worktree?: boolean
}): SelfEditGate {
  return new SelfEditGate({
    repoRoot: opts.repo,
    runner: opts.runner ?? runner(() => ({ ok: true, output: "started", id: "job-1" })),
    db: opts.db,
    ...(opts.home !== undefined ? { agentHome: opts.home } : {}),
    verifyCommands: ["true"],
    worktree: opts.worktree === true,
    runningJobs: () => 0,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
}

function claimedRow(patch: Partial<PendingEditRow> = {}): PendingEditRow {
  return {
    proposalId: PROPOSAL_ID,
    jobId: "job-claimed",
    branch: BRANCH,
    base: "main",
    task: "add the answer file",
    createdAt: NOW.toISOString(),
    ...patch,
  }
}

test("self_edit_pending gains a phase column that defaults to running", () => {
  const db = openMemoryDb(":memory:")
  dbs.push(db)
  assert.ok(tableColumns(db, "self_edit_pending").includes("phase"), "the phase column must exist")
  claimPendingEdit(db, claimedRow())
  assert.equal(phaseRaw(db, "job-claimed"), "running", "an unphased claim lands as running")
  assert.equal(getPendingEdit(db, "job-claimed")?.phase, undefined, "the running default is not spelled out")
  setPendingEditPhase(db, "job-claimed", "settling")
  assert.equal(phaseRaw(db, "job-claimed"), "settling")
  assert.equal(getPendingEdit(db, "job-claimed")?.phase, "settling")
})

test("an old self_edit_pending table gains the phase column and keeps its rows", () => {
  const db = openMemoryDb(":memory:")
  dbs.push(db)
  db.exec("ALTER TABLE self_edit_pending DROP COLUMN phase")
  assert.equal(tableColumns(db, "self_edit_pending").includes("phase"), false, "the fixture table really has no phase column")
  db.prepare("INSERT INTO self_edit_pending(job_id, proposal_id, branch, base, task, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    "job-legacy",
    "20261121-155859",
    "self/20261121-155859",
    "main",
    "old task",
    NOW.toISOString(),
  )
  migrate(db)
  assert.ok(tableColumns(db, "self_edit_pending").includes("phase"), "the migration adds the column")
  const row = getPendingEdit(db, "job-legacy")
  assert.equal(row?.task, "old task", "the legacy row survives")
  assert.equal(row?.phase, undefined, "the legacy row reads back as the running default")
  assert.equal(pendingEditPhase(row), "running")
  setPendingEditPhase(db, "job-legacy", "settling")
  assert.equal(phaseRaw(db, "job-legacy"), "settling", "the migrated row takes phases")
})

test("start claims the worktree with a starting phase and only then hands out the job id", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-phase-start-")
  let during: PendingEditRow[] = []
  let worktreeExisted = false
  const gate = gateFor({
    repo,
    worktree: true,
    db,
    home,
    runner: runner(() => {
      during = listPendingEdits(db)
      const worktree = during[0]?.worktree
      worktreeExisted = worktree !== undefined && existsSync(worktree)
      return { ok: true, output: "started", id: "job-running" }
    }),
  })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  assert.equal(during.length, 1, "the pending row is on disk before the worker exists")
  assert.equal(during[0]?.jobId, startingJobId(PROPOSAL_ID), "the placeholder is keyed by the proposal")
  assert.equal(during[0]?.phase, "starting", "the placeholder is explicitly starting")
  assert.equal(during[0]?.branch, BRANCH)
  assert.equal(worktreeExisted, true, "the worktree exists before the pending row is written")

  const rows = listPendingEdits(db)
  assert.equal(rows.length, 1, "the placeholder is replaced, not duplicated")
  assert.equal(rows[0]?.jobId, "job-running", "the row now carries the real job id")
  assert.equal(phaseRaw(db, "job-running"), "running", "a delegated job is running")
  assert.equal(getPendingEdit(db, startingJobId(PROPOSAL_ID)), undefined)
})

test("a delegate that throws rolls the pending row, the worktree and the branch back", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-phase-throw-")
  const worktree = path.join(home, "worktrees", BRANCH)
  const gate = gateFor({
    repo,
    worktree: true,
    db,
    home,
    runner: {
      delegate() {
        throw new Error("spawn failed")
      },
    },
  })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, false)
  assert.match(started.output, /spawn failed/)
  assert.deepEqual(listPendingEdits(db), [], "the placeholder is rolled back")
  assert.equal(existsSync(worktree), false, "the worktree is rolled back")
  assert.equal(await gitBranchExists(repo, BRANCH), false, "the branch is rolled back")
})

test("two starts in one process never leave two live self-edits", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = gateFor({ repo, db })
  const [first, second] = await Promise.all([gate.start("first task"), gate.start("second task")])
  const wins = [first, second].filter((reply) => reply.ok)
  assert.equal(wins.length, 1, `exactly one start wins: ${JSON.stringify([first.output, second.output])}`)
  const loser = [first, second].find((reply) => !reply.ok)
  assert.match(loser?.output ?? "", /still running/, "the loser is refused by the reservation, not by git")
  assert.equal(listPendingEdits(db).length, 1, "only one pending row is claimed")
})

test("a delegate that never starts rolls the pending row, the worktree and the branch back", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-phase-rollback-")
  const worktree = path.join(home, "worktrees", BRANCH)
  const gate = gateFor({
    repo,
    worktree: true,
    db,
    home,
    runner: runner(() => ({ ok: false, output: "the worker could not start" })),
  })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, false)
  assert.match(started.output, /could not start/)
  assert.deepEqual(listPendingEdits(db), [], "the placeholder is rolled back")
  assert.equal(existsSync(worktree), false, "the worktree is rolled back")
  assert.equal(await gitBranchExists(repo, BRANCH), false, "the branch is rolled back")
})

test("busy sees a pending row written by another process, not only the in-memory map", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const first = gateFor({ repo, db })
  const started = await first.start("add the answer file")
  assert.equal(started.ok, true, started.output)

  const second = gateFor({ repo, db })
  assert.equal(second.busy, true, "the database row alone makes the gate busy")
  assert.equal(second.isBusyForRestart(), true, "a restart is deferred while that row exists")
  const refused = await second.start("another task")
  assert.equal(refused.ok, false)
  assert.match(refused.output, /still running/)

  await first.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.deepEqual(listPendingEdits(db), [], "the claim is released")
  assert.equal(second.busy, false)
})

test("reconcilePending clears a row whose proposal already landed and never settles twice", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  createProposal(db, {
    id: PROPOSAL_ID,
    branch: BRANCH,
    base: "main",
    task: "add the answer file",
    status: "open",
    tests: GREEN,
    verifiedHeadSha: "0123456789abcdef0123456789abcdef01234567",
  })
  claimPendingEdit(db, claimedRow())
  const gate = gateFor({ repo, db })

  const first = await gate.reconcilePending()
  assert.deepEqual(first.cleared, ["job-claimed"], "the landed proposal only clears the row")
  assert.deepEqual(first.settled, [], "an idempotent reconcile does not re-settle")
  assert.deepEqual(listPendingEdits(db), [])

  const second = await gate.reconcilePending()
  assert.deepEqual(second, { settled: [], cleared: [], skipped: [] }, "a second reconcile is a no-op")
  assert.equal(getProposal(db, PROPOSAL_ID)?.status, "open", "the proposal is untouched")
})

test("reconcilePending settles an orphaned row that has no proposal yet", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = gateFor({ repo, db })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "answer.txt"), "42\n", "utf8")

  const restarted = gateFor({ repo, db })
  const reconciled = await restarted.reconcilePending()
  assert.deepEqual(reconciled.settled, [started.jobId], "the row is settled on boot")
  assert.deepEqual(listPendingEdits(db), [], "the row is released after the settle")
  const proposal = getProposal(db, PROPOSAL_ID)
  assert.equal(proposal?.status, "open")
  assert.equal(proposal?.reason, "green")
  assert.equal((await mustGit(repo, ["show", `${BRANCH}:answer.txt`])).trim(), "42")

  const again = await restarted.reconcilePending()
  assert.deepEqual(again, { settled: [], cleared: [], skipped: [] }, "the reconcile is idempotent")
})

test("reconcilePending drops a starting placeholder that never got a job", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["branch", BRANCH, "main"])
  const createdAt = new Date(NOW.getTime() - STARTING_PLACEHOLDER_GRACE_MS - 1_000).toISOString()
  claimPendingEdit(db, claimedRow({ jobId: startingJobId(PROPOSAL_ID), phase: "starting", createdAt }))
  const gate = gateFor({ repo, db })

  const reconciled = await gate.reconcilePending()
  assert.deepEqual(reconciled.cleared, [startingJobId(PROPOSAL_ID)])
  assert.deepEqual(listPendingEdits(db), [])
  assert.equal(await gitBranchExists(repo, BRANCH), false, "the abandoned branch is removed")
})

test("reconcilePending leaves a fresh starting placeholder alone for another process", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["branch", BRANCH, "main"])
  claimPendingEdit(db, claimedRow({ jobId: startingJobId(PROPOSAL_ID), phase: "starting" }))
  const gate = gateFor({ repo, db })

  const reconciled = await gate.reconcilePending()
  assert.deepEqual(reconciled.skipped, [startingJobId(PROPOSAL_ID)], "a placeholder younger than the grace window is not evidence of a crash")
  assert.equal(listPendingEdits(db).length, 1, "the row survives")
  assert.equal(await gitBranchExists(repo, BRANCH), true, "the branch survives")
})

test("an old proposals table gains verified_head_sha and keeps its rows", async () => {
  const home = await scratch("ctrl-phase-legacy-proposals-")
  const file = memoryDbPath(home)
  const first = openMemoryDb(file)
  first.exec("ALTER TABLE proposals DROP COLUMN verified_head_sha")
  first
    .prepare("INSERT INTO proposals(id, branch, base, task, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(PROPOSAL_ID, BRANCH, "main", "old task", "open", NOW.toISOString())
  assert.equal(tableColumns(first, "proposals").includes("verified_head_sha"), false)
  first.close()

  const second = openMemoryDb(file)
  dbs.push(second)
  assert.ok(tableColumns(second, "proposals").includes("verified_head_sha"), "the migration adds the column")
  assert.equal(getProposal(second, PROPOSAL_ID)?.task, "old task", "the legacy row survives")
  assert.equal(getProposal(second, PROPOSAL_ID)?.verifiedHeadSha, undefined, "a legacy row has no invented head")
  createProposal(second, {
    id: "20261121-160000",
    branch: "self/20261121-160000",
    base: "main",
    task: "new task",
    status: "open",
    verifiedHeadSha: "abc123",
  })
  assert.equal(getProposal(second, "20261121-160000")?.verifiedHeadSha, "abc123", "a new proposal can store its head")
})

test("replaying a settle for a landed proposal updates it instead of throwing the proposal away", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = gateFor({ repo, db })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "answer.txt"), "42\n", "utf8")
  const first = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.equal(first?.status, "open")

  claimPendingEdit(db, claimedRow({ jobId: started.jobId ?? "" }))
  const replayed = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.equal(replayed?.id, first?.id, "the replay lands on the same proposal")
  assert.equal(replayed?.status, "open", "a replayed settle never downgrades a green proposal")
  assert.equal(replayed?.reason, "green")
  assert.deepEqual(listPendingEdits(db), [])
})

test("a recorded proposal links itself into the focus evidence", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-phase-focus-")
  const jobId = "20261121T155859Z-link01"
  await mkdir(path.join(home, "jobs", jobId), { recursive: true })
  upsertFocus(db, { id: "foc-linked", text: "修 issue #4", state: "doing", evidence: ["started"] })
  writeJobMeta(home, {
    id: jobId,
    task: "add the answer file",
    cwd: repo,
    model: "m",
    thinking: "low",
    startedAt: NOW.toISOString(),
    pid: 1,
    focusId: "foc-linked",
  })
  const gate = gateFor({ repo, db, home, runner: runner(() => ({ ok: true, output: "started", id: jobId })) })
  const started = await gate.start("add the answer file", { focusId: "foc-linked" })
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "answer.txt"), "42\n", "utf8")
  const proposal = await gate.handleExit({ id: jobId, code: 0 })
  assert.equal(proposal?.status, "open")
  assert.equal(proposal?.focusId, "foc-linked")

  const item = getFocus(db, "foc-linked")
  assert.ok(item, "the focus survives")
  const linked = (item.evidence ?? []).some(
    (entry) => typeof entry === "object" && entry.kind === "proposal" && entry.id === proposal?.id,
  )
  assert.equal(linked, true, `the evidence names the proposal: ${JSON.stringify(item.evidence)}`)
  assert.equal(readJobMeta(home, jobId)?.focusId, "foc-linked")
})

test("reconcilePending recovers a row left in settling phase after a crash during verify", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = gateFor({ repo, db })
  const started = await gate.start("crash during settling")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "settled.txt"), "recovered\n", "utf8")
  setPendingEditPhase(db, started.jobId ?? "", "settling")
  assert.equal(getPendingEdit(db, started.jobId ?? "")?.phase, "settling")

  const restarted = gateFor({ repo, db })
  const reconciled = await restarted.reconcilePending()
  assert.deepEqual(reconciled.settled, [started.jobId])
  assert.deepEqual(listPendingEdits(db), [])
  const proposal = getProposal(db, PROPOSAL_ID)
  assert.equal(proposal?.status, "open")
  assert.equal(proposal?.reason, "green")
  assert.equal((await mustGit(repo, ["show", `${BRANCH}:settled.txt`])).trim(), "recovered")

  const secondBoot = gateFor({ repo, db })
  assert.deepEqual(await secondBoot.reconcilePending(), { settled: [], cleared: [], skipped: [] })
})

test("autoApply syncs the linked focus after merging", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const root = await scratch("ctrl-phase-auto-focus-")
  const home = path.join(root, "agents", "scout")
  const jobId = "20261121T155859Z-auto01"
  await mkdir(path.join(home, "jobs", jobId), { recursive: true })
  await writeFile(path.join(home, "jobs", jobId, "out.log"), "done\n", "utf8")
  await writeFile(path.join(root, "config.json"), JSON.stringify({ autoApply: true }), "utf8")
  upsertFocus(db, { id: "foc-auto-ui", text: "ui polish", state: "doing" })
  writeJobMeta(home, {
    id: jobId,
    task: "ui polish",
    cwd: repo,
    model: "m",
    thinking: "low",
    startedAt: NOW.toISOString(),
    exitedAt: NOW.toISOString(),
    code: 0,
    signal: null,
    pid: 0,
    focusId: "foc-auto-ui",
  })
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: runner(() => ({ ok: true, output: "started", id: jobId })),
    db,
    agentHome: home,
    verifyCommands: ["true", "true", "true", "true"],
    verifyWaitMs: 0,
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
    experience: async () => ({ ok: true }),
  })
  const started = await gate.start("ui polish", { focusId: "foc-auto-ui" })
  assert.equal(started.ok, true, started.output)
  await mkdir(path.join(repo, "src", "web", "public"), { recursive: true })
  await writeFile(path.join(repo, "src", "web", "public", "style.css"), "body { color: #111; }\n", "utf8")
  const proposal = await gate.handleExit({ id: jobId, code: 0 })
  assert.equal(proposal?.status, "applied")
  assert.equal(proposal?.reason, "auto_applied")
  const synced = getFocus(db, "foc-auto-ui")
  assert.equal(synced?.state, "review", "autoApply advances the linked focus via syncFocusOnApplied")
  const hasProposalEvidence = (synced?.evidence ?? []).some(
    (entry) => typeof entry === "object" && entry.kind === "proposal" && entry.id === proposal?.id,
  )
  assert.equal(hasProposalEvidence, true)
})
