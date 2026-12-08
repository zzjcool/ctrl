import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal, getProposal } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { GateError, SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranch, gitRevParse, gitWorktreeList } from "../../src/selfedit/git.ts"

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
  const repo = await scratch("ctrl-slots-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "slots@example.com"])
  await mustGit(repo, ["config", "user.name", "slots"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await mkdir(path.join(repo, "src", "web", "public"), { recursive: true })
  await writeFile(path.join(repo, "README.md"), "# slots\n", "utf8")
  await writeFile(path.join(repo, "src", "web", "public", "app.js"), "export const style = 1\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-slots-db-")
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

const NOW = new Date(2026, 10, 25, 12, 0, 0)

function tickingClock(): () => Date {
  let tick = 0
  return () => {
    tick += 1
    return new Date(NOW.getTime() + tick * 1_000)
  }
}

function fakeRunner(): SelfEditRunner & { calls: Array<{ task: string; cwd?: string }> } {
  const calls: Array<{ task: string; cwd?: string }> = []
  let counter = 0
  return {
    calls,
    delegate(input) {
      calls.push({ task: input.task, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) })
      counter += 1
      return { ok: true, output: "started", id: `20261125T120000Z-slot${counter}` }
    },
  }
}

interface Rig {
  gate: SelfEditGate
  repo: string
  db: DatabaseSync
  warnings: string[]
}

async function rig(opts: { worktree?: boolean; slots?: number; commands?: string[] } = {}): Promise<Rig> {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-slots-home-")
  const warnings: string[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    agentHome,
    verifyCommands: opts.commands ?? ["true", "true", "true", "true"],
    worktree: opts.worktree !== false,
    ...(opts.slots !== undefined ? { maxDevSlots: opts.slots } : {}),
    now: tickingClock(),
    restart: () => {},
    warn: (message) => warnings.push(message),
    experience: async () => ({ ok: true }),
  })
  return { gate, repo, db, warnings }
}

async function seedBranch(repo: string, branch: string, files: Record<string, string>): Promise<void> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true })
    await writeFile(path.join(repo, name), body, "utf8")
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

test("worktree slots run two self-edits at once and worktree:false keeps the single slot", async () => {
  const parallel = await rig({ worktree: true, slots: 2 })
  const first = await parallel.gate.start("first edit")
  const second = await parallel.gate.start("second edit")
  assert.equal(first.ok, true, first.output)
  assert.equal(second.ok, true, second.output)
  assert.notEqual(first.branch, second.branch)
  assert.notEqual(first.worktree, second.worktree)

  const single = await rig({ worktree: false })
  const one = await single.gate.start("only edit")
  assert.equal(one.ok, true, one.output)
  const two = await single.gate.start("second in a single slot")
  assert.equal(two.ok, false)
  assert.match(two.output, /still running/)
})

test("the dev slot cap refuses the next start only once every slot is busy", async () => {
  const { gate } = await rig({ worktree: true, slots: 1 })
  const first = await gate.start("first edit")
  assert.equal(first.ok, true, first.output)
  const second = await gate.start("second edit")
  assert.equal(second.ok, false)
  assert.match(second.output, /still running/)
  assert.match(second.output, /1\/1 worktree slots are busy/)
})

test("an apply is not blocked by a running dev slot in worktree mode", async () => {
  const { gate, repo, db } = await rig({ worktree: true })
  const started = await gate.start("long dev job")
  assert.equal(started.ok, true, started.output)
  await seedBranch(repo, "self/ready", { "src/web/public/extra.js": "export const extra = 1\n" })
  seedProposal(db, "ready", "self/ready")

  const applied = await gate.apply("ready")
  assert.equal(applied.status, "applied")
  assert.equal((await readFile(path.join(repo, "src", "web", "public", "extra.js"), "utf8")).trim(), "export const extra = 1")
  assert.equal((await mustGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "main")
})

test("a branch behind main is integrated in a temporary worktree and verified before it lands", async () => {
  const marker = path.join(await scratch("ctrl-slots-marker-"), "runs.log")
  const { gate, repo, db, warnings } = await rig({
    worktree: true,
    commands: [`echo run >> ${marker}`, `echo run >> ${marker}`, `echo run >> ${marker}`, `echo run >> ${marker}`],
  })
  await seedBranch(repo, "self/behind", { "src/web/public/app.js": "export const style = 2\n" })
  seedProposal(db, "behind", "self/behind")
  await writeFile(path.join(repo, "README.md"), "# main moved\n", "utf8")
  await mustGit(repo, ["commit", "-q", "-am", "main moved"])

  const applied = await gate.apply("behind")
  assert.equal(applied.status, "applied")
  assert.match(await mustGit(repo, ["log", "-1", "--pretty=%s"]), /^self-edit: merge self\/behind/)
  assert.equal((await readFile(path.join(repo, "src", "web", "public", "app.js"), "utf8")).trim(), "export const style = 2")
  assert.equal((await readFile(marker, "utf8")).trim().split("\n").length, 4, "the integration worktree ran all four slots")

  const rows = db.prepare("SELECT * FROM self_merge_audit").all() as Array<Record<string, unknown>>
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verify_result, "integration typecheck=ok unit=ok e2e=ok contract=ok")
  assert.equal(rows[0].branch_deleted_at, applied.appliedAt)
  assert.equal((await gitWorktreeList(repo))?.length, 1, "the temporary integration worktree is gone")
  assert.doesNotMatch(warnings.join("\n"), /integration verification on main failed/)
})

