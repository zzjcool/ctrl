import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { PROPOSAL_REASONS, createProposal, getProposal, listProposals } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { proposalWakeText } from "../../src/server/wake.ts"
import {
  MANUAL_MERGE_NOTE,
  PROTECTED_DIRS,
  PROTECTED_FILES,
  createApplyProposalTool,
  manualMergeDecision,
  normalizePath,
  parseNameStatus,
  protectedHit,
  protectedHits,
  protectedViolations,
} from "../../src/selfedit/apply.ts"
import { SelfEditGate, settleOutcome } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner, SettleOutcomeInput } from "../../src/selfedit/gate.ts"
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

const BASE: Record<string, string> = {
  "src/selfedit/gate.ts": "export const gate = 1\n",
  "src/jobs/runner.ts": "export const runner = 1\n",
  "src/jobs/store.ts": "export const store = 1\n",
  "src/jobs/runner-helper.ts": "export const helper = 1\n",
  "src/server/auto-apply.ts": "export const autoApply = 1\n",
  "src/server/auto-apply-extra.ts": "export const extra = 1\n",
  "src/server/ui-only-scope.ts": "export const scope = 1\n",
  "src/memory/proposals.ts": "export const proposals = 1\n",
  "src/memory/proposals-old.ts": "export const old = 1\n",
  "scripts/experience.mjs": "export const experience = 1\n",
  "scripts/experience-extra.mjs": "export const extra = 1\n",
  "src/selfedit-new/tool.ts": "export const near = 1\n",
}

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-protected-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "protected@example.com"])
  await mustGit(repo, ["config", "user.name", "protected"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# scratch\n", "utf8")
  for (const [name, body] of Object.entries(BASE)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true })
    await writeFile(path.join(repo, name), body, "utf8")
  }
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-protected-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

const RED: ProposalTests = { ...GREEN, e2e: { ok: false, output: "boom" } }

const NOW = new Date(2026, 10, 22, 16, 40, 24)

const COMMANDS = ["true", "true", "true", "true"]

function fakeRunner(): SelfEditRunner {
  let counter = 0
  return {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `20261122T164024Z-job${counter}` }
    },
  }
}

interface Rig {
  gate: SelfEditGate
  repo: string
  db: DatabaseSync
  warnings: string[]
}

async function rig(opts: { autoApply?: boolean } = {}): Promise<Rig> {
  const repo = await makeRepo()
  const db = await makeDb()
  const warnings: string[] = []
  const agentHome = opts.autoApply === true ? await agentHomeWithAutoApply() : undefined
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    ...(agentHome !== undefined ? { agentHome } : {}),
    verifyCommands: COMMANDS,
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: (message) => warnings.push(message),
    experience: async () => ({ ok: true }),
  })
  return { gate, repo, db, warnings }
}

async function agentHomeWithAutoApply(): Promise<string> {
  const root = await scratch("ctrl-protected-root-")
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  await writeFile(path.join(root, "config.json"), `${JSON.stringify({ autoApply: true }, null, 2)}\n`, "utf8")
  return home
}

function toolContext(repo: string): ToolContext {
  return { cwd: repo, allowBash: false, timeoutMs: 5_000, maxOutputChars: 4_000 }
}

async function seedBranch(repo: string, branch: string, files: Record<string, string | null>): Promise<void> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(repo, name)
    if (body === null) {
      await rm(target)
      continue
    }
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, body, "utf8")
  }
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
}

function seedProposal(db: DatabaseSync, id: string, branch: string): void {
  createProposal(db, {
    id,
    branch,
    base: "main",
    task: `apply ${id}`,
    status: "open",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: GREEN,
  })
}

function jobFor(proposalId: string): JobView {
  return {
    id: `20261122T164024Z-${proposalId}`,
    task: "change the gate",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: NOW.toISOString(),
    pid: 1,
    state: "exited",
    elapsedMs: 1_500,
    code: 0,
  }
}

async function mainCommits(repo: string): Promise<number> {
  return (await mustGit(repo, ["log", "--oneline", "--first-parent", "main"])).trim().split("\n").length
}

