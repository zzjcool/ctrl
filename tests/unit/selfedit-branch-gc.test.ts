import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { newJobId, writeJobMeta } from "../../src/jobs/store.ts"
import { createProposal } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import {
  git,
  gitBranch,
  gitBranchExists,
  gitStatusPorcelain,
  gitWorktreeForBranch,
  gitWorktreeList,
  gitWorktreeRemove,
} from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) await rmTree(dir)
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

async function scratchOutsideTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join("/var/tmp", prefix))
  dirs.push(dir)
  return dir
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  return await initRepo(await scratch("ctrl-gc-repo-"))
}

async function initRepo(repo: string): Promise<string> {
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "gc@example.com"])
  await mustGit(repo, ["config", "user.name", "gc"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# gc\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-gc-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const NOW = new Date(2026, 10, 29, 6, 20, 0)

const GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

function fakeRunner(): SelfEditRunner {
  return { delegate: () => ({ ok: true, output: "started", id: "20261129T062000Z-gc01" }) }
}

function makeGate(repo: string, db: DatabaseSync, worktree = false, agentHome?: string): SelfEditGate {
  return new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    ...(agentHome !== undefined ? { agentHome } : {}),
    verifyCommands: ["true", "true", "true", "true"],
    worktree,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
}

async function branchAndMerge(repo: string, branch: string, file: string, body: string): Promise<void> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, file), body, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "-q", "--no-ff", branch, "-m", `merge ${branch}`])
}


async function ageWorktree(root: string): Promise<void> {
  const old = new Date(Date.now() - 60 * 60_000)
  for (const target of [root, path.join(root, ".git")]) {
    try {
      await utimes(target, old, old)
    } catch {}
  }
}

async function commitOnly(repo: string, branch: string, file: string, body: string): Promise<void> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, file), body, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
}

async function mergeBranch(repo: string, branch: string): Promise<void> {
  await mustGit(repo, ["merge", "-q", "--no-ff", branch, "-m", `merge ${branch}`])
}

async function attachWorktree(repo: string, dir: string, ref: string): Promise<string> {
  await mustGit(repo, ["worktree", "add", dir, ref])
  return realpathSync(dir)
}

function recordingGate(repo: string, db: DatabaseSync, warnings: string[]): SelfEditGate {
  return new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: (message) => warnings.push(message),
  })
}


function skipReason(result: { skipped: Array<{ path: string; reason: string }> }, dir: string): string | undefined {
  return result.skipped.find((entry) => entry.path === dir)?.reason
}

test("a successful merge deletes the proposal branch and removes the worktree", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-gc-home-")
  const gate = makeGate(repo, db, true, agentHome)
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  const worktree = started.worktree ?? ""
  assert.equal(existsSync(worktree), true)
  await writeFile(path.join(worktree, "answer.txt"), "42\n", "utf8")
  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")

  const applied = await gate.apply(proposal.id)
  assert.equal(applied.status, "applied")
  assert.equal(await gitBranchExists(repo, proposal.branch), false, "the merged branch is gone")
  assert.equal(await gitWorktreeForBranch(repo, proposal.branch), undefined)
  assert.equal((await gitWorktreeList(repo))?.length, 1)
  assert.equal(existsSync(path.join(agentHome, "worktrees", proposal.branch)), false, "no leftover worktree dir")
})

