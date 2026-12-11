import assert from "node:assert/strict"
import { appendFileSync } from "node:fs"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { countRunning } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal, getProposal, parseProposalTests } from "../../src/memory/proposals.ts"
import type { Proposal } from "../../src/memory/proposals.ts"
import { DEFAULT_VERIFY_WAIT_MS, DEFAULT_VERIFY_WAIT_POLL_MS, SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

const NOW = new Date(2026, 10, 25, 14, 10, 0)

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

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-gate-wait-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "gate-wait@example.com"])
  await mustGit(repo, ["config", "user.name", "gate wait"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# gate wait\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-gate-wait-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function fakeRunner(): SelfEditRunner {
  let counter = 0
  return {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `job-${counter}` }
    },
  }
}

interface GateOpts {
  repo: string
  db: DatabaseSync
  home: string
  commands: string[]
  runningJobs?: (agentHome: string) => number
  waitMs?: number
  pollMs?: number
  warn?: (message: string) => void
}

function makeGate(opts: GateOpts): SelfEditGate {
  return new SelfEditGate({
    repoRoot: opts.repo,
    runner: fakeRunner(),
    db: opts.db,
    agentHome: opts.home,
    verifyCommands: opts.commands,
    verifyTimeoutMs: 30_000,
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: opts.warn ?? (() => {}),
    ...(opts.runningJobs !== undefined ? { runningJobs: opts.runningJobs } : {}),
    ...(opts.waitMs !== undefined ? { verifyWaitMs: opts.waitMs } : {}),
    ...(opts.pollMs !== undefined ? { verifyWaitPollMs: opts.pollMs } : {}),
  })
}

async function runGate(opts: GateOpts): Promise<Proposal> {
  const gate = makeGate(opts)
  const started = await gate.start("wait for the other jobs to finish")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(opts.repo, "change.txt"), "done\n", "utf8")
  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal, "the settle records a proposal")
  return proposal
}

function flakyOnceFail(log: string, marker: string): string {
  return `echo run >> ${log}; if [ -f ${marker} ]; then true; else touch ${marker}; false; fi`
}

async function runCount(log: string): Promise<number> {
  const text = await readFile(log, "utf8")
  return text.trim().split("\n").filter((line) => line !== "").length
}

function gateWaits(warns: string[]): string[] {
  return warns.filter((message) => message.startsWith("gate waited"))
}

function rawTestJson(db: DatabaseSync, id: string): Record<string, Record<string, unknown>> | undefined {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
    name?: unknown
  }>
  for (const table of tables) {
    const name = typeof table.name === "string" ? table.name : ""
    if (name === "" || name.startsWith("sqlite_")) continue
    const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name?: unknown }>).map((row) =>
      String(row.name ?? ""),
    )
    if (!columns.includes("tests") || !columns.includes("branch") || !columns.includes("merged_commit")) continue
    const row = db.prepare(`SELECT tests FROM "${name}" WHERE id = ?`).get(id) as { tests?: unknown } | undefined
    if (row === undefined || typeof row.tests !== "string") continue
    const parsed: unknown = JSON.parse(row.tests)
    if (typeof parsed !== "object" || parsed === null) continue
    return parsed as Record<string, Record<string, unknown>>
  }
  return undefined
}

test("the defaults are a sixty second budget and a one second poll", () => {
  assert.equal(DEFAULT_VERIFY_WAIT_MS, 60_000)
  assert.equal(DEFAULT_VERIFY_WAIT_POLL_MS, 1_000)
})

