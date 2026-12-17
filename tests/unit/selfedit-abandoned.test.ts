import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { updateJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { getPendingEdit, setPendingEditPhase } from "../../src/memory/pending-edits.ts"
import { getProposal, listProposals } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranchExists, gitWorktreeForBranch } from "../../src/selfedit/git.ts"
import { resetSettings, setSettings } from "../../src/settings/settings.ts"
import { rmTree } from "../support/scratch.ts"
import { fakeLauncher } from "./jobs-runner-harness.ts"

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
  const repo = await scratch("ctrl-abandoned-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "abandoned@example.com"])
  await mustGit(repo, ["config", "user.name", "abandoned"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# abandoned\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const db = openMemoryDb(memoryDbPath(await scratch("ctrl-abandoned-db-")))
  dbs.push(db)
  return db
}

function clock(start: Date): () => Date {
  let step = 0
  return () => {
    const now = new Date(start.getTime() + step * 1_000)
    step += 1
    return now
  }
}

function fakeRunner(): SelfEditRunner {
  let counter = 0
  return {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `20261130T0649${String(48 + counter)}Z-abc${String(counter).padStart(3, "0")}` }
    },
  }
}

function makeGate(opts: {
  repo: string
  db: DatabaseSync
  home: string
  worktree: boolean
  verifyCommands: string[]
}): SelfEditGate {
  return new SelfEditGate({
    repoRoot: opts.repo,
    runner: fakeRunner(),
    db: opts.db,
    agentHome: opts.home,
    verifyCommands: opts.verifyCommands,
    verifyTimeoutMs: 30_000,
    worktree: opts.worktree,
    now: clock(new Date(2026, 10, 30, 6, 49, 48)),
    restart: () => {},
    warn: () => {},
  })
}

test("a self-edit job that never started is dropped without running the slots", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-abandoned-home-")
  const db = await makeDb()
  const sentinel = path.join(await scratch("ctrl-abandoned-verify-"), "verify-ran")
  const gate = makeGate({ repo, db, home, worktree: true, verifyCommands: [`touch '${sentinel}'`] })

  const started = await gate.start("do the abandoned thing")
  assert.equal(started.ok, true, started.output)
  const jobId = started.jobId as string
  const branch = started.branch as string
  assert.notEqual(await gitWorktreeForBranch(repo, branch), undefined, "the worker got a worktree")
  assert.equal(gate.busy, true)

  writeJobMeta(home, {
    id: jobId,
    task: "do the abandoned thing",
    cwd: started.worktree ?? repo,
    model: "test-model",
    thinking: "max",
    pid: 0,
    queuedAt: Date.now(),
  })
  updateJobMeta(home, jobId, {
    exitedAt: new Date().toISOString(),
    code: null,
    signal: "SIGTERM",
    startedAt: undefined,
  })

  const proposal = await gate.handleExit({ id: jobId, code: null, signal: "SIGTERM" })
  assert.equal(proposal, undefined, "a job that never ran produces no proposal")
  assert.equal(gate.busy, false, "the gate is unlocked again")
  assert.equal(getPendingEdit(db, jobId), undefined, "the pending row is released")
  assert.equal(await gitBranchExists(repo, branch), false, "the branch is deleted")
  assert.equal(await gitWorktreeForBranch(repo, branch), undefined, "the worktree is removed")
  assert.deepEqual(listProposals(db), [])
  assert.equal(existsSync(sentinel), false, "no verify slot ran")
})

test("busy reports false for an abandoned unstarted job and start reclaims its slot", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-zombie-home-")
  const db = await makeDb()
  const gate = makeGate({ repo, db, home, worktree: false, verifyCommands: ["true"] })

  const started = await gate.start("the zombie task")
  assert.equal(started.ok, true, started.output)
  const jobId = started.jobId as string
  const branch = started.branch as string
  assert.equal(gate.busy, true)

  writeJobMeta(home, {
    id: jobId,
    task: "the zombie task",
    cwd: repo,
    model: "test-model",
    thinking: "max",
    queuedAt: Date.now(),
    pid: 0,
  })
  updateJobMeta(home, jobId, { exitedAt: new Date().toISOString(), code: null, signal: "SIGTERM", startedAt: undefined })

  assert.equal(gate.busy, false, "the abandoned queued job no longer holds the slot")
  assert.equal(await gitBranchExists(repo, branch), true, "reading busy does not run side-effecting git deletes")

  const again = await gate.start("the next task")
  assert.equal(again.ok, true, again.output)
  assert.equal(gate.claims(jobId), false, "the pending row is released by start reclaim")
  assert.equal(getPendingEdit(db, jobId), undefined)
  assert.equal(await gitBranchExists(repo, branch), false, "the abandoned branch is cleaned up before the next start")
})

