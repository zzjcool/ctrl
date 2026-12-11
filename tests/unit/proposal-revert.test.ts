import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal, getProposal, updateProposal } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const SHA = "af44a938e7c3b6588687051f985d49852d550a65"

const NOW = "2026-11-21T15:58:59.000Z"

const LATER = "2026-11-22T09:00:00.000Z"

const GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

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

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-proposal-revert-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function seedApplied(db: DatabaseSync, id = "20261121-155859", sha = SHA): string {
  createProposal(db, {
    id,
    branch: `self/${id}`,
    base: "main",
    task: "add the answer file",
    status: "applied",
    createdAt: NOW,
    tests: GREEN,
  })
  updateProposal(db, id, { status: "applied", mergedCommit: sha, appliedAt: NOW })
  return id
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) => String(row.name ?? ""))
}

test("a revert clears the ghost merge fields and dates the rollback", async () => {
  const db = await makeDb()
  const id = seedApplied(db)
  assert.equal(getProposal(db, id)?.mergedCommit, SHA)

  const reverted = updateProposal(db, id, {
    status: "failed",
    mergedCommit: null,
    appliedAt: null,
    error: "the boot check failed",
    revertedAt: LATER,
  })

  assert.equal(reverted?.status, "failed")
  assert.equal(reverted?.mergedCommit, undefined)
  assert.equal(reverted?.appliedAt, undefined)
  assert.equal(reverted?.error, "the boot check failed")
  assert.equal(reverted?.revertedAt, LATER)
})

test("an omitted patch field keeps its stored value", async () => {
  const db = await makeDb()
  const id = seedApplied(db)
  updateProposal(db, id, { error: "still here", revertedAt: LATER })

  const touched = updateProposal(db, id, { status: "failed" })

  assert.equal(touched?.mergedCommit, SHA, "undefined means keep, not clear")
  assert.equal(touched?.appliedAt, NOW)
  assert.equal(touched?.revertedAt, LATER)
  assert.equal(touched?.error, "still here")
})

test("an old database gains reverted_at on the proposals table and keeps its rows", async () => {
  const home = await scratch("ctrl-proposal-revert-legacy-")
  const file = memoryDbPath(home)
  await mkdir(home, { recursive: true })
  const legacy = new DatabaseSync(file)
  legacy.exec(
    "CREATE TABLE proposals (id TEXT PRIMARY KEY, branch TEXT NOT NULL, base TEXT NOT NULL, task TEXT NOT NULL, " +
      "summary TEXT, diffstat TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, ended_at TEXT, tests TEXT, error TEXT)",
  )
  legacy
    .prepare("INSERT INTO proposals(id, branch, base, task, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("old", "self/old", "main", "old task", "applied", NOW)
  legacy.close()

  const db = openMemoryDb(file)
  dbs.push(db)

  assert.ok(columnNames(db, "proposals").includes("reverted_at"), "the proposals table gains reverted_at")
  assert.equal(getProposal(db, "old")?.status, "applied")
})

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeUiRepo(): Promise<string> {
  const repo = await scratch("ctrl-pre-merge-experience-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "gate@example.com"])
  await mustGit(repo, ["config", "user.name", "gate"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# scratch\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  await mustGit(repo, ["checkout", "-q", "-b", "self/ui"])
  await mkdir(path.join(repo, "src", "web", "public"), { recursive: true })
  await writeFile(path.join(repo, "src", "web", "public", "app.css"), "body { color: red }\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "ui only"])
  await mustGit(repo, ["checkout", "-q", "main"])
  return repo
}

test("a pre-merge experience failure keeps the proposal open and says why", async () => {
  const repo = await makeUiRepo()
  const home = await scratch("ctrl-pre-merge-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  const id = "20261122-090000"
  createProposal(db, {
    id,
    branch: "self/ui",
    base: "main",
    task: "paint the page red",
    status: "open",
    createdAt: NOW,
    tests: GREEN,
  })
  const warns: string[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: { delegate: () => ({ ok: false, output: "no workers here" }) },
    db,
    agentHome: home,
    verifyCommands: ["true"],
    restart: () => {},
    warn: (message: string) => warns.push(message),
    experience: async () => ({ ok: false, reason: "composer overlaps the timeline" }),
  })
  const pending = { proposalId: id, jobId: "job-1", branch: "self/ui", base: "main", task: "paint", createdAt: NOW }
  const autoApply = (
    gate as unknown as {
      autoApply(
        proposal: ReturnType<typeof createProposal>,
        pendingEdit: typeof pending,
        tests: ProposalTests,
      ): Promise<ReturnType<typeof createProposal>>
    }
  ).autoApply.bind(gate)

  const proposal = getProposal(db, id)
  assert.ok(proposal !== undefined)
  const stored = await autoApply(proposal, pending, GREEN)

  assert.equal(stored.status, "open", "nothing was merged, so the proposal stays open")
  assert.equal(stored.reason, "pre_merge_experience_failed")
  assert.equal(stored.mergedCommit, undefined)
  assert.equal(stored.appliedAt, undefined)
  assert.ok(warns.some((line) => line.includes("composer overlaps the timeline")), warns.join(" | "))
  const commits = (await mustGit(repo, ["log", "--oneline", "main"])).trim().split("\n")
  assert.equal(commits.length, 1, "the pre-merge gate must not create a commit")
})