test("verify waits for the running jobs to reach zero before the first slot", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-wait-running-")
  const order = path.join(await scratch("ctrl-gate-wait-order-"), "order.log")
  const counts = [2, 2, 0]
  let calls = 0
  const warns: string[] = []
  const proposal = await runGate({
    repo,
    db,
    home,
    commands: [`echo run >> ${order}; true`],
    waitMs: 2_000,
    pollMs: 5,
    warn: (message) => warns.push(message),
    runningJobs: () => {
      appendFileSync(order, "count\n")
      const value = counts[Math.min(calls, counts.length - 1)] as number
      calls += 1
      return value
    },
  })
  assert.equal(calls, 3, "the gate counted once up front and polled twice")
  assert.deepEqual((await readFile(order, "utf8")).trim().split("\n"), ["count", "count", "count", "run"])
  const result = proposal.tests?.typecheck
  assert.equal(result?.ok, true, "the verification still runs once the jobs are gone")
  assert.equal(result?.waitedForJobs, 2, "the number of jobs it waited for is on record")
  const waitedMs = result?.waitedMs ?? 0
  assert.ok(waitedMs > 0, `a real wait is recorded, got ${waitedMs}ms`)
  assert.equal(result?.attempts, 1)
  const waits = gateWaits(warns)
  assert.equal(waits.length, 1, warns.join(" | "))
  assert.match(String(waits[0]), /^gate waited [\d.]+s for 2 running jobs$/)
})

test("the wait is bounded: jobs that never stop still let the verification run", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-bounded-")
  const warns: string[] = []
  const startedAt = Date.now()
  const proposal = await runGate({
    repo,
    db,
    home,
    commands: ["true"],
    waitMs: 60,
    pollMs: 5,
    warn: (message) => warns.push(message),
    runningJobs: () => 1,
  })
  const elapsed = Date.now() - startedAt
  const result = proposal.tests?.typecheck
  assert.equal(result?.ok, true, "the verification runs after the budget is spent")
  assert.equal(result?.attempts, 1)
  assert.equal(result?.waitedForJobs, 1)
  const waitedMs = result?.waitedMs ?? 0
  assert.ok(waitedMs >= 55, `the gate spent the injected budget, got ${waitedMs}ms`)
  assert.ok(waitedMs < 2_000, `the gate spends the budget and no more, got ${waitedMs}ms`)
  assert.ok(elapsed < 10_000, `the whole settle finished quickly, took ${elapsed}ms`)
  const waits = gateWaits(warns)
  assert.equal(waits.length, 1, warns.join(" | "))
  assert.match(String(waits[0]), /^gate waited [\d.]+s for 1 running jobs, 1 still running — verifying anyway$/)
})

test("a slot that fails once and passes on the retry records attempts 2", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-flake-")
  const side = await scratch("ctrl-gate-flake-side-")
  const log = path.join(side, "log")
  const proposal = await runGate({
    repo,
    db,
    home,
    commands: ["true", flakyOnceFail(log, path.join(side, "marker"))],
  })
  assert.equal(await runCount(log), 2, "the flaked slot ran twice")
  const unit = proposal.tests?.unit
  assert.equal(unit?.ok, true, "the retry still turns the slot green")
  assert.equal(unit?.attempts, 2, "the flaked first attempt is on record")
  assert.equal(proposal.tests?.typecheck?.attempts, 1)
  assert.equal(proposal.status, "open")
})

test("a slot that passes first time records attempts 1 and no wait", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-single-")
  const proposal = await runGate({ repo, db, home, commands: ["true", "true"] })
  for (const slot of ["typecheck", "unit"]) {
    const result = proposal.tests?.[slot]
    assert.equal(result?.ok, true, slot)
    assert.equal(result?.attempts, 1, `${slot} ran once`)
    assert.equal(result?.waitedMs, 0, `${slot} recorded no wait`)
    assert.equal(result?.waitedForJobs, 0, `${slot} waited for no jobs`)
  }
})

test("the wait and the attempts land in the stored tests json", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-db-")
  const side = await scratch("ctrl-gate-db-side-")
  let calls = 0
  const proposal = await runGate({
    repo,
    db,
    home,
    commands: ["true", flakyOnceFail(path.join(side, "log"), path.join(side, "marker"))],
    waitMs: 2_000,
    pollMs: 5,
    runningJobs: () => {
      calls += 1
      return calls === 1 ? 3 : 0
    },
  })
  const raw = rawTestJson(db, proposal.id)
  assert.ok(raw !== undefined, "the proposals row holds a tests json")
  assert.equal(raw.typecheck?.attempts, 1)
  assert.equal(raw.typecheck?.waitedForJobs, 3)
  assert.equal(raw.unit?.attempts, 2)
  assert.equal(raw.unit?.waitedForJobs, 3)
  assert.equal(typeof raw.unit?.waitedMs, "number")
  assert.ok(Number(raw.unit?.waitedMs) > 0, "the stored wait is not zero")
  assert.equal(raw.typecheck?.waitedMs, raw.unit?.waitedMs, "the wait is one run level fact for every slot")
  const reread = getProposal(db, proposal.id)
  assert.equal(reread?.tests?.unit?.attempts, 2, "the row reads back with the attempts")
  assert.equal(reread?.tests?.typecheck?.waitedForJobs, 3)
})