test("gcBranches prunes stale worktrees and only sweeps orphan merged self branches", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate(repo, db)

  await branchAndMerge(repo, "self/orphan", "orphan.txt", "orphan\n")
  await branchAndMerge(repo, "self/open", "open.txt", "open\n")
  await branchAndMerge(repo, "self/failed", "failed.txt", "failed\n")
  await branchAndMerge(repo, "self/active", "active.txt", "active\n")
  await mustGit(repo, ["checkout", "-q", "-b", "self/unmerged"])
  await writeFile(path.join(repo, "unmerged.txt"), "unmerged\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "unmerged edit"])
  await mustGit(repo, ["checkout", "-q", "main"])

  for (const [id, branch, status] of [
    ["open", "self/open", "open"],
    ["failed", "self/failed", "failed"],
  ] as const) {
    createProposal(db, {
      id,
      branch,
      base: "main",
      task: `keep ${branch}`,
      status,
      createdAt: NOW.toISOString(),
      tests: GREEN,
    })
  }

  const activeDir = path.join(await scratchOutsideTmp("ctrl-gc-active-"), "tree")
  await mustGit(repo, ["worktree", "add", activeDir, "self/active"])

  const outside = await scratch("ctrl-gc-outside-")
  await writeFile(path.join(outside, "marker.txt"), "survive\n", "utf8")
  const staleDir = path.join(await scratch("ctrl-gc-stale-"), "tree")
  await mustGit(repo, ["worktree", "add", staleDir, "self/orphan"])
  await symlink(outside, path.join(staleDir, "node_modules"), "dir")
  await rmTree(staleDir)

  const result = await gate.gcBranches()
  assert.equal(result.pruned, true)
  assert.deepEqual(result.deleted, ["self/orphan"])
  assert.deepEqual(result.kept.sort(), ["self/active", "self/failed", "self/open"])
  assert.equal(await gitBranchExists(repo, "self/orphan"), false)
  assert.equal(await gitBranchExists(repo, "self/open"), true, "an open proposal branch is protected")
  assert.equal(await gitBranchExists(repo, "self/failed"), true, "a failed proposal branch is protected")
  assert.equal(await gitBranchExists(repo, "self/active"), true, "a branch held by a worktree is protected")
  assert.equal(await gitBranchExists(repo, "self/unmerged"), true, "an unmerged branch is never swept")
  assert.equal(await gitBranch(repo), "main")
  assert.equal((await gitWorktreeList(repo))?.length, 2, "the stale admin entry is pruned, the live worktree stays")
  assert.equal(await readFile(path.join(outside, "marker.txt"), "utf8"), "survive\n", "the node_modules target is untouched")
  assert.equal(existsSync(path.join(activeDir, "active.txt")), true, "the live worktree keeps its tree")
})

test("worktree gc reclaims a merged, clean and idle worktree that lives under /tmp", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const warnings: string[] = []
  const gate = recordingGate(repo, db, warnings)
  await commitOnly(repo, "self/wt-merged", "merged.txt", "merged\n")
  await mergeBranch(repo, "self/wt-merged")
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-merged")
  await ageWorktree(real)

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [real])
  assert.deepEqual(result.deleted, ["self/wt-merged"])
  assert.equal(result.skipped.length, 0)
  assert.equal(existsSync(real), false, "the abandoned worktree dir is gone")
  assert.equal(await gitBranchExists(repo, "self/wt-merged"), false, "its merged branch is swept")
  assert.equal((await gitWorktreeList(repo))?.length, 1)
  const summary = warnings.filter((line) => line.includes("worktree gc"))
  assert.equal(summary.length, 1, "one summary line per gc")
  assert.equal(summary[0]?.includes("reclaimed 1"), true, summary[0])
})

test("worktree gc leaves a worktree that has uncommitted changes alone", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate(repo, db)
  await commitOnly(repo, "self/wt-dirty", "dirty.txt", "committed\n")
  await mergeBranch(repo, "self/wt-dirty")
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-dirty")
  await writeFile(path.join(real, "only-copy.txt"), "the only copy\n", "utf8")
  await writeFile(path.join(real, "dirty.txt"), "edited but never committed\n", "utf8")

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [])
  assert.equal(skipReason(result, real), "dirty")
  assert.equal(existsSync(path.join(real, "only-copy.txt")), true, "an untracked file is never lost")
  assert.equal(await readFile(path.join(real, "only-copy.txt"), "utf8"), "the only copy\n")
  assert.equal(await readFile(path.join(real, "dirty.txt"), "utf8"), "edited but never committed\n")
  assert.equal(await gitBranchExists(repo, "self/wt-dirty"), true, "the branch of a dirty worktree stays")
  assert.deepEqual(result.deleted, [])
  assert.deepEqual(result.kept, ["self/wt-dirty"])
})

