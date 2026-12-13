import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { newJobId, listJobs, writeJobMeta } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { readGitHygiene } from "../../src/server/diagnostics.ts"
import { WORKTREE_RECYCLE_GRACE_MS, agentScratchRoots, recycleSettledWorktrees, runScheduledWorktreeGc } from "../../src/server/worktree-gc.ts"
import { git, gitBranchExists } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const NOW = new Date(2026, 11, 1, 6, 40, 0)

const AGE_MS = WORKTREE_RECYCLE_GRACE_MS + 60_000

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) {
    try {
      await rmTree(dir)
    } catch {}
  }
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
  const repo = await scratch("ctrl-gcr-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "gcr@example.com"])
  await mustGit(repo, ["config", "user.name", "gcr"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# gcr\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-gcr-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

async function settleBranch(repo: string, branch: string, file: string): Promise<void> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, file), `${branch}\n`, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
}

async function jobTree(repo: string, home: string, branch: string, file: string): Promise<string> {
  const dir = path.join(home, "worktrees", branch.replace(/^delegate\//, ""))
  await settleBranch(repo, branch, file)
  await mustGit(repo, ["worktree", "add", "-q", dir, branch])
  return dir
}

function settledJob(home: string, worktree: string, branch: string, repo: string, exitedAt: Date, focusId?: string): string {
  const id = newJobId(exitedAt, "gcrfin")
  writeJobMeta(home, {
    id,
    task: "the job that rented this checkout already exited",
    cwd: worktree,
    model: "test",
    thinking: "off",
    startedAt: exitedAt.toISOString(),
    exitedAt: exitedAt.toISOString(),
    code: 0,
    pid: process.pid,
    worktree,
    branch,
    repoRoot: repo,
    ...(focusId === undefined ? {} : { focusId }),
  })
  return id
}

function runningJob(home: string, worktree: string, branch: string, repo: string): string {
  const id = newJobId(NOW, "gcrrun")
  writeJobMeta(home, {
    id,
    task: "the job is still holding its checkout",
    cwd: worktree,
    model: "test",
    thinking: "off",
    startedAt: NOW.toISOString(),
    pid: process.pid,
    worktree,
    branch,
    repoRoot: repo,
  })
  return id
}

test("the scheduled sweep recycles a settled checkout whose branch never landed", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-unmerged", "unmerged.txt")
  settledJob(home, dir, "delegate/gcr-unmerged", repo, new Date(NOW.getTime() - AGE_MS))

  const before = await readGitHygiene(db, repo)
  assert.equal(before.worktrees, 1, "the checkout counts against the hygiene metric before the sweep")

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  assert.equal(swept.ran, true)
  assert.deepEqual(swept.recycled, [dir], "the settled checkout is recycled")
  assert.deepEqual(swept.reclaimed, [], "an unmerged branch is never swept as a merged one")
  assert.equal(existsSync(dir), false, "the checkout directory is gone")
  assert.equal(await gitBranchExists(repo, "delegate/gcr-unmerged"), true, "the branch keeps the work")
  const subject = (await git(repo, ["log", "-1", "--format=%s", "delegate/gcr-unmerged"])).stdout.trim()
  assert.equal(subject, "edit delegate/gcr-unmerged")
  assert.equal((await readGitHygiene(db, repo)).worktrees, 0, "the metric comes back down")
})

test("leftovers inside a settled checkout become one wip commit before the checkout is recycled", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-dirty-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-dirty", "dirty.txt")
  const jobId = settledJob(home, dir, "delegate/gcr-dirty", repo, new Date(NOW.getTime() - AGE_MS))
  await writeFile(path.join(dir, "dirty.txt"), "edited but never committed\n", "utf8")
  await writeFile(path.join(dir, "only-copy.txt"), "the only copy\n", "utf8")

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  assert.deepEqual(swept.preserved, [dir], "the dirty checkout is preserved before the removal")
  assert.deepEqual(swept.recycled, [dir])
  assert.equal(existsSync(dir), false)
  assert.equal(await gitBranchExists(repo, "delegate/gcr-dirty"), true)
  const subject = (await git(repo, ["log", "-1", "--format=%s", "delegate/gcr-dirty"])).stdout.trim()
  assert.equal(subject, `wip: preserve leftover worktree ${jobId} before reclamation`)
  assert.equal((await git(repo, ["show", "delegate/gcr-dirty:only-copy.txt"])).stdout, "the only copy\n")
  assert.equal((await git(repo, ["show", "delegate/gcr-dirty:dirty.txt"])).stdout, "edited but never committed\n")
})

test("a settled checkout whose focus is still live is left alone", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-live-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-live", "live.txt")
  const focus = upsertFocus(db, { text: "review the landed work", state: "review", now: NOW })
  settledJob(home, dir, "delegate/gcr-live", repo, new Date(NOW.getTime() - AGE_MS), focus.id)

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  assert.deepEqual(swept.recycled, [], "the checkout of live work is not recycled")
  assert.equal(existsSync(path.join(dir, "live.txt")), true, "the checkout of live work stays where it is")
  assert.equal(await gitBranchExists(repo, "delegate/gcr-live"), true)

  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    protectedBranches: ["delegate/gcr-live"],
    now: NOW,
  })
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "protected"]])
  assert.equal(existsSync(path.join(dir, "live.txt")), true)
})