test("the protected list keeps directory prefixes and exact files apart", () => {
  assert.deepEqual(PROTECTED_DIRS, ["src/selfedit/", ".pi/"])
  assert.deepEqual(PROTECTED_FILES, [
    "scripts/experience.mjs",
    "scripts/verify-boot.mjs",
    "src/cli/index.ts",
    "src/jobs/runner.ts",
    "src/jobs/store.ts",
    "src/memory/merge-audit.ts",
    "src/memory/pending-edits.ts",
    "src/memory/post-boot-failed.ts",
    "src/memory/proposals.ts",
    "src/server/auto-apply.ts",
    "src/server/server.ts",
    "src/server/ui-only-scope.ts",
  ])

  assert.equal(protectedHit("src/selfedit/gate.ts")?.kind, "dir")
  assert.equal(protectedHit(".pi/settings.json")?.kind, "dir")

  for (const file of PROTECTED_FILES) {
    const hit = protectedHit(file)
    assert.ok(hit !== undefined, `${file} must be protected`)
    assert.equal(hit.kind, "file")
    assert.equal(hit.file, file)
    assert.equal(hit.entry, file)
    assert.ok(hit.reason.includes(file), `the reason must name ${file}`)
    assert.ok(hit.reason.includes(MANUAL_MERGE_NOTE), `the reason must ask for a manual merge for ${file}`)
  }

  const neighbours = [
    "src/jobs/runner-helper.ts",
    "src/jobs/store-old.ts",
    "src/jobs/runner.ts.bak",
    "src/jobs/runner.ts/extra.ts",
    "src/server/auto-apply-extra.ts",
    "src/server/ui-only-scope-old.ts",
    "src/memory/proposals-old.ts",
    "scripts/experience-extra.mjs",
    "src/selfedit-new/tool.ts",
    "src/job/runner.ts",
    "Runner.ts",
    "src/jobs/RUNNER.ts",
  ]
  for (const file of neighbours) {
    assert.equal(protectedHit(file), undefined, `${file} must stay unprotected`)
  }
})

test("the apply_proposal description spells out every protected entry", () => {
  const tool = createApplyProposalTool({ gate: {} as unknown as SelfEditGate })
  for (const entry of [...PROTECTED_DIRS, ...PROTECTED_FILES]) {
    assert.ok(tool.description.includes(entry), `the description must name ${entry}`)
  }
})

test("paths are normalized before matching so hand written and diff forms agree", () => {
  assert.equal(normalizePath("./src/jobs/runner.ts"), "src/jobs/runner.ts")
  assert.equal(normalizePath(".\\src\\jobs\\runner.ts"), "src/jobs/runner.ts")
  assert.equal(normalizePath("a/src/jobs/runner.ts"), "src/jobs/runner.ts")
  assert.equal(normalizePath("b/src/jobs/runner.ts"), "src/jobs/runner.ts")
  assert.equal(normalizePath("  ./src//jobs/runner.ts  "), "src/jobs/runner.ts")
  assert.equal(normalizePath(""), "")

  const listing = "M\t./src/jobs/runner.ts\nA\ta/src/server/auto-apply.ts\nM\tsrc/jobs/runner-helper.ts\n"
  assert.deepEqual(
    protectedHits(parseNameStatus(listing)).map((hit) => hit.file),
    ["src/jobs/runner.ts", "src/server/auto-apply.ts"],
  )
  assert.deepEqual(
    protectedHits(parseNameStatus("R100\ttests/unit/x.test.ts\tsrc/memory/proposals.ts")).map((hit) => hit.file),
    ["src/memory/proposals.ts"],
  )

  assert.deepEqual(protectedViolations(parseNameStatus("M\tsrc/jobs/runner.ts\nM\t./.pi/settings.json\n")), [
    "touches src/jobs/runner.ts, which the gate depends on (manual merge required, not apply_proposal)",
    "touches .pi/** (.pi/settings.json)",
  ])
  assert.equal(protectedViolations(parseNameStatus("M\tsrc/jobs/runner-helper.ts\n")).length, 0)

  const plain = manualMergeDecision(parseNameStatus("M\tsrc/jobs/runner-helper.ts\n"))
  assert.deepEqual(plain, { manual: false, files: [], notice: "", tier: 1 })

  const uiOnly = manualMergeDecision(parseNameStatus("M\tsrc/web/public/app.js\n"))
  assert.deepEqual(uiOnly, { manual: false, files: [], notice: "", tier: 0 })

  const freshTests = manualMergeDecision(parseNameStatus("A\ttests/unit/brand-new.test.ts\n"))
  assert.equal(freshTests.tier, 0)

  const editedTests = manualMergeDecision(parseNameStatus("M\ttests/unit/markdown.test.ts\n"))
  assert.equal(editedTests.tier, 1)

  const protectedStore = manualMergeDecision(parseNameStatus("M\tsrc/jobs/store.ts\n"))
  assert.equal(protectedStore.manual, true)
  assert.equal(protectedStore.tier, 2)
  assert.deepEqual(protectedStore.files, ["src/jobs/store.ts"])

  const both = manualMergeDecision(parseNameStatus("M\tsrc/jobs/runner.ts\nM\t.pi/x.json\n"))
  assert.equal(both.manual, true)
  assert.equal(both.tier, 2)
  assert.deepEqual(both.files, ["src/jobs/runner.ts", ".pi/x.json"])

  const scripts = manualMergeDecision(
    parseNameStatus("M\tpackage.json\n"),
    JSON.stringify({ scripts: { test: "node --test" } }),
    JSON.stringify({ scripts: { test: "node evil.mjs" } }),
  )
  assert.equal(scripts.manual, true)
  assert.deepEqual(scripts.files, ["package.json"])
})