test("worktree gc leaves a worktree whose branch is not merged into main alone", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate(repo, db)
  await commitOnly(repo, "self/wt-unmerged", "unmerged.txt", "unmerged\n")
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-unmerged")

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [])
  assert.equal(skipReason(result, real), "unmerged")
  assert.equal(existsSync(path.join(real, "unmerged.txt")), true, "the unmerged tree is left where it was")
  assert.equal(await gitBranchExists(repo, "self/wt-unmerged"), true)
})

test("worktree gc never touches a worktree that sits outside the allowed temp roots", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate(repo, db)
  await commitOnly(repo, "self/wt-outside", "outside.txt", "outside\n")
  await mergeBranch(repo, "self/wt-outside")
  const dir = path.join(await scratchOutsideTmp("ctrl-gc-outside-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-outside")

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [])
  assert.equal(skipReason(result, real), "outside")
  assert.equal(existsSync(path.join(real, "outside.txt")), true)
  assert.equal(await gitBranchExists(repo, "self/wt-outside"), true)
})

test("worktree gc reclaims a worktree whose branch is already gone", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate(repo, db)
  await commitOnly(repo, "self/wt-gone", "gone.txt", "gone\n")
  await mergeBranch(repo, "self/wt-gone")
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-gone")
  await mustGit(real, ["checkout", "-q", "--detach"])
  await mustGit(repo, ["branch", "-D", "self/wt-gone"])
  assert.equal(await gitBranchExists(repo, "self/wt-gone"), false)
  const entry = (await gitWorktreeList(repo))?.find((row) => row.path === real)
  assert.equal(entry?.branch, undefined, "the worktree no longer holds a branch")
  await ageWorktree(real)

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [real])
  assert.equal(existsSync(real), false, "the branchless worktree is gone")
  assert.equal((await gitWorktreeList(repo))?.length, 1)
})

test("worktree gc leaves a worktree that a live process is still holding", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate(repo, db)
  await commitOnly(repo, "self/wt-busy", "busy.txt", "busy\n")
  await mergeBranch(repo, "self/wt-busy")
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-busy")
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", dir], { stdio: "ignore" })
  try {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const result = await gate.gcBranches()
    assert.deepEqual(result.reclaimed, [])
    assert.equal(skipReason(result, real), "busy")
    assert.equal(existsSync(path.join(real, "busy.txt")), true)
    assert.equal(await gitBranchExists(repo, "self/wt-busy"), true)
  } finally {
    holder.kill("SIGKILL")
  }
})

test("worktree gc leaves the worktree of a running job alone", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-gc-home-")
  const gate = makeGate(repo, db, false, agentHome)
  await commitOnly(repo, "self/wt-job", "job.txt", "job\n")
  await mergeBranch(repo, "self/wt-job")
  const id = newJobId(NOW, "wtjobs")
  const root = path.join(agentHome, "worktrees")
  await mkdir(root, { recursive: true })
  const real = await attachWorktree(repo, path.join(root, id), "self/wt-job")
  writeJobMeta(agentHome, {
    id,
    task: "hold the worktree",
    cwd: real,
    model: "test",
    thinking: "off",
    startedAt: NOW.toISOString(),
    pid: process.pid,
    worktree: real,
    branch: "self/wt-job",
    repoRoot: repo,
  })

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [])
  assert.equal(skipReason(result, real), "in-flight")
  assert.equal(existsSync(path.join(real, "job.txt")), true, "a running job keeps its tree")
  assert.equal(await gitBranchExists(repo, "self/wt-job"), true)
})

test("worktree gc leaves a worktree that only holds an untracked file alone", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate(repo, db)
  await commitOnly(repo, "self/wt-untracked", "tracked.txt", "committed\n")
  await mergeBranch(repo, "self/wt-untracked")
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-untracked")
  await writeFile(path.join(real, "only-copy.txt"), "the only copy\n", "utf8")

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [])
  assert.equal(skipReason(result, real), "dirty")
  assert.equal(await readFile(path.join(real, "only-copy.txt"), "utf8"), "the only copy\n")
  assert.equal(await gitBranchExists(repo, "self/wt-untracked"), true)
})