test("busy does not destroy a started job that exited before settling", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-started-home-")
  const db = await makeDb()
  const gate = makeGate({ repo, db, home, worktree: false, verifyCommands: ["true"] })

  const started = await gate.start("the started task")
  assert.equal(started.ok, true, started.output)
  const jobId = started.jobId as string
  const branch = started.branch as string

  writeJobMeta(home, {
    id: jobId,
    task: "the started task",
    cwd: repo,
    model: "test-model",
    thinking: "max",
    startedAt: new Date().toISOString(),
    pid: 0,
  })
  updateJobMeta(home, jobId, { exitedAt: new Date().toISOString(), code: 0, signal: null })

  assert.equal(gate.busy, true, "a started job awaiting settle still holds the slot")
  assert.equal(await gitBranchExists(repo, branch), true, "the branch with committed work is preserved")
  assert.notEqual(getPendingEdit(db, jobId), undefined, "the pending row is preserved for settle")
})

test("a started self-edit job is never reclaimed while it is settling", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-settling-home-")
  const db = await makeDb()
  const sentinel = path.join(await scratch("ctrl-settling-verify-"), "verify-ran")
  const gate = makeGate({ repo, db, home, worktree: false, verifyCommands: [`touch '${sentinel}'`] })

  const started = await gate.start("the settling task")
  assert.equal(started.ok, true, started.output)
  const jobId = started.jobId as string
  writeJobMeta(home, {
    id: jobId,
    task: "the settling task",
    cwd: repo,
    model: "test-model",
    thinking: "max",
    startedAt: new Date().toISOString(),
    pid: 0,
  })
  const settling = gate.handleExit({ id: jobId, code: 1, signal: null })
  assert.equal(gate.busy, true, "an in-flight settle keeps its slot")
  await settling
  assert.equal(gate.busy, false)
  assert.equal(existsSync(sentinel), true, "the settle ran the verification instead of being reaped")
})

test("a settling row left by a killed job stops holding the slot and is reclaimed without a restart", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-killed-settle-home-")
  const db = await makeDb()
  const gate = makeGate({ repo, db, home, worktree: true, verifyCommands: ["true"] })

  const started = await gate.start("the killed settle task")
  assert.equal(started.ok, true, started.output)
  const jobId = started.jobId as string
  const branch = started.branch as string
  const worktree = started.worktree as string
  const proposalId = branch.slice("self/".length)
  writeJobMeta(home, {
    id: jobId,
    task: "the killed settle task",
    cwd: worktree,
    model: "test-model",
    thinking: "max",
    startedAt: new Date().toISOString(),
    pid: 0,
  })
  await writeFile(path.join(worktree, "kept.txt"), "the work survives\n", "utf8")
  updateJobMeta(home, jobId, { exitedAt: new Date().toISOString(), code: 143, signal: null })
  setPendingEditPhase(db, jobId, "settling")
  assert.equal(getPendingEdit(db, jobId)?.phase, "settling")
  assert.equal(gate.busy, true, "the gate that still holds the job in memory keeps its slot")

  const live = makeGate({ repo, db, home, worktree: true, verifyCommands: ["true"] })
  assert.equal(live.claims(jobId), true, "the disk row still ties the job to the gate")
  assert.equal(live.busy, false, "a settling row with no settle in flight no longer locks the gate")
  assert.equal(live.activeJobId(), undefined)

  const reclaimed = await live.reclaimStale()
  assert.equal(reclaimed, 1, "the settling zombie is reclaimed")
  assert.equal(getPendingEdit(db, jobId), undefined, "the pending row is released without a manual delete")
  assert.equal(live.busy, false)
  const proposal = getProposal(db, proposalId)
  assert.equal(proposal?.status, "open", "the killed settle is replayed instead of thrown away")
  assert.equal(proposal?.reason, "green")
  assert.equal((await mustGit(repo, ["show", `${branch}:kept.txt`])).trim(), "the work survives")
  assert.equal(await gitBranchExists(repo, branch), true, "the branch with the work is kept")
})