test("a deterministic typecheck never retries and stays at attempts 1", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-typecheck-")
  const side = await scratch("ctrl-gate-typecheck-side-")
  const log = path.join(side, "log")
  const proposal = await runGate({ repo, db, home, commands: [`echo run >> ${log}; false`] })
  assert.equal(await runCount(log), 1, "typecheck runs exactly once")
  const result = proposal.tests?.typecheck
  assert.equal(result?.ok, false, "the red typecheck stays red")
  assert.equal(result?.attempts, 1)
  assert.match(String(result?.output), /exit 1/)
  assert.equal(proposal.status, "failed")
})

test("a red slot still fails the proposal and keeps its output", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-red-")
  const proposal = await runGate({
    repo,
    db,
    home,
    commands: ["true", "echo boom; false"],
  })
  assert.equal(proposal.tests?.typecheck?.ok, true)
  const unit = proposal.tests?.unit
  assert.equal(unit?.ok, false, "a permanently red slot is still red")
  assert.equal(unit?.attempts, 2, "it was retried exactly once")
  assert.match(String(unit?.output), /boom/)
  assert.equal(proposal.status, "failed")
  assert.equal(proposal.reason, "verification_failed")
})

test("a counting failure never fails the gate and never adds a wait", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-throw-")
  const warns: string[] = []
  const proposal = await runGate({
    repo,
    db,
    home,
    commands: ["true"],
    warn: (message) => warns.push(message),
    runningJobs: () => {
      throw new Error("the jobs directory exploded")
    },
  })
  const result = proposal.tests?.typecheck
  assert.equal(result?.ok, true, "the verification still ran")
  assert.equal(result?.waitedMs, 0)
  assert.equal(result?.waitedForJobs, 0)
  assert.equal(proposal.status, "open")
  assert.equal(warns.filter((message) => message.includes("could not count the running jobs")).length, 1, warns.join(" | "))
})

test("an idle home uses the real counter and skips the wait without logging", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-gate-idle-")
  assert.equal(countRunning(home), 0, "the fixture home has no running jobs")
  const warns: string[] = []
  const proposal = await runGate({ repo, db, home, commands: ["true"], warn: (message) => warns.push(message) })
  assert.equal(proposal.tests?.typecheck?.ok, true)
  assert.equal(proposal.tests?.typecheck?.waitedMs, 0)
  assert.equal(proposal.tests?.typecheck?.waitedForJobs, 0)
  assert.deepEqual(gateWaits(warns), [], "no wait happened, so nothing is logged")
})

test("a stored proposal without the new fields reads back without inventing them", async () => {
  const db = await makeDb()
  createProposal(db, {
    id: "legacy",
    branch: "self/legacy",
    base: "main",
    task: "an old proposal",
    tests: { typecheck: { ok: true, durationMs: 5 } },
  })
  const stored = getProposal(db, "legacy")
  assert.equal(stored?.tests?.typecheck?.ok, true)
  assert.equal(stored?.tests?.typecheck?.attempts, undefined)
  assert.equal(stored?.tests?.typecheck?.waitedMs, undefined)
  assert.equal(stored?.tests?.typecheck?.waitedForJobs, undefined)
  assert.deepEqual(parseProposalTests('{"typecheck":{"ok":true,"durationMs":5}}'), { typecheck: { ok: true } })
  assert.deepEqual(parseProposalTests('{"unit":{"ok":false,"output":"boom"}}'), {
    unit: { ok: false, output: "boom" },
  })
  assert.deepEqual(parseProposalTests('{"unit":{"ok":true,"attempts":7,"waitedMs":"soon","waitedForJobs":null}}'), {
    unit: { ok: true },
  })
})
