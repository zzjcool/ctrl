import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { newJobId, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocusStrict } from "../../src/memory/focus.ts"
import { git, gitBranchExists } from "../../src/selfedit/git.ts"
import { runDailyCheckup } from "../../src/server/diagnostics-checkup.ts"
import {
  DEFAULT_WORKTREE_GC_GRACE_MS,
  WORKTREE_GC_INTERVAL_MS,
  runScheduledWorktreeGc,
  sweepWorktrees,
} from "../../src/server/worktree-gc.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const srcDir = path.join(repoRoot, "src")

const NOW = new Date(2026, 11, 1, 6, 40, 0)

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

async function scratchUnderTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join("/tmp", prefix))
  dirs.push(dir)
  return dir
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-gcs-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "gcs@example.com"])
  await mustGit(repo, ["config", "user.name", "gcs"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# gcs\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-gcs-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

async function mergedBranchWorktree(repo: string, branch: string, file: string): Promise<string> {
  const dir = path.join(await scratchUnderTmp("ctrl-gcs-wt-"), "tree")
  await mergedBranchIn(repo, branch, file, dir)
  return realpathSync(dir)
}

async function besideRepoWorktree(repo: string, branch: string, file: string): Promise<string> {
  const parent = path.dirname(realpathSync(repo))
  const dir = await mkdtemp(path.join(parent, "ctrl-gcs-beside-"))
  dirs.push(dir)
  await mergedBranchIn(repo, branch, file, dir)
  return realpathSync(dir)
}

async function mergedBranchIn(repo: string, branch: string, file: string, dir: string): Promise<void> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, file), `${branch}\n`, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "-q", "--no-ff", branch, "-m", `merge ${branch}`])
  await mustGit(repo, ["worktree", "add", dir, branch])
}

function runningJobMeta(agentHome: string, worktree: string, branch: string, repo: string, now: Date): void {
  const id = newJobId(now, "gcsjob")
  writeJobMeta(agentHome, {
    id,
    task: "hold the worktree while the sweep is due",
    cwd: worktree,
    model: "test",
    thinking: "off",
    startedAt: now.toISOString(),
    pid: process.pid,
    worktree,
    branch,
    repoRoot: repo,
  })
}

function queuedJobMeta(agentHome: string, now: Date, cwd: string = agentHome): void {
  const id = newJobId(now, "gcsque")
  writeJobMeta(agentHome, {
    id,
    task: "queued behind a running job",
    cwd,
    model: "test",
    thinking: "off",
    pid: 0,
    queuedAt: now.getTime(),
  })
}

function queuedWorktreeJobMeta(agentHome: string, worktree: string, branch: string, repo: string, now: Date): void {
  const id = newJobId(now, "gcsqwt")
  writeJobMeta(agentHome, {
    id,
    task: "queued with a worktree already recorded",
    cwd: worktree,
    model: "test",
    thinking: "off",
    pid: 0,
    queuedAt: now.getTime(),
    worktree: worktree,
    branch,
    repoRoot: repo,
  })
}

function unfocusedJobMeta(agentHome: string, worktree: string, branch: string, repo: string, now: Date): string {
  const id = newJobId(now, "gcsfoj")
  writeJobMeta(agentHome, {
    id,
    task: "a job that no focus points at",
    cwd: worktree,
    model: "test",
    thinking: "off",
    startedAt: now.toISOString(),
    exitedAt: now.toISOString(),
    code: 0,
    pid: process.pid,
    worktree: worktree,
    branch,
    repoRoot: repo,
  })
  return id
}

function focusJobMeta(
  agentHome: string,
  worktree: string,
  branch: string,
  repo: string,
  now: Date,
  focusId: string,
): void {
  const id = newJobId(now)
  writeJobMeta(agentHome, {
    id,
    task: "a finished job whose focus is not settled yet",
    cwd: worktree,
    model: "test",
    thinking: "off",
    startedAt: now.toISOString(),
    exitedAt: now.toISOString(),
    code: 0,
    pid: process.pid,
    focusId,
    worktree: worktree,
    branch,
    repoRoot: repo,
  })
}

function seedFocus(db: DatabaseSync, id: string, state: string): void {
  upsertFocusStrict(db, {
    id,
    text: `焦点 ${id}`,
    state: state as "open",
    ...(state === "blocked" ? { blockedBy: [{ kind: "user" as const, note: "等用户拍板" }] } : {}),
    accept: "面板能用",
    evidence: ["做到一半"],
    why: "在等人",
  })
}