test("a job that settled inside the grace period keeps its checkout", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-fresh-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-fresh", "fresh.txt")
  settledJob(home, dir, "delegate/gcr-fresh", repo, NOW)

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  assert.deepEqual(swept.recycled, [])
  assert.equal(existsSync(path.join(dir, "fresh.txt")), true)

  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "fresh"]])
  assert.equal(existsSync(path.join(dir, "fresh.txt")), true)
})

test("a settled checkout without a branch is left alone, so a wip commit cannot strand", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-detached-home-")
  const dir = path.join(home, "worktrees", "gcr-detached")
  await settleBranch(repo, "delegate/gcr-detached", "detached.txt")
  await mustGit(repo, ["worktree", "add", "-q", "--detach", dir, "delegate/gcr-detached"])
  settledJob(home, dir, "delegate/gcr-detached", repo, new Date(NOW.getTime() - AGE_MS))
  await writeFile(path.join(dir, "detached.txt"), "edited on a detached head\n", "utf8")

  const result = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(result.recycled, [])
  assert.deepEqual(result.preserved, [])
  assert.deepEqual(result.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "detached"]])
  assert.equal(existsSync(path.join(dir, "detached.txt")), true)
})

test("a running job keeps its checkout even when the branch is old and unmerged", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-busy-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-busy", "busy.txt")
  runningJob(home, dir, "delegate/gcr-busy", repo)

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  assert.deepEqual(swept.recycled, [])
  assert.deepEqual(swept.preserved, [])
  assert.equal(existsSync(path.join(dir, "busy.txt")), true, "a live job keeps its checkout")
  assert.equal(await gitBranchExists(repo, "delegate/gcr-busy"), true)
})

test("a settled checkout outside the agent scratch roots is never recycled", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-outside-home-")
  const outside = await scratch("ctrl-gcr-outside-")
  await settleBranch(repo, "delegate/gcr-outside", "outside.txt")
  await mustGit(repo, ["worktree", "add", "-q", path.join(outside, "tree"), "delegate/gcr-outside"])
  const dir = path.join(outside, "tree")
  settledJob(home, dir, "delegate/gcr-outside", repo, new Date(NOW.getTime() - AGE_MS))

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  assert.deepEqual(swept.recycled, [])
  assert.equal(existsSync(path.join(dir, "outside.txt")), true, "a checkout outside the agent scratch roots stays")
  assert.equal(await gitBranchExists(repo, "delegate/gcr-outside"), true)
})

test("a merged checkout still has its branch deleted, not merely recycled", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-merged-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-merged", "merged.txt")
  await mustGit(repo, ["merge", "-q", "--no-ff", "delegate/gcr-merged", "-m", "merge delegate/gcr-merged"])
  settledJob(home, dir, "delegate/gcr-merged", repo, new Date(NOW.getTime() - AGE_MS))

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW, graceMs: 0 })
  assert.deepEqual(swept.reclaimed, [dir], "the merged checkout is reclaimed by the sweep, once the ten-minute new-tree grace is off")
  assert.deepEqual(swept.deleted, ["delegate/gcr-merged"])
  assert.deepEqual(swept.recycled, [], "the recycle step has nothing left to do")
  assert.equal(await gitBranchExists(repo, "delegate/gcr-merged"), false)
})
