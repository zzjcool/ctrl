import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { updateJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { getPendingEdit } from "../../src/memory/pending-edits.ts"
import { listProposals } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranchExists, gitWorktreeForBranch } from "../../src/selfedit/git.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {

    }
  }
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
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

test("busy reclaims a slot whose job already exited", async () => {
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
    startedAt: new Date().toISOString(),
    pid: 0,
  })
  updateJobMeta(home, jobId, { exitedAt: new Date().toISOString(), code: 0, signal: null })

  assert.equal(gate.busy, false, "the exited job no longer holds the slot")
  assert.equal(gate.claims(jobId), false, "the pending row is released too")
  assert.equal(getPendingEdit(db, jobId), undefined)

  const deadline = Date.now() + 5_000
  while ((await gitBranchExists(repo, branch)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(await gitBranchExists(repo, branch), false, "the abandoned branch is cleaned up")

  const again = await gate.start("the next task")
  assert.equal(again.ok, true, again.output)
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