test("a live settle is never reclaimed as a settling zombie", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-live-settle-home-")
  const db = await makeDb()
  const gate = makeGate({ repo, db, home, worktree: false, verifyCommands: ["sleep 0.2; true"] })

  const started = await gate.start("the live settle task")
  assert.equal(started.ok, true, started.output)
  const jobId = started.jobId as string
  writeJobMeta(home, {
    id: jobId,
    task: "the live settle task",
    cwd: repo,
    model: "test-model",
    thinking: "max",
    startedAt: new Date().toISOString(),
    pid: 0,
  })
  await writeFile(path.join(repo, "live.txt"), "settling now\n", "utf8")
  updateJobMeta(home, jobId, { exitedAt: new Date().toISOString(), code: 0, signal: null })

  const settling = gate.handleExit({ id: jobId, code: 0 })
  assert.equal(getPendingEdit(db, jobId)?.phase, "settling", "the in-flight settle is on disk as settling")
  assert.equal(gate.busy, true, "an in-flight settle keeps the slot")
  try {
    assert.equal(await gate.reclaimStale(), 0, "the live settle is not treated as a zombie")
    assert.notEqual(getPendingEdit(db, jobId), undefined, "its pending row survives the reclaim")
  } finally {
    const proposal = await settling
    assert.equal(proposal?.status, "open")
    assert.equal(proposal?.reason, "green")
  }
  assert.equal(getPendingEdit(db, jobId), undefined)
  assert.equal(gate.busy, false)
})

test("a settling row whose job is still running is never reclaimed", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-running-settle-home-")
  const db = await makeDb()
  const gate = makeGate({ repo, db, home, worktree: false, verifyCommands: ["true"] })

  const started = await gate.start("the running settle task")
  assert.equal(started.ok, true, started.output)
  const jobId = started.jobId as string
  writeJobMeta(home, {
    id: jobId,
    task: "the running settle task",
    cwd: repo,
    model: "test-model",
    thinking: "max",
    startedAt: new Date().toISOString(),
    pid: 0,
  })
  setPendingEditPhase(db, jobId, "settling")

  const live = makeGate({ repo, db, home, worktree: false, verifyCommands: ["true"] })
  assert.equal(live.busy, true, "a settling row whose job never exited on disk holds the slot")
  assert.equal(await live.reclaimStale(), 0)
  assert.notEqual(getPendingEdit(db, jobId), undefined, "the row of a running job is left alone")
})

test("end-to-end: stopping a queued self_edit via JobRunner unlocks SelfEditGate without verify", async () => {
  const db = await makeDb()
  resetSettings(db)
  upsertFocus(db, { id: "foc-self", text: "queued self edit", state: "doing" })
  setSettings(db, { focusMaxPerFocus: 1, maxQueuedJobs: 4 })
  const repo = await makeRepo()
  const home = await scratch("ctrl-e2e-queued-home-")
  const sentinel = path.join(await scratch("ctrl-e2e-queued-verify-"), "verify-ran")

  let gate!: SelfEditGate
  let handled: Promise<unknown> | undefined
  const runner = new JobRunner({
    agentHome: home,
    model: "test-model",
    thinking: "max",
    onExit: (job) => {
      handled = gate.handleExit(job)
    },
  })
  fakeLauncher().bind(runner)
  gate = new SelfEditGate({
    repoRoot: repo,
    runner,
    db,
    agentHome: home,
    verifyCommands: [`touch '${sentinel}'`, `touch '${sentinel}'`, `touch '${sentinel}'`, `touch '${sentinel}'`],
    verifyTimeoutMs: 30_000,
    worktree: true,
    now: clock(new Date(2026, 10, 30, 7, 30, 0)),
    restart: () => {},
    warn: () => {},
  })

  const filler = runner.delegate({ task: "occupy the single worker slot", focusId: "foc-self" }, repo)
  assert.equal(filler.ok, true, filler.output)
  assert.equal(filler.state, "running")
  try {
    const queued = await gate.start("queued self-edit that will be cancelled", { focusId: "foc-self" })
    assert.equal(queued.ok, true, queued.output)
    const jobId = queued.jobId as string
    const branch = queued.branch as string
    assert.equal(gate.busy, true)
    assert.equal(gate.claims(jobId), true)
    assert.notEqual(await gitWorktreeForBranch(repo, branch), undefined)

    const cancelled = await runner.stop(jobId)
    assert.equal(cancelled.ok, true, cancelled.output)
    assert.ok(handled !== undefined, "cancelQueued fired runner.onExit")
    await handled

    assert.equal(gate.busy, false, "gate is unlocked after queued cancel")
    assert.equal(gate.claims(jobId), false)
    assert.equal(getPendingEdit(db, jobId), undefined)
    assert.equal(await gitBranchExists(repo, branch), false)
    assert.equal(await gitWorktreeForBranch(repo, branch), undefined)
    assert.equal(existsSync(sentinel), false, "none of the 4 verify slots ran")

    const next = await gate.start("subsequent self-edit after cancel")
    assert.equal(next.ok, true, next.output)
    assert.notEqual(next.jobId, jobId)
    if (next.jobId !== undefined) {
      await runner.stop(next.jobId)
      if (handled !== undefined) await handled
    }
  } finally {
    if (filler.id !== undefined) await runner.stop(filler.id)
    resetSettings(undefined)
  }
})
