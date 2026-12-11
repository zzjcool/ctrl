import assert from "node:assert/strict"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { RepoLedger, ledgerPath, readAppliedMerges, readPendingProposalBranches } from "../../src/jobs/repo-ledger.ts"
import type { LedgerRows } from "../../src/jobs/repo-ledger.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { git, gitBranchExists } from "../../src/selfedit/git.ts"
import { runScheduledWorktreeGc } from "../../src/server/worktree-gc.ts"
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

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-rlb-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "rlb@example.com"])
  await mustGit(repo, ["config", "user.name", "rlb"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# rlb\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function mergedBranchWorktree(repo: string, branch: string, file: string): Promise<string> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, file), `${branch}\n`, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "-q", "--no-ff", branch, "-m", `merge ${branch}`])
  const dir = path.join(await scratch("ctrl-rlb-wt-"), "tree")
  await mustGit(repo, ["worktree", "add", dir, branch])
  return realpathSync(dir)
}

function rollbackJournalStore(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE IF NOT EXISTS proposals (branch TEXT, status TEXT, merged_commit TEXT)")
  return db
}

function rowsOf<T>(result: LedgerRows<T>): T[] {
  if ("error" in result) throw new Error(`expected rows, got an error: ${result.error}`)
  return result.rows
}

function errorOf<T>(result: LedgerRows<T>): string {
  if (!("error" in result)) throw new Error(`expected an error, got rows: ${JSON.stringify(result.rows)}`)
  return result.error
}

test("a locked proposal table answers with an error, never with an empty merge list", async () => {
  const home = await scratch("ctrl-rlb-lock-")
  const file = memoryDbPath(home)
  const writer = rollbackJournalStore(file)
  try {
    writer.exec("INSERT INTO proposals (branch, status, merged_commit) VALUES ('self/locked', 'applied', 'abc1234')")
    writer.exec("INSERT INTO proposals (branch, status, merged_commit) VALUES ('self/inflight', 'open', NULL)")
    writer.exec("BEGIN EXCLUSIVE")
    const applied = errorOf(readAppliedMerges(home))
    const pending = errorOf(readPendingProposalBranches(home))
    assert.ok(applied.length > 0, "the applied-merge read reports why it failed")
    assert.ok(pending.length > 0, "the pending-branch read reports why it failed")
    assert.match(applied, /lock|busy/i)
    assert.match(pending, /lock|busy/i)
  } finally {
    try {
      writer.exec("ROLLBACK")
    } catch {}
    writer.close()
  }
  assert.deepEqual(rowsOf(readAppliedMerges(home)), [{ sha: "abc1234", branch: "self/locked" }])
  assert.deepEqual(rowsOf(readPendingProposalBranches(home)), ["self/inflight"])
})

test("a memory database that cannot be opened is an error, not an empty set", async () => {
  const home = await scratch("ctrl-rlb-broken-")
  mkdirSync(memoryDbPath(home), { recursive: true })
  assert.ok(errorOf(readAppliedMerges(home)).length > 0)
  assert.ok(errorOf(readPendingProposalBranches(home)).length > 0)
})

test("a home with no memory database really does have no proposal rows", async () => {
  const home = await scratch("ctrl-rlb-missing-")
  const absent = path.join(home, "memory.db")
  assert.equal(existsSync(absent), false)
  assert.deepEqual(rowsOf(readAppliedMerges(home)), [])
  assert.deepEqual(rowsOf(readPendingProposalBranches(home)), [])
})

test("a ledger sample with an unreadable proposal table warns instead of judging the repo", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-rlb-sample-")
  const root = realpathSync(repo)
  const head = await mustGit(repo, ["rev-parse", "HEAD"])
  const writer = rollbackJournalStore(memoryDbPath(home))
  try {
    await writeFile(
      ledgerPath(home),
      `${JSON.stringify({
        version: 1,
        repos: { [root]: { branch: "main", head, dirty: [], at: new Date().toISOString(), jobId: "earlier", open: true } },
      })}\n`,
    )
    writer.exec("BEGIN EXCLUSIVE")
    const notice = new RepoLedger(home).start("20260101T000000Z-locked", repo)
    assert.equal(notice.alert, undefined, "a busy merge table may not turn into an orphan verdict")
    assert.match(String(notice.warning), /repo ledger start sampling failed/)
    assert.match(String(notice.warning), /unreadable/)
  } finally {
    try {
      writer.exec("ROLLBACK")
    } catch {}
    writer.close()
  }
})

test("an unreadable proposal table stops the worktree sweep before any branch is deleted", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-rlb-gc-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  const worktree = await mergedBranchWorktree(repo, "self/rlb-blind", "blind.txt")
  db.exec("DROP TABLE proposals")
  const warnings: string[] = []
  const result = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: repo,
    baseBranch: "main",
    now: new Date(),
    warn: (message) => warnings.push(message),
  })
  assert.equal(result.ran, false)
  assert.equal(result.reason, "failed")
  assert.deepEqual(result.deleted, [])
  assert.equal(await gitBranchExists(repo, "self/rlb-blind"), true, "a branch may not be deleted blind")
  assert.equal(existsSync(worktree), true)
  assert.ok(
    warnings.some((message) => message.includes("open proposals")),
    `the sweep says why it stopped: ${warnings.join(" | ")}`,
  )
  assert.equal(await gitBranchExists(repo, "main"), true)
})
