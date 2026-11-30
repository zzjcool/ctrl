import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranch, gitBranchExists, gitWorktreeForBranch, gitWorktreeList } from "../../src/selfedit/git.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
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
  const repo = await scratch("ctrl-gc-repo-")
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

test("a successful merge deletes the proposal branch, removes the worktree and marks the audit", async () => {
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

  const rows = db.prepare("SELECT * FROM self_merge_audit").all() as Array<Record<string, unknown>>
  assert.equal(rows.length, 1)
  assert.equal(rows[0].proposal_id, proposal.id)
  assert.equal(rows[0].branch_deleted_at, applied.appliedAt)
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

  const activeDir = path.join(await scratch("ctrl-gc-active-"), "tree")
  await mustGit(repo, ["worktree", "add", activeDir, "self/active"])

  const outside = await scratch("ctrl-gc-outside-")
  await writeFile(path.join(outside, "marker.txt"), "survive\n", "utf8")
  const staleDir = path.join(await scratch("ctrl-gc-stale-"), "tree")
  await mustGit(repo, ["worktree", "add", staleDir, "self/orphan"])
  await symlink(outside, path.join(staleDir, "node_modules"), "dir")
  await rm(staleDir, { recursive: true, force: true })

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