function finishedJobMeta(agentHome: string, worktree: string, branch: string, repo: string, now: Date): string {
  const id = newJobId(now, "gcsfin")
  writeJobMeta(agentHome, {
    id,
    task: "the job that owned this worktree already exited",
    cwd: worktree,
    model: "test",
    thinking: "off",
    startedAt: now.toISOString(),
    exitedAt: now.toISOString(),
    code: 0,
    pid: process.pid,
    worktree,
    branch,
    repoRoot: repo,
  })
  return id
}

function listTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listTsFiles(full, out)
    else if (entry.isFile() && full.endsWith(".ts")) out.push(full)
  }
  return out
}

function callSites(name: string): string[] {
  const needle = `await ${name}(`
  const found: string[] = []
  for (const file of listTsFiles(srcDir)) {
    if (readFileSync(file, "utf8").includes(needle)) found.push(path.relative(repoRoot, file))
  }
  return found.sort()
}

test("the worktree sweep has a production caller and the branch gc uses the same sweep", () => {
  assert.deepEqual(
    callSites("runScheduledWorktreeGc"),
    ["src/server/diagnostics-checkup.ts"],
    "the scheduled sweep must be awaited from the checkup, not only from tests",
  )
  assert.deepEqual(
    callSites("sweepWorktrees"),
    ["src/selfedit/gate.ts", "src/server/worktree-gc.ts"],
    "gcBranches must sweep through the shared implementation",
  )
})

test("the scheduled sweep reclaims an idle merged worktree and then stays inside its interval", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-gcs-home-")
  const warnings: string[] = []
  const first = await mergedBranchWorktree(repo, "self/gcs-one", "one.txt")

  const swept = await runScheduledWorktreeGc({
    db,
    agentHome,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    graceMs: 0,
    warn: (message) => warnings.push(message),
  })
  assert.equal(swept.ran, true)
  assert.equal(swept.reason, "swept")
  assert.deepEqual(swept.reclaimed, [first])
  assert.deepEqual(swept.deleted, ["self/gcs-one"])
  assert.equal(existsSync(first), false, "the merged worktree is reclaimed without a human")
  assert.equal(await gitBranchExists(repo, "self/gcs-one"), false)

  const second = await mergedBranchWorktree(repo, "self/gcs-two", "two.txt")
  const early = await runScheduledWorktreeGc({
    db,
    agentHome,
    repoRoot: repo,
    baseBranch: "main",
    now: new Date(NOW.getTime() + WORKTREE_GC_INTERVAL_MS - 60_000),
    warn: (message) => warnings.push(message),
  })
  assert.equal(early.ran, false)
  assert.equal(early.reason, "throttled")
  assert.deepEqual(early.reclaimed, [])
  assert.equal(existsSync(second), true, "inside the interval the sweep does not even look")

  const later = await runScheduledWorktreeGc({
    db,
    agentHome,
    repoRoot: repo,
    baseBranch: "main",
    now: new Date(NOW.getTime() + WORKTREE_GC_INTERVAL_MS + 60_000),
    graceMs: 0,
    warn: (message) => warnings.push(message),
  })
  assert.equal(later.ran, true)
  assert.deepEqual(later.reclaimed, [second])
  assert.equal(existsSync(second), false)
})

test("a merged worktree parked beside the checkout is reclaimed with no root around it", async () => {
  const repo = await makeRepo()
  const beside = await besideRepoWorktree(repo, "feat/gcs-beside", "beside.txt")
  const nested = await mergedBranchWorktree(repo, "feat/gcs-nested", "nested.txt")

  const swept = await sweepWorktrees({ repoRoot: repo, baseBranch: "main", roots: [], graceMs: 0 })
  assert.deepEqual(swept.reclaimed, [beside], "a tree beside the checkout needs no configured root")
  assert.deepEqual(swept.deleted, ["feat/gcs-beside"])
  assert.deepEqual(
    swept.skipped.map((skip) => [skip.path, skip.reason]),
    [[nested, "outside"]],
    "one level deeper is still outside every root",
  )
  assert.equal(existsSync(beside), false)
  assert.equal(existsSync(nested), true)
  await mustGit(repo, ["worktree", "remove", "--force", nested])
})

