import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { listProposals } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { SelfEditGate, settleOutcome } from "../../src/selfedit/gate.ts"
import type { ExperienceRun, SelfEditRunner, SettleOutcomeInput } from "../../src/selfedit/gate.ts"
import { git, gitBranch, gitStatusPorcelain } from "../../src/selfedit/git.ts"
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
  return result.stdout
}

const FOUR_GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

const ONE_GREEN_SLOT: ProposalTests = { typecheck: { ok: true } }

function outcome(patch: Partial<SettleOutcomeInput> = {}) {
  return settleOutcome({
    tests: FOUR_GREEN,
    changed: true,
    jobError: undefined,
    branchError: undefined,
    commitError: undefined,
    timedOut: false,
    exitCode: 0,
    exitSignal: undefined,
    ...patch,
  })
}

const KILLED_143 = "worker exited with code 143"

test("code 143 with a diff and all four slots green stays open as timeout_green", () => {
  const settled = outcome({ exitCode: 143, jobError: KILLED_143 })
  assert.equal(settled.timedOutGreen, true)
  assert.equal(settled.status, "open")
  assert.equal(settled.reason, "timeout_green")
  assert.equal(settled.error, "")
})

test("code 137 counts the same as 143", () => {
  const settled = outcome({ exitCode: 137, jobError: "worker exited with code 137" })
  assert.equal(settled.timedOutGreen, true)
  assert.equal(settled.status, "open")
  assert.equal(settled.reason, "timeout_green")
})

test("a killed worker without a diff still fails", () => {
  const settled = outcome({ exitCode: 143, jobError: KILLED_143, changed: false })
  assert.equal(settled.timedOutGreen, false)
  assert.equal(settled.status, "failed")
  assert.match(settled.error, /exited with code 143/)
  assert.match(settled.error, /no changes/)
})

test("a killed worker with one red slot still fails", () => {
  const tests: ProposalTests = { ...FOUR_GREEN, e2e: { ok: false, output: "boom" } }
  const settled = outcome({ exitCode: 143, jobError: KILLED_143, tests })
  assert.equal(settled.timedOutGreen, false)
  assert.equal(settled.status, "failed")
  assert.equal(settled.reason, "worker_failed")
})

test("a killed worker with a single green slot still fails because four slots must be green", () => {
  const settled = outcome({ exitCode: 143, jobError: KILLED_143, tests: ONE_GREEN_SLOT })
  assert.equal(settled.timedOutGreen, false)
  assert.equal(settled.status, "failed")
  assert.match(settled.error, /exited with code 143/)
})

test("a clean exit with four green slots stays plain green", () => {
  const settled = outcome({ exitCode: 0 })
  assert.equal(settled.timedOutGreen, false)
  assert.equal(settled.status, "open")
  assert.equal(settled.reason, "green")
})

test("only 143 and 137 are forgiven, other failing codes still fail", () => {
  const settled = outcome({ exitCode: 1, jobError: "worker exited with code 1" })
  assert.equal(settled.timedOutGreen, false)
  assert.equal(settled.status, "failed")
  assert.equal(settled.reason, "worker_failed")
  assert.match(settled.error, /exited with code 1/)
})

test("a SIGKILL signal with four green slots is also timeout_green", () => {
  const settled = outcome({ exitCode: undefined, exitSignal: "SIGKILL", jobError: "worker exited on signal SIGKILL" })
  assert.equal(settled.timedOutGreen, true)
  assert.equal(settled.status, "open")
  assert.equal(settled.reason, "timeout_green")
})

const SOME_DIFFSTAT = " src/web/public/app.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)"

test("a killed worker with four green slots and an empty diffstat is no_changes, not timeout_green", () => {
  const settled = outcome({ exitCode: 143, jobError: KILLED_143, changed: true, diffstat: "" })
  assert.equal(settled.reason, "no_changes")
  assert.notEqual(settled.reason, "green")
  assert.notEqual(settled.reason, "timeout_green")
  assert.equal(settled.status, "failed")
  assert.equal(settled.timedOutGreen, false)
  assert.match(settled.error, /no changes/)
})

test("a clean exit with four green slots and an empty diffstat is no_changes, not green", () => {
  const settled = outcome({ exitCode: 0, changed: true, diffstat: "" })
  assert.equal(settled.reason, "no_changes")
  assert.notEqual(settled.reason, "green")
  assert.equal(settled.status, "failed")
})

test("a killed worker with a real diffstat keeps timeout_green", () => {
  const settled = outcome({ exitCode: 143, jobError: KILLED_143, diffstat: SOME_DIFFSTAT })
  assert.equal(settled.timedOutGreen, true)
  assert.equal(settled.status, "open")
  assert.equal(settled.reason, "timeout_green")
})

test("a clean exit with a real diffstat keeps plain green", () => {
  const settled = outcome({ exitCode: 0, diffstat: SOME_DIFFSTAT })
  assert.equal(settled.timedOutGreen, false)
  assert.equal(settled.status, "open")
  assert.equal(settled.reason, "green")
})

test("a worker stopped by the timeout sweep with an empty diffstat is no_changes, not timeout", () => {
  const settled = outcome({
    exitCode: undefined,
    exitSignal: "SIGTERM",
    jobError: "worker exited on signal SIGTERM",
    timedOut: true,
    changed: true,
    diffstat: "   \n",
  })
  assert.equal(settled.reason, "no_changes")
  assert.notEqual(settled.reason, "timeout_green")
  assert.equal(settled.status, "failed")
  assert.equal(settled.timedOutGreen, false)
})

