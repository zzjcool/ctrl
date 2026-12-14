import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { newJobId, listJobs, writeJobMeta } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { readGitHygiene } from "../../src/server/diagnostics.ts"
import { WORKTREE_RECYCLE_FAST_GRACE_MS, WORKTREE_RECYCLE_GRACE_MS, agentScratchRoots, readWorktreeGcAudit, recycleSettledWorktrees, runScheduledWorktreeGc } from "../../src/server/worktree-gc.ts"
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

function settledJob(home: string, worktree: string, branch: string, repo: string, exitedAt: Date, focusId?: string, pid = process.pid): string {
  const id = newJobId(exitedAt)
  writeJobMeta(home, {
    id,
    task: "the job that rented this checkout already exited",
    cwd: worktree,
    model: "test",
    thinking: "off",
    startedAt: exitedAt.toISOString(),
    exitedAt: exitedAt.toISOString(),
    code: 0,
    pid,
    worktree,
    branch,
    repoRoot: repo,
    ...(focusId === undefined ? {} : { focusId }),
  })
  return id
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  const pid = child.pid ?? 0
  await new Promise<void>((done) => child.once("exit", () => done()))
  return pid
}

function loseGitMetadata(dir: string): void {
  rmSync(path.join(dir, ".git"), { force: true })
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue
    rmSync(path.join(dir, name), { recursive: true, force: true })
  }
  mkdirSync(path.join(dir, ".pi-subagents"), { recursive: true })
  writeFileSync(path.join(dir, ".audit-cwd"), `${dir}\n`)
}

function runningJob(home: string, worktree: string, branch: string, repo: string): string {
  const id = newJobId(NOW)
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

test("a settled job's leftover directory with no git metadata is removed and the audit names the job", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-stump-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-stump", "stump.txt")
  const jobId = settledJob(home, dir, "delegate/gcr-stump", repo, new Date(NOW.getTime() - AGE_MS))
  loseGitMetadata(dir)

  const warnings: string[] = []
  const swept = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    warn: (message) => warnings.push(message),
  })
  assert.deepEqual(swept.stumps, [dir], "the leftover directory is removed")
  assert.equal(existsSync(dir), false, "nothing of the leftover directory survives")
  assert.deepEqual(swept.recycled, [], "a leftover directory is not a checkout removal")
  const audit = readWorktreeGcAudit(db)
  assert.deepEqual(audit?.removals, [{ path: dir, branch: "delegate/gcr-stump", jobId, action: "stump" }])
  assert.equal(
    warnings.filter((line) => line.includes(`leftover directory of job ${jobId}`)).length,
    2,
    "the log says so before and after the removal",
  )
})

test("a leftover directory that still holds something this sweep cannot account for is kept", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-stump-content-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-stump-content", "stump.txt")
  settledJob(home, dir, "delegate/gcr-stump-content", repo, new Date(NOW.getTime() - AGE_MS))
  loseGitMetadata(dir)
  writeFileSync(path.join(dir, "notes.md"), "someone left real work here\n")

  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(direct.stumps, [])
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "stump-content"]])
  assert.equal(existsSync(path.join(dir, "notes.md")), true, "content the sweep cannot account for keeps the directory")
})

test("a leftover directory holding only a ctrl cwd marker is removed", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-stump-marker-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-stump-marker", "stump.txt")
  const jobId = settledJob(home, dir, "delegate/gcr-stump-marker", repo, new Date(NOW.getTime() - AGE_MS))
  loseGitMetadata(dir)
  rmSync(path.join(dir, ".audit-cwd"), { force: true })
  rmSync(path.join(dir, ".pi-subagents"), { recursive: true, force: true })
  writeFileSync(path.join(dir, ".session-cwd-recovery"), "recreated empty cwd; report-only task, no repo writes\n")
  writeFileSync(path.join(dir, ".keep-cwd"), "cwd restored after the checkout was pruned mid-session\n")

  const swept = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    warn: () => {},
  })
  assert.deepEqual(swept.stumps, [dir], "a directory holding only ctrl's own cwd markers is reclaimed")
  assert.equal(existsSync(dir), false)
  const audit = readWorktreeGcAudit(db)
  assert.deepEqual(audit?.removals, [{ path: dir, branch: "delegate/gcr-stump-marker", jobId, action: "stump" }])
})