test("the scheduled sweep reclaims idle trees while a live job only pins its own", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-gcs-busy-home-")
  const real = await mergedBranchWorktree(repo, "self/gcs-busy", "busy.txt")
  const spare = await mergedBranchWorktree(repo, "self/gcs-spare", "spare.txt")
  runningJobMeta(agentHome, real, "self/gcs-busy", repo, NOW)

  const busy = await runScheduledWorktreeGc({ db, agentHome, repoRoot: repo, baseBranch: "main", now: NOW, graceMs: 0 })
  assert.equal(busy.ran, true)
  assert.equal(busy.reason, "swept", "a live job no longer freezes the whole sweep")
  assert.deepEqual(busy.reclaimed, [spare])
  assert.deepEqual(busy.deleted, ["self/gcs-spare"])
  assert.deepEqual(busy.skipped.map((skip) => [skip.path, skip.reason]), [[real, "in-flight"]])
  assert.equal(existsSync(path.join(real, "busy.txt")), true, "a running job keeps its tree")
  assert.equal(await gitBranchExists(repo, "self/gcs-busy"), true)

  await mustGit(repo, ["worktree", "remove", "--force", real])
  const otherHome = await scratch("ctrl-gcs-queued-home-")
  const queued = await mergedBranchWorktree(repo, "self/gcs-queued", "queued.txt")
  const held = await mergedBranchWorktree(repo, "self/gcs-held", "held.txt")
  queuedJobMeta(otherHome, NOW, queued)
  const queuedResult = await runScheduledWorktreeGc({
    db,
    agentHome: otherHome,
    repoRoot: repo,
    baseBranch: "main",
    now: new Date(NOW.getTime() + WORKTREE_GC_INTERVAL_MS * 2),
    graceMs: 0,
  })
  assert.equal(queuedResult.ran, true)
  assert.deepEqual(queuedResult.reclaimed, [held], "a queued job's recorded cwd keeps its tree")
  assert.equal(existsSync(queued), true)
  assert.equal(await gitBranchExists(repo, "self/gcs-queued"), true)
})

test("a finished job no longer pins its merged worktree", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-gcs-finished-home-")
  const real = await mergedBranchWorktree(repo, "self/gcs-finished", "finished.txt")
  const jobId = finishedJobMeta(agentHome, real, "self/gcs-finished", repo, NOW)
  assert.equal(readJobMeta(agentHome, jobId)?.exitedAt, NOW.toISOString(), "the job record is on disk as finished")

  const swept = await runScheduledWorktreeGc({ db, agentHome, repoRoot: repo, baseBranch: "main", now: NOW, graceMs: 0 })
  assert.equal(swept.ran, true)
  assert.equal(swept.reason, "swept")
  assert.deepEqual(swept.reclaimed, [real], "a finished job does not hold its merged tree")
  assert.deepEqual(swept.skipped, [], "the history of jobs is not a busy directory")
  assert.equal(existsSync(real), false)
  assert.equal(await gitBranchExists(repo, "self/gcs-finished"), false)
})

test("a sweep that cannot run never breaks the checkup that triggered it", async () => {
  const home = await scratch("ctrl-gcs-broken-home-")
  const db = await makeDb()
  const notARepo = await scratch("ctrl-gcs-not-a-repo-")
  const warnings: string[] = []

  const swept = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: notARepo,
    baseBranch: "main",
    now: NOW,
    warn: (message) => warnings.push(message),
  })
  assert.equal(swept.reclaimed.length, 0)
  assert.equal(swept.skipped.length, 0)
  assert.equal(
    warnings.some((line) => line.includes("worktree gc")),
    true,
    warnings.join(" | "),
  )

  const checkup = await runDailyCheckup({
    db,
    agentHome: home,
    repoRoot: notARepo,
    baseBranch: "main",
    now: NOW,
    warn: (message) => warnings.push(message),
  })
  assert.equal(checkup.ran, true, "the checkup still completes when the sweep cannot")
  assert.deepEqual(checkup.breaches, [])
})

test("two scheduled sweeps never overlap", async () => {
  const home = await scratch("ctrl-gcs-overlap-home-")
  const db = await makeDb()
  const repo = await scratch("ctrl-gcs-overlap-repo-")
  const first = runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  const second = runScheduledWorktreeGc({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
  const results = await Promise.all([first, second])
  const reasons = results.map((result) => result.reason).sort()
  assert.deepEqual(reasons, ["overlapping", "swept"])
})

test("a sweep that finds no git repo writes nothing and reclaims nothing", async () => {
  const home = await scratch("ctrl-gcs-empty-home-")
  const db = await makeDb()
  const notARepo = await scratch("ctrl-gcs-empty-")
  const result = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: notARepo,
    baseBranch: "main",
    now: NOW,
    warn: () => {},
  })
  assert.equal(result.ran, true)
  assert.deepEqual(result.reclaimed, [])
  assert.deepEqual(result.deleted, [])
})