test("a red integration run refuses cleanly, leaves main untouched and keeps the proposal open", async () => {
  const { gate, repo, db } = await rig({ worktree: true, commands: ["true", "false", "true", "true"] })
  await seedBranch(repo, "self/redgreen", { "src/web/public/app.js": "export const style = 3\n" })
  seedProposal(db, "redgreen", "self/redgreen")
  await writeFile(path.join(repo, "README.md"), "# main moved\n", "utf8")
  await mustGit(repo, ["commit", "-q", "-am", "main moved"])
  const before = (await mustGit(repo, ["rev-parse", "main"])).trim()

  await assert.rejects(
    () => gate.apply("redgreen"),
    (error: unknown) => {
      assert.ok(error instanceof GateError)
      assert.equal(error.status, 409)
      assert.match(error.message, /failed the integration verification on main: unit/)
      return true
    },
  )
  assert.equal((await mustGit(repo, ["rev-parse", "main"])).trim(), before, "main never moved")
  assert.equal((await readFile(path.join(repo, "src", "web", "public", "app.js"), "utf8")).trim(), "export const style = 1")
  assert.equal(getProposal(db, "redgreen")?.status, "open")
  const rows = db.prepare("SELECT * FROM self_merge_audit").all()
  assert.deepEqual(rows, [])
  assert.equal((await gitWorktreeList(repo))?.length, 1, "the temporary integration worktree is gone")
})

test("a conflicting integration merge refuses with the merge message and removes the temporary worktree", async () => {
  const { gate, repo, db } = await rig({ worktree: true })
  await seedBranch(repo, "self/conflict", { "README.md": "# branch\n" })
  seedProposal(db, "conflict", "self/conflict")
  await writeFile(path.join(repo, "README.md"), "# main\n", "utf8")
  await mustGit(repo, ["commit", "-q", "-am", "main rewrite"])
  const before = (await mustGit(repo, ["rev-parse", "main"])).trim()

  await assert.rejects(
    () => gate.apply("conflict"),
    (error: unknown) => {
      assert.ok(error instanceof GateError)
      assert.equal(error.status, 409)
      assert.match(error.message, /merge of self\/conflict failed: \S/)
      assert.match(error.message, /merge of self\/conflict failed:.*README\.md/)
      return true
    },
  )
  assert.equal((await mustGit(repo, ["rev-parse", "main"])).trim(), before)
  assert.equal((await readFile(path.join(repo, "README.md"), "utf8")).trim(), "# main")
  assert.equal(getProposal(db, "conflict")?.status, "open")
  assert.equal((await gitWorktreeList(repo))?.length, 1)
})

test("two parallel worktree starts within the same wall-clock second get distinct branches and worktrees", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const agentHome = await scratch("ctrl-slots-same-sec-")
  const fixedNow = new Date(2026, 10, 25, 12, 0, 0)
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    agentHome,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: true,
    maxDevSlots: 3,
    now: () => fixedNow,
    restart: () => {},
    warn: () => {},
    experience: async () => ({ ok: true }),
  })
  const first = await gate.start("first task")
  const second = await gate.start("second task")
  assert.equal(first.ok, true, first.output)
  assert.equal(second.ok, true, second.output)
  assert.notEqual(first.branch, second.branch)
  assert.notEqual(first.worktree, second.worktree)
  assert.equal(first.branch, "self/20261125-120000")
  assert.equal(second.branch, "self/20261125-120000-2")
})

test("a branch that already contains main merges directly without a second verification", async () => {
  const marker = path.join(await scratch("ctrl-slots-direct-"), "runs.log")
  const { gate, repo, db } = await rig({ worktree: true, commands: [`echo run >> ${marker}`, "true", "true", "true"] })
  await seedBranch(repo, "self/uptodate", { "src/web/public/direct.js": "export const direct = 1\n" })
  seedProposal(db, "uptodate", "self/uptodate")

  const applied = await gate.apply("uptodate")
  assert.equal(applied.status, "applied")
  const rows = db.prepare("SELECT * FROM self_merge_audit").all() as Array<Record<string, unknown>>
  assert.equal(rows[0].verify_result, "typecheck=ok unit=ok e2e=ok contract=ok")
  assert.equal((await gitRevParse(repo, "main")) !== undefined, true)
  assert.equal(await gitBranch(repo), "main")
})