test("a leftover directory holding an ignored secret is kept", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-stump-env-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-stump-env", "stump.txt")
  settledJob(home, dir, "delegate/gcr-stump-env", repo, new Date(NOW.getTime() - AGE_MS))
  loseGitMetadata(dir)
  writeFileSync(path.join(dir, ".env"), "TOKEN=do-not-delete\n")

  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(direct.stumps, [], "a dot-entry that is not one of ctrl's markers is not a licence to delete")
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "stump-content"]])
  assert.equal(existsSync(path.join(dir, ".env")), true)
})

test("a running job's leftover directory is never touched", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-stump-run-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-stump-run", "stump.txt")
  runningJob(home, dir, "delegate/gcr-stump-run", repo)
  loseGitMetadata(dir)

  const swept = await runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  assert.deepEqual(swept.stumps, [])
  assert.equal(existsSync(path.join(dir, ".audit-cwd")), true, "a live job keeps even its leftover directory")
})

test("a registered checkout outside every job is not recycled", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-gcr-unowned-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-unowned", "unowned.txt")
  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: [],
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(direct.recycled, [], "no job record means no claim on the checkout")
  assert.equal(existsSync(path.join(dir, "unowned.txt")), true)
})

test("a clean settled checkout is recycled after the short grace once its pid is gone", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-fast-home-")
  const gone = new Date(NOW.getTime() - WORKTREE_RECYCLE_FAST_GRACE_MS - 60_000)
  const dead = await deadPid()
  const deadTree = await jobTree(repo, home, "delegate/gcr-dead", "dead.txt")
  settledJob(home, deadTree, "delegate/gcr-dead", repo, gone, undefined, dead)
  const liveTree = await jobTree(repo, home, "delegate/gcr-live-pid", "live.txt")
  settledJob(home, liveTree, "delegate/gcr-live-pid", repo, gone)

  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(direct.recycled, [deadTree], "a dead pid no longer needs the fifteen-minute grace")
  assert.equal(existsSync(deadTree), false)
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[liveTree, "fresh"]])
  assert.equal(existsSync(path.join(liveTree, "live.txt")), true, "a live pid keeps the long grace")
  assert.equal(await gitBranchExists(repo, "delegate/gcr-dead"), true, "the unmerged branch keeps the work")
})

test("a settled checkout held as a process cwd is kept", { skip: process.platform !== "linux" }, async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-gcr-cwd-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-cwd", "cwd.txt")
  settledJob(home, dir, "delegate/gcr-cwd", repo, new Date(NOW.getTime() - AGE_MS))
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir, stdio: "ignore" })
  try {
    await new Promise<void>((done) => child.once("spawn", () => done()))
    const direct = await recycleSettledWorktrees({
      repoRoot: repo,
      roots: agentScratchRoots(home),
      jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
      baseBranch: "main",
      now: NOW,
    })
    assert.deepEqual(direct.recycled, [], "a process working inside the checkout pins it")
    assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "cwd-held"]])
    assert.equal(existsSync(path.join(dir, "cwd.txt")), true)
  } finally {
    child.kill("SIGKILL")
  }
})

test("a settled checkout with ignored leftovers is kept instead of silently losing them", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-gcr-ignored-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-ignored", "ignored.txt")
  settledJob(home, dir, "delegate/gcr-ignored", repo, new Date(NOW.getTime() - AGE_MS))
  writeFileSync(path.join(dir, ".gitignore"), "secrets/\n")
  await mustGit(dir, ["add", ".gitignore"])
  await mustGit(dir, ["commit", "-q", "-m", "ignore the secrets"])
  mkdirSync(path.join(dir, "secrets"), { recursive: true })
  writeFileSync(path.join(dir, "secrets", "token.txt"), "not for a branch\n")

  const warnings: string[] = []
  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
    warn: (message) => warnings.push(message),
  })
  assert.deepEqual(direct.recycled, [])
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "ignored-leftovers"]])
  assert.equal(existsSync(path.join(dir, "secrets", "token.txt")), true)
  assert.equal(
    warnings.some((line) => line.includes("ignored leftovers") && line.includes("secrets/")),
    true,
    warnings.join(" | "),
  )
})