test("a queued job pins the worktree recorded in its meta", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-gcs-queued-wt-home-")
  const queued = await mergedBranchWorktree(repo, "self/gcs-queued-wt", "queued-wt.txt")
  const spare = await mergedBranchWorktree(repo, "self/gcs-queued-wt-spare", "queued-wt-spare.txt")
  queuedWorktreeJobMeta(agentHome, queued, "self/gcs-queued-wt", repo, NOW)

  const swept = await runScheduledWorktreeGc({
    db,
    agentHome,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    graceMs: 0,
    warn: () => {},
  })
  assert.equal(swept.ran, true)
  assert.deepEqual(swept.reclaimed, [spare], "a queued job keeps the worktree it will start in")
  assert.deepEqual(swept.skipped.map((skip) => [skip.path, skip.reason]), [[queued, "in-flight"]])
  assert.equal(existsSync(queued), true)
  assert.equal(await gitBranchExists(repo, "self/gcs-queued-wt"), true)
})

test("every unsettled focus keeps the worktree of the job behind it", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-gcs-focus-home-")
  const states = ["open", "doing", "review", "blocked"] as const
  const kept: string[] = []
  for (const state of states) {
    const branch = `self/gcs-focus-${state}`
    const tree = await mergedBranchWorktree(repo, branch, `${state}.txt`)
    seedFocus(db, `foc-${state}`, state)
    focusJobMeta(agentHome, tree, branch, repo, NOW, `foc-${state}`)
    kept.push(tree)
  }

  const leased = await mergedBranchWorktree(repo, "self/gcs-focus-lease", "lease.txt")
  const leaseJob = unfocusedJobMeta(agentHome, leased, "self/gcs-focus-lease", repo, NOW)
  seedFocus(db, "foc-lease", "blocked")
  db.prepare("UPDATE focus SET lease_job_id = ? WHERE id = ?").run(leaseJob, "foc-lease")
  kept.push(leased)

  const settled = await mergedBranchWorktree(repo, "self/gcs-focus-settled", "settled.txt")
  seedFocus(db, "foc-settled", "open")
  db.prepare("UPDATE focus SET state = 'done' WHERE id = ?").run("foc-settled")
  focusJobMeta(agentHome, settled, "self/gcs-focus-settled", repo, NOW, "foc-settled")

  const spare = await mergedBranchWorktree(repo, "self/gcs-focus-spare", "spare.txt")
  const swept = await runScheduledWorktreeGc({
    db,
    agentHome,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    graceMs: 0,
    warn: () => {},
  })
  assert.equal(swept.ran, true)
  assert.deepEqual(swept.reclaimed.sort(), [settled, spare].sort(), "only the tree with no unsettled focus behind it is reclaimed")
  for (const tree of kept) assert.equal(existsSync(tree), true, `${tree} is still needed for a resume`)
  for (const state of states) {
    assert.equal(await gitBranchExists(repo, `self/gcs-focus-${state}`), true)
  }
  assert.equal(await gitBranchExists(repo, "self/gcs-focus-lease"), true, "a lease_job_id pins the tree just like a focusId")
})

test("a worktree younger than the grace window is skipped instead of reclaimed", async () => {
  assert.equal(DEFAULT_WORKTREE_GC_GRACE_MS, 10 * 60_000, "the production grace window is ten minutes")
  const repo = await makeRepo()
  const tree = await mergedBranchWorktree(repo, "self/gcs-young", "young.txt")

  const young = await sweepWorktrees({ repoRoot: repo, baseBranch: "main", roots: ["/tmp"] })
  assert.deepEqual(young.reclaimed, [], "a freshly added worktree is never reclaimed inside the grace window")
  assert.deepEqual(young.skipped.map((skip) => [skip.path, skip.reason]), [[tree, "too-young"]])
  assert.equal(existsSync(tree), true)

  const aged = await sweepWorktrees({ repoRoot: repo, baseBranch: "main", roots: ["/tmp"], graceMs: 0 })
  assert.deepEqual(aged.reclaimed, [tree], "graceMs 0 turns the guard off for the tests and the manual sweeps")
  assert.deepEqual(aged.deleted, ["self/gcs-young"])
  assert.equal(existsSync(tree), false)
})