test("settle marks a green protected diff manual and keeps red diffs failed", () => {
  const settle = (patch: Partial<SettleOutcomeInput>) =>
    settleOutcome({
      tests: GREEN,
      changed: true,
      jobError: undefined,
      branchError: undefined,
      commitError: undefined,
      timedOut: false,
      exitCode: 0,
      exitSignal: undefined,
      ...patch,
    })

  const manual = settle({ manual: true })
  assert.equal(manual.status, "open")
  assert.equal(manual.reason, "manual")

  assert.equal(settle({ manual: true, exitCode: 143, jobError: "worker exited with code 143" }).reason, "manual")
  assert.equal(settle({ manual: true, tests: RED }).status, "failed")
  assert.equal(settle({ manual: true, changed: false }).status, "failed")
  assert.equal(settle({ manual: false }).reason, "green")
})

test("a diff under src/selfedit/ keeps the original refusal and the proposal stays open", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands: ["true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const tool = createApplyProposalTool({ gate })
  await seedBranch(repo, "self/gate", { "src/selfedit/gate.ts": "export const gate = 2\n" })
  seedProposal(db, "gate", "self/gate")

  const reply = await tool.execute({ id: "gate" }, toolContext(repo))
  assert.equal(reply.ok, false)
  assert.equal(reply.output, "proposal gate touches src/selfedit/** (src/selfedit/gate.ts) — refusing to merge")
  assert.equal(getProposal(db, "gate")?.status, "open")
  assert.equal(await mainCommits(repo), 1)
})

test("a diff that edits src/jobs/runner.ts is manual, and the wake text names the file", async () => {
  const { gate, repo, db } = await rig()
  const started = await gate.start("retune the runner")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "src", "jobs", "runner.ts"), "export const runner = 2\n", "utf8")

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "manual")
  assert.notEqual(proposal.status, "failed")
  assert.equal(proposal.mergedCommit, undefined)
  assert.equal(await gitBranch(repo), "main")
  assert.equal(await mainCommits(repo), 1)
  assert.equal(await readFile(path.join(repo, "src", "jobs", "runner.ts"), "utf8"), BASE["src/jobs/runner.ts"])

  const wake = proposalWakeText(jobFor(proposal.id), proposal)
  assert.ok(wake.includes("src/jobs/runner.ts"), `the wake text must name the file: ${wake}`)
  assert.ok(wake.includes("外层人工合并"), `the wake text must ask for an outer merge: ${wake}`)
  assert.ok(!wake.includes("直接 apply_proposal"), `the wake text must not invite apply_proposal: ${wake}`)

  const reply = await createApplyProposalTool({ gate }).execute({ id: proposal.id }, toolContext(repo))
  assert.equal(reply.ok, false)
  assert.ok(reply.output.includes("src/jobs/runner.ts"), reply.output)
  assert.ok(reply.output.includes(MANUAL_MERGE_NOTE), reply.output)
  assert.equal(await mainCommits(repo), 1)
  assert.equal(getProposal(db, proposal.id)?.status, "open")
})

test("the completed tier 2 set turns src/jobs/store.ts into a manual merge", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands: ["true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const tool = createApplyProposalTool({ gate })
  await seedBranch(repo, "self/store", { "src/jobs/store.ts": "export const store = 2\n" })
  seedProposal(db, "store", "self/store")

  const decision = manualMergeDecision(parseNameStatus("M\tsrc/jobs/store.ts\n"))
  assert.equal(decision.manual, true)
  assert.equal(decision.tier, 2)
  const reply = await tool.execute({ id: "store" }, toolContext(repo))
  assert.equal(reply.ok, false)
  assert.ok(reply.output.includes("src/jobs/store.ts"), reply.output)
  assert.ok(reply.output.includes(MANUAL_MERGE_NOTE), reply.output)
  assert.equal(await mainCommits(repo), 1)
  assert.equal(await readFile(path.join(repo, "src", "jobs", "store.ts"), "utf8"), BASE["src/jobs/store.ts"])
})

