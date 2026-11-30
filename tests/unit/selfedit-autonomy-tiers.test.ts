import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { getProposal, listProposals } from "../../src/memory/proposals.ts"
import type { Proposal } from "../../src/memory/proposals.ts"
import {
  PROTECTED_DIRS,
  PROTECTED_FILES,
  autonomyTierHint,
  classifyAutonomyTier,
  createApplyProposalTool,
  manualMergeDecision,
  parseNameStatus,
  protectedListText,
} from "../../src/selfedit/apply.ts"
import type { DiffEntry } from "../../src/selfedit/apply.ts"
import { SelfEditGate, workerTask } from "../../src/selfedit/gate.ts"
import type { ProposalReview, SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranch } from "../../src/selfedit/git.ts"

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
  const repo = await scratch("ctrl-tier-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "tier@example.com"])
  await mustGit(repo, ["config", "user.name", "tier"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  for (const dir of ["src/web/public", "src/jobs", "src/server", "tests/unit"]) {
    await mkdir(path.join(repo, dir), { recursive: true })
  }
  await writeFile(path.join(repo, "README.md"), "# tier\n", "utf8")
  await writeFile(path.join(repo, "src", "web", "public", "app.js"), "export const style = 1\n", "utf8")
  await writeFile(path.join(repo, "src", "jobs", "tools.ts"), "export const tools = 1\n", "utf8")
  await writeFile(path.join(repo, "src", "jobs", "store.ts"), "export const store = 1\n", "utf8")
  await writeFile(path.join(repo, "tests", "unit", "x.test.ts"), "export const x = 1\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-tier-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const NOW = new Date(2026, 10, 27, 8, 15, 0)

function fakeRunner(): SelfEditRunner {
  return { delegate: () => ({ ok: true, output: "started", id: "20261127T081500Z-tier1" }) }
}

interface Rig {
  gate: SelfEditGate
  repo: string
  db: DatabaseSync
  warnings: string[]
}

async function autoApplyRig(reviewer?: (input: { proposal: Proposal; entries: DiffEntry[] }) => Promise<ProposalReview>): Promise<Rig> {
  const repo = await makeRepo()
  const db = await makeDb()
  const root = await scratch("ctrl-tier-root-")
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  await writeFile(path.join(root, "config.json"), JSON.stringify({ autoApply: true }), "utf8")
  const warnings: string[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    agentHome: home,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: (message) => warnings.push(message),
    experience: async () => ({ ok: true }),
    ...(reviewer !== undefined ? { reviewer } : {}),
  })
  return { gate, repo, db, warnings }
}

function entries(text: string): DiffEntry[] {
  return parseNameStatus(text)
}

test("the three tiers split the public web, the ordinary modules and the protected core", () => {
  assert.deepEqual(PROTECTED_DIRS, ["src/selfedit/", ".pi/"])
  for (const file of [
    "src/server/server.ts",
    "src/cli/index.ts",
    "src/jobs/store.ts",
    "src/jobs/runner.ts",
    "src/memory/pending-edits.ts",
    "src/memory/merge-audit.ts",
    "src/memory/post-boot-failed.ts",
    "src/memory/proposals.ts",
    "src/server/auto-apply.ts",
    "src/server/ui-only-scope.ts",
    "scripts/verify-boot.mjs",
    "scripts/experience.mjs",
  ]) {
    assert.ok(PROTECTED_FILES.includes(file), `${file} must be in the tier 2 list`)
  }

  assert.equal(classifyAutonomyTier(entries("M\tsrc/web/public/app.js\n")), 0)
  assert.equal(classifyAutonomyTier(entries("M\tREADME.md\nM\tDESIGN.md\n")), 0)
  assert.equal(classifyAutonomyTier(entries("A\ttests/unit/new.test.ts\n")), 0)
  assert.equal(classifyAutonomyTier(entries("M\tREADME.md\nA\ttests/unit/new.test.ts\nM\tsrc/web/public/app.js\n")), 0)

  assert.equal(classifyAutonomyTier(entries("M\ttests/unit/x.test.ts\n")), 1)
  assert.equal(classifyAutonomyTier(entries("M\tsrc/jobs/tools.ts\n")), 1)
  assert.equal(classifyAutonomyTier(entries("A\tnotes/plan.txt\n")), 1)
  assert.equal(classifyAutonomyTier(entries("D\tREADME.md\n")), 1)
  assert.equal(classifyAutonomyTier(entries("D\tsrc/web/public/app.js\n")), 1)

  for (const text of [
    "M\tsrc/selfedit/gate.ts\n",
    "M\tsrc/server/server.ts\n",
    "M\tsrc/cli/index.ts\n",
    "M\tsrc/jobs/store.ts\n",
    "M\tsrc/memory/pending-edits.ts\n",
    "M\tsrc/memory/merge-audit.ts\n",
    "M\tsrc/memory/post-boot-failed.ts\n",
    "M\tscripts/verify-boot.mjs\n",
    "M\t.pi/settings.json\n",
    "D\ttests/unit/x.test.ts\n",
  ]) {
    assert.equal(classifyAutonomyTier(entries(text)), 2, `${text.trim()} is a tier 2 change`)
  }

  const scripts = classifyAutonomyTier(
    entries("M\tpackage.json\n"),
    JSON.stringify({ scripts: { test: "node --test" } }),
    JSON.stringify({ scripts: { test: "node evil.mjs" } }),
  )
  assert.equal(scripts, 2)

  const decision = manualMergeDecision(entries("M\tsrc/jobs/tools.ts\n"))
  assert.equal(decision.manual, false)
  assert.equal(decision.tier, 1)
  assert.equal(decision.notice, "")
})

test("the protected list, the worker hint and the apply description are built from the constants", () => {
  const listing = protectedListText()
  for (const entry of [...PROTECTED_DIRS, ...PROTECTED_FILES]) {
    assert.ok(listing.includes(entry), `the protected list must name ${entry}`)
  }
  const task = workerTask("do the thing", "/repo", "self/x")
  for (const entry of [...PROTECTED_DIRS, ...PROTECTED_FILES]) {
    assert.ok(task.includes(entry), `the worker task must name ${entry}`)
  }
  assert.ok(task.includes(autonomyTierHint()))
  assert.ok(task.includes("tier 0"))
  assert.ok(task.includes("tier 1"))
  assert.ok(task.includes("tier 2"))
  assert.ok(task.includes("tests/** 下不要删除或移出既有测试"))

  const tool = createApplyProposalTool({ gate: {} as unknown as SelfEditGate })
  for (const entry of [...PROTECTED_DIRS, ...PROTECTED_FILES]) {
    assert.ok(tool.description.includes(entry), `the description must name ${entry}`)
  }
})

test("a tier 1 proposal stays open without a reviewer and merges once the reviewer approves", async () => {
  const noReviewer = await autoApplyRig()
  const started = await noReviewer.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(noReviewer.repo, "src", "jobs", "tools.ts"), "export const tools = 2\n", "utf8")
  const held = await noReviewer.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(held !== undefined)
  assert.equal(held.status, "open")
  assert.equal(held.reason, "green")
  assert.equal(held.mergedCommit, undefined)
  assert.match(noReviewer.warnings.join("\n"), new RegExp(`auto-apply ${held.id} skipped: tier 1 requires reviewer`))
  assert.deepEqual(
    listProposals(noReviewer.db).map((item) => [item.status, item.reason]),
    [["open", "green"]],
  )
  assert.equal(await gitBranch(noReviewer.repo), "main")
  assert.equal((await readFile(path.join(noReviewer.repo, "src", "jobs", "tools.ts"), "utf8")).trim(), "export const tools = 1")
  assert.equal((await mustGit(noReviewer.repo, ["show", `self/${held.id}:src/jobs/tools.ts`])).trim(), "export const tools = 2")

  const approved = await autoApplyRig(async () => ({ ok: true }))
  const second = await approved.gate.start("retune the job tools")
  assert.equal(second.ok, true, second.output)
  await writeFile(path.join(approved.repo, "src", "jobs", "tools.ts"), "export const tools = 3\n", "utf8")
  const merged = await approved.gate.handleExit({ id: second.jobId ?? "", code: 0 })
  assert.ok(merged !== undefined)
  assert.equal(merged.status, "applied")
  assert.equal(merged.reason, "auto_applied")
  assert.equal((await readFile(path.join(approved.repo, "src", "jobs", "tools.ts"), "utf8")).trim(), "export const tools = 3")
  assert.match(approved.warnings.join("\n"), new RegExp(`auto-apply ${merged.id} \\(tier 1, four-green\\)`))
})

test("a reviewer refusal is recorded as a skip and keeps the proposal open", async () => {
  const rig = await autoApplyRig(async () => ({ ok: false, reason: "the assertions were weakened" }))
  const started = await rig.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "export const tools = 4\n", "utf8")
  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.mergedCommit, undefined)
  assert.match(
    rig.warnings.join("\n"),
    new RegExp(`auto-apply ${proposal.id} skipped: tier 1 reviewer refused: the assertions were weakened`),
  )
  assert.equal(getProposal(rig.db, proposal.id)?.status, "open")
})

