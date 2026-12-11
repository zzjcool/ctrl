import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { claimPendingEdit } from "../../src/memory/pending-edits.ts"
import { createProposal, getProposal } from "../../src/memory/proposals.ts"
import { parseNameStatus } from "../../src/selfedit/apply.ts"
import { GateError, SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { GIT_HARDENING_ARGS, git, gitDiffNameStatus } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {

    }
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
  const repo = await scratch("ctrl-lock-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "lock@example.com"])
  await mustGit(repo, ["config", "user.name", "lock"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# lock\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-lock-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const NOW = new Date(2026, 10, 21, 16, 2, 3)

const GREEN = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

function runner(reply: () => { ok: boolean; output: string; id?: string }): SelfEditRunner {
  return { delegate: () => reply() }
}

function gateFor(opts: {
  repo: string
  db: DatabaseSync
  home?: string
  runner?: SelfEditRunner
  worktree?: boolean
}): SelfEditGate {
  return new SelfEditGate({
    repoRoot: opts.repo,
    runner: opts.runner ?? runner(() => ({ ok: true, output: "started", id: "job-1" })),
    db: opts.db,
    ...(opts.home !== undefined ? { agentHome: opts.home } : {}),
    verifyCommands: ["true"],
    worktree: opts.worktree === true,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
}

async function branchWithFile(repo: string, branch: string, file: string, body: string): Promise<string> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, file), body, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `change on ${branch}`])
  const sha = (await mustGit(repo, ["rev-parse", "HEAD"])).trim()
  await mustGit(repo, ["checkout", "-q", "main"])
  return sha
}

test("a green settle stores the branch head it verified", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = gateFor({ repo, db })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "answer.txt"), "42\n", "utf8")
  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.equal(proposal?.status, "open")
  const head = (await mustGit(repo, ["rev-parse", started.branch ?? ""])).trim()
  assert.equal(proposal?.verifiedHeadSha, head, "the verified head is the branch head after the settle commit")
  assert.equal(getProposal(db, proposal?.id ?? "")?.verifiedHeadSha, head, "the head survives the round trip")
})

test("a settle that is not green stores no verified head", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const red = new SelfEditGate({
    repoRoot: repo,
    runner: runner(() => ({ ok: true, output: "started", id: "job-red" })),
    db,
    verifyCommands: ["false"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const started = await red.start("break the build")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "broken.txt"), "oops\n", "utf8")
  const proposal = await red.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.equal(proposal?.status, "failed")
  assert.equal(proposal?.verifiedHeadSha, undefined, "a red branch has no verified head")
})

test("two concurrent applies are serialized and the second one is refused cleanly", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const head = await branchWithFile(repo, "self/20261121-160203", "answer.txt", "42\n")
  createProposal(db, {
    id: "20261121-160203",
    branch: "self/20261121-160203",
    base: "main",
    task: "add the answer file",
    status: "open",
    tests: GREEN,
    verifiedHeadSha: head,
  })
  const gate = gateFor({ repo, db })
  const [first, second] = await Promise.allSettled([
    gate.apply("20261121-160203"),
    gate.apply("20261121-160203"),
  ])
  assert.equal(first.status, "fulfilled", first.status === "rejected" ? String(first.reason) : "")
  assert.equal(second.status, "rejected")
  const reason = second.status === "rejected" ? second.reason : undefined
  assert.ok(reason instanceof GateError, `the refusal is a GateError: ${String(reason)}`)
  if (!(reason instanceof GateError)) return
  assert.equal(reason.status, 409)
  assert.match(reason.message, /is applied/, "the second apply reads the applied row, not a concurrent merge")
  assert.equal(getProposal(db, "20261121-160203")?.status, "applied")
  const merged = (await mustGit(repo, ["show", "main:answer.txt"])).trim()
  assert.equal(merged, "42", "the change is merged into the base branch exactly once")
})

test("an apply that owns the settling job is not blocked by its own pending row", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const head = await branchWithFile(repo, "self/20261121-160203", "answer.txt", "42\n")
  createProposal(db, {
    id: "20261121-160203",
    branch: "self/20261121-160203",
    base: "main",
    task: "add the answer file",
    status: "open",
    tests: GREEN,
    verifiedHeadSha: head,
  })
  claimPendingEdit(db, {
    proposalId: "20261121-160203",
    jobId: "job-own",
    branch: "self/20261121-160203",
    base: "main",
    task: "add the answer file",
    createdAt: NOW.toISOString(),
    phase: "settling",
  })
  const gate = gateFor({ repo, db })
  await assert.rejects(() => gate.apply("20261121-160203"), /still running \(job-own\)/)
  const applied = await gate.apply("20261121-160203", { ownJobId: "job-own" })
  assert.equal(applied.status, "applied")
})

