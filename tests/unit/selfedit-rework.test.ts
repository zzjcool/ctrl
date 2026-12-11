import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { ContinueJobInput, RunnerReply } from "../../src/jobs/runner.ts"
import { jobRecordFromView, syncJobRecord } from "../../src/jobs/records.ts"
import { readJob } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { claimPendingEdit } from "../../src/memory/pending-edits.ts"
import { getProposal } from "../../src/memory/proposals.ts"
import type { Proposal } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { ProposalReviewer, ReviewReworkInput } from "../../src/selfedit/gate.ts"
import { git, gitBranch } from "../../src/selfedit/git.ts"
import { createReviewReworker, reviewReworkMessage } from "../../src/selfedit/rework.ts"
import { dropScratch, makeJob, scratchDir } from "./rework-fixture.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  await dropScratch()
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-selfedit-rework-repo-"))
  scratch.push(dir)
  const repo = path.join(dir, "repo")
  await mkdir(path.join(repo, "src", "jobs"), { recursive: true })
  await mkdir(path.join(repo, "tests", "unit"), { recursive: true })
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "rework@example.com"])
  await mustGit(repo, ["config", "user.name", "rework"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# rework\n", "utf8")
  await writeFile(path.join(repo, "src", "jobs", "tools.ts"), "export const tools = 1\n", "utf8")
  await writeFile(path.join(repo, "tests", "unit", "x.test.ts"), "export const x = 1\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-selfedit-rework-db-"))
  scratch.push(home)
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

interface ContinueCall {
  parentId: string
  message: string
  sessionPath: string
  cwd?: string
}

function fakeRunner(calls: ContinueCall[], reply: () => RunnerReply): { continueJob(input: ContinueJobInput): RunnerReply } {
  return {
    continueJob: (input: ContinueJobInput) => {
      calls.push({
        parentId: input.parent.id,
        message: input.message,
        sessionPath: input.sessionPath,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      })
      return reply()
    },
  }
}

function blockerList() {
  return [
    { severity: "P0" as const, file: "tests/unit/x.test.ts", reason: "an assertion was deleted" },
    { severity: "P1" as const, file: "src/jobs/tools.ts", reason: "the guard is bypassed" },
  ]
}

function proposalOf(patch: Partial<Proposal>): Proposal {
  return {
    id: "20261130-120000",
    branch: "self/20261130-120000",
    base: "main",
    task: "把返工接上 scheduler",
    status: "open",
    createdAt: "2026-11-30T12:00:00.000Z",
    ...patch,
  }
}

test("the reworker continues the proposal job in its pending worktree and names every blocker", async () => {
  const repo = await makeRepo()
  const home = await scratchDir("ctrl-selfedit-rework-home-")
  const worktree = await scratchDir("ctrl-selfedit-rework-wt-", "self-wt")
  const db = await makeDb()
  const prior = await makeJob(home, { focusId: "foc-r", cwd: repo, worktree })
  const next = await makeJob(home, { focusId: "foc-r", cwd: worktree })
  claimPendingEdit(db, {
    jobId: prior,
    proposalId: "20261130-120000",
    branch: "self/20261130-120000",
    base: "main",
    task: "把返工接上 scheduler",
    createdAt: "2026-11-30T12:00:00.000Z",
    worktree,
  })
  const calls: ContinueCall[] = []
  const warnings: string[] = []
  const rework = createReviewReworker({
    agentHome: home,
    runner: fakeRunner(calls, () => ({ ok: true, output: "started", id: next, state: "running" })),
    selfEdit: { repoRoot: repo },
    db,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const result = await rework({
    proposal: proposalOf({ jobId: prior }),
    blockers: blockerList(),
    round: 1,
  })
  assert.deepEqual(result, { ok: true }, "a rework job that exits clean lets the gate re-verify the branch")
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.parentId, prior, "the proposal's own job session is what continues")
  assert.match(calls[0]?.sessionPath ?? "", /session\.jsonl$/u)
  assert.equal(calls[0]?.cwd, worktree, "self_edit_pending.worktree wins over the repo root")
  assert.match(calls[0]?.message ?? "", /返工轮次：第 1 轮/u)
  assert.match(calls[0]?.message ?? "", /1\. \[P0\] tests\/unit\/x\.test\.ts — an assertion was deleted/u)
  assert.match(calls[0]?.message ?? "", /2\. \[P1\] src\/jobs\/tools\.ts — the guard is bypassed/u)
  assert.match(calls[0]?.message ?? "", /在 self\/20261130-120000 这个 branch 上改，别开新提案/u)
  assert.match(warnings.join("\n"), new RegExp(`rework round 1 of 20261130-120000 continues job ${prior} as ${next} in ${worktree}`, "u"))
})

test("a rework job that ends badly is reported as a stopped round", async () => {
  const repo = await makeRepo()
  const home = await scratchDir("ctrl-selfedit-rework-home-")
  const prior = await makeJob(home, { focusId: "foc-r", cwd: repo })
  const next = await makeJob(home, { focusId: "foc-r", cwd: repo, code: 2 })
  const rework = createReviewReworker({
    agentHome: home,
    runner: fakeRunner([], () => ({ ok: true, output: "started", id: next, state: "running" })),
    selfEdit: { repoRoot: repo },
  })
  const result = await rework({ proposal: proposalOf({ jobId: prior }), blockers: blockerList(), round: 2 })
  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", new RegExp(`rework job ${next} of 20261130-120000 ended as failed \\(code 2\\)`, "u"))
})

test("a worktree that is gone stops the round instead of reworking in the main repo", async () => {
  const repo = await makeRepo()
  const home = await scratchDir("ctrl-selfedit-rework-home-")
  const gone = path.join(home, "worktree-that-was-gc'd")
  const prior = await makeJob(home, { focusId: "foc-r", cwd: gone, worktree: gone })
  const calls: ContinueCall[] = []
  const rework = createReviewReworker({
    agentHome: home,
    runner: fakeRunner(calls, () => ({ ok: true, output: "started", id: "never", state: "running" })),
    selfEdit: { repoRoot: repo },
  })
  const result = await rework({ proposal: proposalOf({ jobId: prior }), blockers: blockerList(), round: 1 })
  assert.equal(result.ok, false)
  assert.equal(calls.length, 0, "nothing is dispatched into the live repo")
  assert.match(result.reason ?? "", new RegExp(`the worktree ${gone} of job ${prior} is gone`, "u"))
})

test("no session means no continuation job is started at all", async () => {
  const repo = await makeRepo()
  const home = await scratchDir("ctrl-selfedit-rework-home-")
  const silent = await makeJob(home, { focusId: "foc-r", cwd: repo, session: false })
  const calls: ContinueCall[] = []
  const rework = createReviewReworker({
    agentHome: home,
    runner: fakeRunner(calls, () => ({ ok: true, output: "started", id: "never", state: "running" })),
    selfEdit: { repoRoot: repo },
  })
  const result = await rework({ proposal: proposalOf({ jobId: silent }), blockers: blockerList(), round: 1 })
  assert.equal(result.ok, false)
  assert.equal(calls.length, 0, "nothing is dispatched when there is no session to continue")
  assert.match(result.reason ?? "", new RegExp(`proposal 20261130-120000 has no finished worker session to continue \\(job ${silent}\\)`, "u"))
})

test("a continuation the runner refuses stops the round with its own reason", async () => {
  const repo = await makeRepo()
  const home = await scratchDir("ctrl-selfedit-rework-home-")
  const prior = await makeJob(home, { focusId: "foc-r", cwd: repo })
  const rework = createReviewReworker({
    agentHome: home,
    runner: fakeRunner([], () => ({ ok: false, output: "job has an active continuation already" })),
    selfEdit: { repoRoot: repo },
  })
  const result = await rework({ proposal: proposalOf({ jobId: prior }), blockers: blockerList(), round: 1 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "job has an active continuation already")
})

test("a proposal without a job id falls back to the newest session of its focus", async () => {
  const repo = await makeRepo()
  const home = await scratchDir("ctrl-selfedit-rework-home-")
  const db = await makeDb()
  const older = await makeJob(home, { focusId: "foc-r", cwd: repo, startedAt: "2026-11-30T10:00:00.000Z" })
  const newer = await makeJob(home, { focusId: "foc-r", cwd: repo, startedAt: "2026-11-30T11:00:00.000Z" })
  for (const id of [older, newer]) {
    const view = readJob(home, id)
    assert.ok(view !== undefined)
    syncJobRecord(db, jobRecordFromView(view))
  }
  const next = await makeJob(home, { focusId: "foc-r", cwd: repo })
  const calls: ContinueCall[] = []
  const rework = createReviewReworker({
    agentHome: home,
    runner: fakeRunner(calls, () => ({ ok: true, output: "started", id: next, state: "running" })),
    selfEdit: { repoRoot: repo },
    db,
  })
  const result = await rework({ proposal: proposalOf({ focusId: "foc-r" }), blockers: blockerList(), round: 1 })
  assert.equal(result.ok, true)
  assert.equal(calls[0]?.parentId, newer)
  assert.notEqual(calls[0]?.parentId, older)
})

test("the rework message keeps the round, the branch and the blockers in one place", () => {
  const message = reviewReworkMessage({
    proposal: proposalOf({}),
    blockers: [{ severity: "P0", file: "src/jobs/rework.ts", reason: "续做没接过开关" }],
    round: 2,
  })
  assert.match(message, /第 2 轮/u)
  assert.match(message, /别开新提案/u)
  assert.match(message, /\[P0\] src\/jobs\/rework\.ts — 续做没接过开关/u)
  assert.match(message, /任务原文：把返工接上 scheduler/u)
})

interface ReviewRig {
  gate: SelfEditGate
  repo: string
  db: DatabaseSync
  home: string
  warnings: string[]
  calls: ContinueCall[]
}

const PASS_TEXT = JSON.stringify({ verdict: "PASS", summary: "the diff is clean", blockers: [] })

async function makeRig(): Promise<ReviewRig> {
  const repo = await makeRepo()
  const db = await makeDb()
  const root = await scratchDir("ctrl-selfedit-rework-root-")
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  await writeFile(path.join(root, "config.json"), JSON.stringify({ autoApply: true }), "utf8")
  const warnings: string[] = []
  const calls: ContinueCall[] = []
  const job = await makeJob(home, { focusId: "foc-r", cwd: repo })
  const reworked = await makeJob(home, { focusId: "foc-r", cwd: repo })
  const replies = [[{ ok: false, reason: "the tests were weakened", blockers: blockerList() }], [{ ok: true }]]
  let round = 0
  const reviewer: ProposalReviewer = async () => {
    const step = replies[Math.min(round, replies.length - 1)] ?? []
    round += 1
    return step[0] ?? { ok: true }
  }
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: {
      delegate: () => ({ ok: true, output: "started", id: job }),
    },
    db,
    agentHome: home,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => new Date("2026-11-30T12:00:00Z"),
    restart: () => {},
    warn: (message) => warnings.push(message),
    experience: async () => ({ ok: true }),
    reviewer,
    maxReviewReworkRounds: 1,
    rework: createReviewReworker({
      agentHome: home,
      runner: fakeRunner(calls, () => ({ ok: true, output: "started", id: reworked, state: "running" })),
      selfEdit: { repoRoot: repo },
      db,
      warn: (line) => warnings.push(line),
    }),
  })
  return { gate, repo, db, home, warnings, calls }
}

test("a rework the reviewer demanded is re-verified on the same branch and then merges", async () => {
  const rig = await makeRig()
  const started = await rig.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "export const tools = 2\n", "utf8")
  const applied = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 } as { id: string; code: number })
  assert.ok(applied !== undefined)
  assert.equal(rig.calls.length, 1, "the rework continued the same worker session")
  assert.match(rig.calls[0]?.message ?? "", /别开新提案/u)
  assert.equal(applied.status, "applied", `expected the reworked branch to land, got ${applied.status}`)
  assert.equal(applied.reason, "auto_applied")
  assert.equal(
    (await readFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "utf8")).trim(),
    "export const tools = 2",
  )
  assert.equal(await gitBranch(rig.repo), "main")
  const stored = getProposal(rig.db, applied.id)
  assert.equal(stored?.status, "applied")
  assert.deepEqual(rig.calls.map((call) => call.parentId), [started.jobId], "the proposal's own job is continued")
})

test("the rework hook is wired to a callable that the gate can refuse", async () => {
  const rig = await makeRig()
  const input: ReviewReworkInput = { proposal: proposalOf({ jobId: "20261130T120000Z-none01" }), blockers: blockerList(), round: 1 }
  const result = await (rig.gate as unknown as { rework?: (i: ReviewReworkInput) => Promise<{ ok: boolean }> }).rework?.(input)
  assert.ok(result !== undefined)
  assert.equal(result?.ok, false, "a proposal whose job session is gone cannot be reworked")
})