test("an ignored .env keeps the checkout, because a secret must never be dropped or committed", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-gcr-env-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-env", "env.txt")
  settledJob(home, dir, "delegate/gcr-env", repo, new Date(NOW.getTime() - AGE_MS))
  writeFileSync(path.join(dir, ".gitignore"), ".env\n")
  await mustGit(dir, ["add", ".gitignore"])
  await mustGit(dir, ["commit", "-q", "-m", "ignore the env file"])
  writeFileSync(path.join(dir, ".env"), "TOKEN=only-copy\n")

  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(direct.recycled, [])
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "ignored-leftovers"]])
  assert.equal(existsSync(path.join(dir, ".env")), true)
})

test("a settled checkout holding only ignored preview artefacts is recycled", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gcr-previews-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-previews", "previews.txt")
  settledJob(home, dir, "delegate/gcr-previews", repo, new Date(NOW.getTime() - AGE_MS))
  writeFileSync(path.join(dir, ".gitignore"), ".previews/\n")
  await mustGit(dir, ["add", ".gitignore"])
  await mustGit(dir, ["commit", "-q", "-m", "ignore the preview artefacts"])
  mkdirSync(path.join(dir, ".previews"), { recursive: true })
  writeFileSync(path.join(dir, ".previews", "page.html"), "<html>regenerated on demand</html>\n")

  const warnings: string[] = []
  const swept = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    warn: (message) => warnings.push(message),
  })
  assert.deepEqual(swept.recycled, [dir], "a regenerable ignored preview directory must not pin the checkout forever")
  assert.equal(existsSync(dir), false)
  assert.equal(warnings.some((line) => line.includes("ignored leftovers")), false, warnings.join(" | "))
  assert.equal(await gitBranchExists(repo, "delegate/gcr-previews"), true, "the unmerged branch keeps the work")
})

test("preview artefacts do not excuse a second ignored entry the sweep cannot account for", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-gcr-previews-secret-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-previews-secret", "previews.txt")
  settledJob(home, dir, "delegate/gcr-previews-secret", repo, new Date(NOW.getTime() - AGE_MS))
  writeFileSync(path.join(dir, ".gitignore"), ".previews/\nsecrets/\n")
  await mustGit(dir, ["add", ".gitignore"])
  await mustGit(dir, ["commit", "-q", "-m", "ignore the artefacts and the secrets"])
  mkdirSync(path.join(dir, ".previews"), { recursive: true })
  writeFileSync(path.join(dir, ".previews", "page.html"), "<html>regenerated on demand</html>\n")
  mkdirSync(path.join(dir, "secrets"), { recursive: true })
  writeFileSync(path.join(dir, "secrets", "token.txt"), "not for a branch\n")

  const warnings: string[] = []
  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
    warn: (message) => warnings.push(message),
  })
  assert.deepEqual(direct.recycled, [])
  assert.deepEqual(direct.skipped.map((skip) => [skip.path, skip.reason]), [[dir, "ignored-leftovers"]])
  assert.equal(existsSync(path.join(dir, "secrets", "token.txt")), true)
  assert.equal(warnings.some((line) => line.includes("secrets/")), true, warnings.join(" | "))
  assert.equal(warnings.some((line) => line.includes(".previews")), false, warnings.join(" | "))
})

test("a leftover directory holding only ignored preview artefacts is removed", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-gcr-stump-previews-home-")
  const dir = await jobTree(repo, home, "delegate/gcr-stump-previews", "stump.txt")
  settledJob(home, dir, "delegate/gcr-stump-previews", repo, new Date(NOW.getTime() - AGE_MS))
  loseGitMetadata(dir)
  mkdirSync(path.join(dir, ".previews"), { recursive: true })
  writeFileSync(path.join(dir, ".previews", "page.html"), "<html>regenerated on demand</html>\n")

  const direct = await recycleSettledWorktrees({
    repoRoot: repo,
    roots: agentScratchRoots(home),
    jobs: listJobs(home, { limit: 0, now: NOW.getTime() }),
    baseBranch: "main",
    now: NOW,
  })
  assert.deepEqual(direct.stumps, [dir], "the regenerable preview directory survives the git metadata loss")
  assert.equal(existsSync(dir), false)
})