test("a throwing reviewer is contained and leaves the proposal open", async () => {
  const rig = await autoApplyRig(async () => {
    throw new Error("reviewer offline")
  })
  const started = await rig.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "export const tools = 5\n", "utf8")
  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.mergedCommit, undefined)
  assert.match(rig.warnings.join("\n"), /reviewer offline/)
  assert.equal(getProposal(rig.db, proposal.id)?.status, "open")
})

test("a tier 0 change still auto-applies while a tier 2 change is never auto-merged", async () => {
  const rig = await autoApplyRig(async () => ({ ok: true }))
  const started = await rig.gate.start("recolor the pill")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "web", "public", "app.js"), "export const style = 2\n", "utf8")
  const applied = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(applied !== undefined)
  assert.equal(applied.status, "applied")
  assert.equal(applied.reason, "auto_applied")

  const guarded = await autoApplyRig(async () => ({ ok: true }))
  const second = await guarded.gate.start("change the job store")
  assert.equal(second.ok, true, second.output)
  await writeFile(path.join(guarded.repo, "src", "jobs", "store.ts"), "export const store = 2\n", "utf8")
  const held = await guarded.gate.handleExit({ id: second.jobId ?? "", code: 0 })
  assert.ok(held !== undefined)
  assert.equal(held.status, "open")
  assert.equal(held.reason, "manual")
  assert.equal(held.mergedCommit, undefined)
  assert.match(guarded.warnings.join("\n"), new RegExp(`auto-apply ${held.id} skipped: touches src/jobs/store\\.ts`))
  assert.equal((await readFile(path.join(guarded.repo, "src", "jobs", "store.ts"), "utf8")).trim(), "export const store = 1")
})