test("a worker stopped by the timeout sweep with a real diffstat still records timeout", () => {
  const settled = outcome({
    exitCode: undefined,
    exitSignal: "SIGTERM",
    jobError: "worker exited on signal SIGTERM",
    timedOut: true,
    tests: ONE_GREEN_SLOT,
    diffstat: SOME_DIFFSTAT,
  })
  assert.equal(settled.reason, "timeout")
  assert.equal(settled.status, "failed")
  assert.equal(settled.timedOutGreen, false)
})

const NOW = new Date(2026, 10, 22, 5, 53, 24)

const GREEN_COMMANDS = ["true", "true", "true", "true"]

function fakeRunner(): SelfEditRunner {
  let counter = 0
  return {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `20261122T055324Z-job${counter}` }
    },
  }
}

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-timeout-green-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "timeout@example.com"])
  await mustGit(repo, ["config", "user.name", "timeout"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await mkdir(path.join(repo, "src", "web", "public"), { recursive: true })
  await mkdir(path.join(repo, "src", "server"), { recursive: true })
  await mkdir(path.join(repo, "tests", "unit"), { recursive: true })
  await writeFile(path.join(repo, "src", "web", "public", "app.js"), "export const style = 1\n", "utf8")
  await writeFile(path.join(repo, "src", "server", "server.ts"), "export const server = 1\n", "utf8")
  await writeFile(path.join(repo, "tests", "unit", "x.test.ts"), "export const x = 1\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-timeout-green-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

interface AutoApplyRig {
  gate: SelfEditGate
  repo: string
  db: DatabaseSync
  warnings: string[]
}

async function autoApplyRig(opts: { experience?: ExperienceRun } = {}): Promise<AutoApplyRig> {
  const repo = await makeRepo()
  const db = await makeDb()
  const root = await scratch("ctrl-timeout-green-root-")
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  await writeFile(path.join(root, "config.json"), `${JSON.stringify({ autoApply: true }, null, 2)}\n`, "utf8")
  const warnings: string[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    agentHome: home,
    verifyCommands: GREEN_COMMANDS,
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: (message) => warnings.push(message),
    experience: async () => opts.experience ?? { ok: true },
  })
  return { gate, repo, db, warnings }
}

test("a timeout_green ui-only proposal is merged without anyone calling apply", async () => {
  const rig = await autoApplyRig()
  const started = await rig.gate.start("recolor the composer pill")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "web", "public", "app.js"), "export const style = 2\n", "utf8")
  await writeFile(path.join(rig.repo, "tests", "unit", "added.test.ts"), "export const x = 2\n", "utf8")

  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 143 })
  assert.ok(proposal)
  assert.equal(proposal.status, "applied")
  assert.equal(proposal.reason, "auto_applied")
  assert.ok(proposal.mergedCommit)
  assert.equal(proposal.error, undefined)
  assert.equal(await gitBranch(rig.repo), "main")
  assert.equal((await gitStatusPorcelain(rig.repo)).stdout.trim(), "")
  assert.equal(await readFile(path.join(rig.repo, "src", "web", "public", "app.js"), "utf8"), "export const style = 2\n")
  assert.match(await mustGit(rig.repo, ["log", "-1", "--pretty=%s"]), /self-edit: merge self\//)
  const mergedLog = await mustGit(rig.repo, ["log", "-1", "--pretty=%s", "HEAD^2"])
  assert.match(mergedLog, /\(worker timed out, green\)\n$/, "the deleted self branch still shows its timeout marker in the merge history")
  assert.deepEqual(
    listProposals(rig.db).map((item) => [item.status, item.reason]),
    [["applied", "auto_applied"]],
  )
  assert.match(rig.warnings.join("\n"), new RegExp(`auto-apply ${proposal.id} \\(ui-only, four-green\\)`))
  assert.equal(rig.gate.busy, false)
})

test("a killed worker whose branch never landed is no_changes even when four slots are green", async () => {
  const rig = await autoApplyRig()
  const started = await rig.gate.start("touch nothing at all")
  assert.equal(started.ok, true, started.output)
  await mustGit(rig.repo, ["checkout", "-q", "main"])
  await mustGit(rig.repo, ["branch", "-D", started.branch ?? ""])

  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 143 })
  assert.ok(proposal)
  assert.equal(proposal.reason, "no_changes")
  assert.notEqual(proposal.reason, "green")
  assert.notEqual(proposal.reason, "timeout_green")
  assert.equal(proposal.status, "failed")
  assert.match(String(proposal.error), /no changes/)
  assert.match(String(proposal.error), /could not check out/)
  assert.equal(proposal.mergedCommit, undefined)
  assert.match(rig.warnings.join("\n"), /no diff produced \(diffstat empty\)/)
  assert.equal(await gitBranch(rig.repo), "main")
})

test("a timeout_green proposal outside the ui-only scope stays open", async () => {
  const rig = await autoApplyRig()
  const started = await rig.gate.start("rewrite the server")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "server", "routes.ts"), "export const server = 2\n", "utf8")

  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 143 })
  assert.ok(proposal)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "timeout_green")
  assert.equal(proposal.mergedCommit, undefined)
  assert.equal(await gitBranch(rig.repo), "main")
  assert.equal((await git(rig.repo, ["show", "main:src/server/routes.ts"])).ok, false)
  assert.match(rig.warnings.join("\n"), /auto-apply .* skipped: tier 1 requires reviewer/)
  assert.equal(listProposals(rig.db).length, 1)
})