test("an unprotected neighbour still merges", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands: ["true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const tool = createApplyProposalTool({ gate })
  await seedBranch(repo, "self/helper", { "src/jobs/runner-helper.ts": "export const helper = 2\n" })
  seedProposal(db, "helper", "self/helper")

  const reply = await tool.execute({ id: "helper" }, toolContext(repo))
  assert.equal(reply.ok, true, reply.output)
  assert.equal(await mainCommits(repo), 2)
  assert.equal(await readFile(path.join(repo, "src", "jobs", "runner-helper.ts"), "utf8"), "export const helper = 2\n")
})

test("only the exact file is protected, so close neighbours still merge", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const tool = createApplyProposalTool({ gate })
  const cases: Array<[string, string]> = [
    ["helper", "src/jobs/runner-helper.ts"],
    ["autox", "src/server/auto-apply-extra.ts"],
    ["propx", "src/memory/proposals-old.ts"],
    ["scriptx", "scripts/experience-extra.mjs"],
    ["neardir", "src/selfedit-new/tool.ts"],
  ]
  for (const [id, file] of cases) {
    await seedBranch(repo, `self/${id}`, { [file]: "export const edited = 1\n" })
    seedProposal(db, id, `self/${id}`)
  }
  for (const [id, file] of cases) {
    const reply = await tool.execute({ id }, toolContext(repo))
    assert.equal(reply.ok, true, `${file}: ${reply.output}`)
    assert.equal(await readFile(path.join(repo, file), "utf8"), "export const edited = 1\n")
  }
  assert.equal(await mainCommits(repo), 1 + cases.length)
})

test("each of the five gate dependencies is refused with its own path", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const tool = createApplyProposalTool({ gate })
  const cases: Array<[string, string]> = [
    ["runner", "src/jobs/runner.ts"],
    ["autoapply", "src/server/auto-apply.ts"],
    ["scope", "src/server/ui-only-scope.ts"],
    ["proposals", "src/memory/proposals.ts"],
    ["experience", "scripts/experience.mjs"],
  ]
  for (const [id, file] of cases) {
    await seedBranch(repo, `self/${id}`, { [file]: "export const edited = 1\n" })
    seedProposal(db, id, `self/${id}`)
  }
  for (const [id, file] of cases) {
    const reply = await tool.execute({ id }, toolContext(repo))
    assert.equal(reply.ok, false, `${file} must be refused`)
    assert.ok(reply.output.includes(file), `${file}: ${reply.output}`)
    assert.ok(reply.output.includes(MANUAL_MERGE_NOTE), `${file}: ${reply.output}`)
    assert.equal(getProposal(db, id)?.status, "open")
    assert.equal(await readFile(path.join(repo, file), "utf8"), BASE[file])
  }
  assert.equal(await mainCommits(repo), 1)
})

test("a proposal that edits src/server/auto-apply.ts is never auto-merged", async () => {
  const { gate, repo, db, warnings } = await rig({ autoApply: true })
  const started = await gate.start("tune the auto apply path")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "src", "server", "auto-apply.ts"), "export const autoApply = 2\n", "utf8")

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "manual")
  assert.equal(proposal.mergedCommit, undefined)
  assert.equal(await gitBranch(repo), "main")
  assert.equal(await mainCommits(repo), 1)
  assert.equal(await readFile(path.join(repo, "src", "server", "auto-apply.ts"), "utf8"), BASE["src/server/auto-apply.ts"])
  assert.match(
    warnings.join("\n"),
    new RegExp(`auto-apply ${proposal.id} skipped: touches src/server/auto-apply\\.ts`),
  )
  assert.deepEqual(
    listProposals(db).map((item) => [item.status, item.reason]),
    [["open", "manual"]],
  )
})

test("the manual reason survives the read back whitelist", () => {
  assert.ok(PROPOSAL_REASONS.includes("manual"))
  const db = new DatabaseSync(":memory:")
  dbs.push(db)
  db.exec(
    "CREATE TABLE proposals (id TEXT PRIMARY KEY, branch TEXT NOT NULL, base TEXT NOT NULL, task TEXT NOT NULL, " +
      "summary TEXT, diffstat TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, ended_at TEXT, tests TEXT, " +
      "error TEXT, applied_at TEXT, merged_commit TEXT, job_id TEXT, focus_id TEXT, reason TEXT, verified_head_sha TEXT)",
  )
  createProposal(db, {
    id: "readback",
    branch: "self/readback",
    base: "main",
    task: "touch the runner",
    status: "open",
    createdAt: NOW.toISOString(),
    reason: "manual",
  })
  const stored = getProposal(db, "readback")
  assert.ok(stored !== undefined)
  assert.equal(stored.reason, "manual")
  assert.equal(stored.status, "open")
})