test("git refuses to remove a worktree that holds an untracked file unless it is forced", async () => {
  const repo = await makeRepo()
  await commitOnly(repo, "self/wt-refuse", "kept.txt", "kept\n")
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  const real = await attachWorktree(repo, dir, "self/wt-refuse")
  await writeFile(path.join(real, "only-copy.txt"), "the only copy\n", "utf8")

  const refused = await gitWorktreeRemove(repo, real, { force: false })
  assert.equal(refused.ok, false, "git itself refuses the removal, without any help from the gc")
  assert.equal(refused.stderr.includes("use --force"), true, refused.stderr)
  assert.equal(await readFile(path.join(real, "only-copy.txt"), "utf8"), "the only copy\n", "git deleted nothing")
  assert.equal(
    (await gitWorktreeList(repo))?.some((entry) => entry.path === real),
    true,
    "the refused worktree stays registered",
  )

  const forced = await gitWorktreeRemove(repo, real)
  assert.equal(forced.ok, true, "the default keeps the old forced behaviour for the callers that rely on it")
  assert.equal(existsSync(real), false)
})

test("the worktree removal only carries --force when it is asked to", async () => {
  const seen: string[][] = []
  const run = async (_command: string, args: string[]) => {
    seen.push(args)
    return { ok: true, code: 0, signal: null, stdout: "", stderr: "", timedOut: false }
  }
  await gitWorktreeRemove("/tmp", "/tmp/gc-flags", { run })
  await gitWorktreeRemove("/tmp", "/tmp/gc-flags", { run, force: false })
  assert.equal(seen[0]?.includes("--force"), true, "the default is unchanged for the existing callers")
  assert.equal(seen[1]?.includes("--force"), false, "the collector asks git to veto a dirty removal")
  assert.deepEqual(seen[1]?.slice(-2), ["remove", "/tmp/gc-flags"])
})

test("worktree gc records remove-refused when git itself cannot delete a clean worktree", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const warnings: string[] = []
  const gate = recordingGate(repo, db, warnings)
  const submodule = await scratchUnderTmp("ctrl-gc-submodule-")
  await initRepo(submodule)
  await commitOnly(repo, "self/wt-refused", "kept.txt", "kept\n")
  await mergeBranch(repo, "self/wt-refused")
  await mustGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", submodule, "sub"])
  await mustGit(repo, ["commit", "-q", "-m", "add submodule"])
  const dir = path.join(await scratchUnderTmp("ctrl-gc-wt-"), "tree")
  await mustGit(repo, ["worktree", "add", "--detach", dir, "main"])
  const real = realpathSync(dir)
  await mustGit(real, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"])
  const status = await gitStatusPorcelain(real)
  assert.equal(status.stdout.trim(), "", "the status predicate waves the tree through; only git can veto the removal")
  await ageWorktree(real)
  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [])
  assert.equal(skipReason(result, real), "remove-refused")
  assert.equal(existsSync(path.join(real, "kept.txt")), true, "the tree stays where git left it")
  assert.equal(await readFile(path.join(real, "kept.txt"), "utf8"), "kept\n")
  assert.equal(
    warnings.some((line) => line.includes(real) && line.includes("in place")),
    true,
    warnings.join("\n"),
  )
})

test("worktree gc skips a worktree that lives inside the repository root", async () => {
  const repo = await initRepo(await scratchUnderTmp("ctrl-gc-repo-inside-"))
  const db = await makeDb()
  const gate = makeGate(repo, db)
  await commitOnly(repo, "self/wt-inside", "inside.txt", "inside\n")
  await mergeBranch(repo, "self/wt-inside")
  const real = await attachWorktree(repo, path.join(repo, "nested", "tree"), "self/wt-inside")

  const result = await gate.gcBranches()
  assert.deepEqual(result.reclaimed, [])
  assert.equal(skipReason(result, real), "inside-repo")
  assert.equal(existsSync(path.join(real, "inside.txt")), true, "a tree inside the repo is never reclaimed")
  assert.equal(await gitBranchExists(repo, "self/wt-inside"), true)
})