test("a merge in flight counts as busy and a start cannot slip in", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const head = await branchWithFile(repo, "self/20261121-160203", "answer.txt", "42\n")
  createProposal(db, {
    id: "20261121-160203",
    branch: "self/20261121-160203",
    base: "main",
    task: "add the answer file",
    status: "open",
    tests: GREEN,
    verifiedHeadSha: head,
  })
  const gate = gateFor({ repo, db })
  const applying = gate.apply("20261121-160203")
  assert.equal(gate.busy, true, "an in-flight merge is visible to busy")
  const refused = await gate.start("another edit")
  assert.equal(refused.ok, false, "a start cannot slip in beside a merge")
  assert.match(refused.output, /a proposal merge/)
  await applying
  assert.equal(getProposal(db, "20261121-160203")?.status, "applied")
})

test("an apply refuses a branch that moved after verification", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await branchWithFile(repo, "self/20261121-160203", "answer.txt", "42\n")
  createProposal(db, {
    id: "20261121-160203",
    branch: "self/20261121-160203",
    base: "main",
    task: "add the answer file",
    status: "open",
    tests: GREEN,
    verifiedHeadSha: "0000000000000000000000000000000000000000",
  })
  const gate = gateFor({ repo, db })
  await assert.rejects(() => gate.apply("20261121-160203"), /moved after verification/)
  assert.equal(getProposal(db, "20261121-160203")?.status, "open", "a refused apply leaves the proposal open")
})

test("an apply refuses a proposal that was built on another base branch", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await branchWithFile(repo, "self/20261121-160203", "answer.txt", "42\n")
  createProposal(db, {
    id: "20261121-160203",
    branch: "self/20261121-160203",
    base: "release",
    task: "add the answer file",
    status: "open",
    tests: GREEN,
  })
  const gate = gateFor({ repo, db })
  await assert.rejects(() => gate.apply("20261121-160203"), /was built on release/)
})

test("self_edit refuses to start from a branch that is not the base branch", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["checkout", "-q", "-b", "feature"])
  const gate = gateFor({ repo, db })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, false)
  assert.match(started.output, /self_edit starts from main/)
  assert.equal(await mustGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).then((head) => head.trim()), "feature")
})

test("every git call disables quotePath so non-ascii paths stay readable", async () => {
  assert.ok(
    GIT_HARDENING_ARGS.includes("core.quotePath=false"),
    `the hardening args carry core.quotePath=false: ${GIT_HARDENING_ARGS.join(" ")}`,
  )
  const repo = await makeRepo()
  await mustGit(repo, ["checkout", "-q", "-b", "self/non-ascii"])
  await writeFile(path.join(repo, "中文文件.txt"), "ok\n", "utf8")
  await mustGit(repo, ["add", "中文文件.txt"])
  await mustGit(repo, ["commit", "-q", "-m", "add non-ascii file"])
  await mustGit(repo, ["checkout", "-q", "main"])
  const diff = await gitDiffNameStatus(repo, "main", "self/non-ascii")
  assert.equal(diff.ok, true, diff.stderr)
  const entries = parseNameStatus(diff.stdout)
  assert.deepEqual(
    entries.map((entry) => entry.to),
    ["中文文件.txt"],
    `expected unquoted UTF-8 path, got: ${JSON.stringify(diff.stdout)}`,
  )
})

test("isBusyForRestart stays true throughout an active settle and verify", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: runner(() => ({ ok: true, output: "started", id: "job-verify" })),
    db,
    verifyCommands: ["node -e \"setTimeout(() => {}, 250)\""],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const started = await gate.start("slow verify task")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "slow.txt"), "ok\n", "utf8")
  const settling = gate.handleExit({ id: started.jobId ?? "", code: 0 })
  const observedBusy = gate.isBusyForRestart()
  const proposal = await settling
  assert.equal(observedBusy, true, "isBusyForRestart must stay true while verify/settle is running")
  assert.equal(proposal?.status, "open")
  assert.equal(gate.isBusyForRestart(), false, "isBusyForRestart clears once settle finishes")
})
