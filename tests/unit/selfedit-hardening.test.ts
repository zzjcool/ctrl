import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, realpathSync, symlinkSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { claimPendingEdit, getPendingEdit, listPendingEdits } from "../../src/memory/pending-edits.ts"
import { SelfEditGate, SETTLE_REFUSED_CODE, GateError, isSettleRefused, type SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

const NOW = new Date(2026, 10, 22, 9, 30, 0)

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {

    }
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
  const repo = await scratch("ctrl-hardening-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "hardening@example.com"])
  await mustGit(repo, ["config", "user.name", "hardening"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# hardening\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-hardening-home-")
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

function makeGate(opts: {
  repo: string
  db?: DatabaseSync
  home?: string
  warn?: (message: string) => void
  worktree?: boolean
}): SelfEditGate {
  return new SelfEditGate({
    repoRoot: opts.repo,
    runner: fakeRunner(),
    verifyCommands: ["true"],
    worktree: opts.worktree ?? true,
    now: () => NOW,
    restart: () => {},
    warn: opts.warn ?? (() => {}),
    ...(opts.db !== undefined ? { db: opts.db } : {}),
    ...(opts.home !== undefined ? { agentHome: opts.home } : {}),
  })
}

interface DropWorktreeAccess {
  dropWorktree(root: string): Promise<void>
}

async function dropWorktreeDirect(gate: SelfEditGate, root: string): Promise<void> {
  await (gate as unknown as DropWorktreeAccess).dropWorktree(root)
}

interface GitSpy {
  bin: string
  log: string
  calls: () => Promise<string[]>
}

async function gitSpy(opts: { failWorktreeList?: boolean } = {}): Promise<GitSpy> {
  const bin = await scratch("ctrl-hardening-spy-")
  const log = path.join(bin, "calls.log")
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
  assert.notEqual(real, "", "a real git must be on PATH")
  const shim = path.join(bin, "git")
  const guard = opts.failWorktreeList === true ? `case "$*" in\n  *"worktree list"*) exit 1 ;;\nesac\n` : ""
  await writeFile(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n${guard}exec "${real}" "$@"\n`, "utf8")
  chmodSync(shim, 0o755)
  return {
    bin,
    log,
    calls: async () => {
      if (!existsSync(log)) return []
      const text = await readFile(log, "utf8")
      return text.split("\n").filter((line) => line !== "")
    },
  }
}

async function withGitSpy<T>(spy: GitSpy, run: () => Promise<T>): Promise<T> {
  const original = process.env.PATH
  try {
    process.env.PATH = `${spy.bin}${path.delimiter}${original ?? ""}`
    return await run()
  } finally {
    process.env.PATH = original
  }
}

async function withoutWorktreeColumn(db: DatabaseSync): Promise<void> {
  db.exec("ALTER TABLE self_edit_pending DROP COLUMN worktree")
  const columns = (db.prepare("PRAGMA table_info(self_edit_pending)").all() as Array<Record<string, unknown>>).map(
    (row) => String(row.name ?? ""),
  )
  assert.deepEqual(columns.includes("worktree"), false, "the fixture table really has no worktree column")
}

interface LostWorktree {
  repo: string
  db: DatabaseSync
  branch: string
  worktree: string
  jobId: string
}

async function lostWorktree(opts: { recordWorktree?: boolean; forgetInGit?: boolean } = {}): Promise<LostWorktree> {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-hardening-lost-")
  const branch = "self/20261122-093000"
  const worktree = path.join(home, "worktrees", branch)
  await mustGit(repo, ["worktree", "add", "-q", "-b", branch, worktree, "HEAD"])
  await writeFile(path.join(worktree, "answer.txt"), "42\n", "utf8")
  const jobId = "job-lost-worktree"
  claimPendingEdit(db, {
    proposalId: "20261122-093000",
    jobId,
    branch,
    base: "main",
    task: "add the answer file",
    createdAt: NOW.toISOString(),
    ...(opts.recordWorktree === true ? { worktree } : {}),
  })
  if (opts.forgetInGit === true) await rm(path.join(repo, ".git", "worktrees"), { recursive: true, force: true })
  return { repo, db, branch, worktree, jobId }
}

test("a symlinked repo root never gets removed as a worktree", async () => {
  const repo = await makeRepo()
  const alias = path.join(await scratch("ctrl-hardening-link-"), "repo-link")
  symlinkSync(repo, alias, "dir")
  const real = realpathSync(repo)
  assert.notEqual(real, alias, "the symlink and the real path are different strings")

  const warns: string[] = []
  const gate = makeGate({ repo: alias, warn: (message) => warns.push(message) })
  const spy = await gitSpy()
  const original = process.env.PATH
  try {
    process.env.PATH = `${spy.bin}${path.delimiter}${original ?? ""}`
    await dropWorktreeDirect(gate, real)
  } finally {
    process.env.PATH = original
  }

  const calls = await spy.calls()
  assert.deepEqual(calls.filter((call) => call.includes("worktree remove")), [], `git worktree remove ran: ${calls.join(" | ")}`)
  assert.deepEqual(warns, [], "no worktree removal is attempted for the main repo")
  assert.equal(existsSync(path.join(repo, "README.md")), true, "the main repo is still on disk")
  assert.equal((await mustGit(repo, ["worktree", "list", "--porcelain"])).includes("worktree "), true)
})

test("a real linked worktree is still removed after a green settle", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-hardening-settle-")
  const gate = makeGate({ repo, db, home })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  const worktree = started.worktree
  assert.ok(worktree !== undefined, "the gate runs the worker in a worktree")

  await writeFile(path.join(worktree, "answer.txt"), "42\n", "utf8")
  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)
  assert.equal(proposal.status, "open")
  assert.equal(existsSync(worktree), false, "a settled worktree is removed")
  assert.equal((await mustGit(repo, ["show", `${started.branch}:answer.txt`])).trim(), "42")
})

test("claiming a pending edit survives a table without the worktree column", async () => {
  const db = await makeDb()
  await withoutWorktreeColumn(db)

  claimPendingEdit(
    db,
    {
      proposalId: "degraded",
      jobId: "job-degraded",
      branch: "self/degraded",
      base: "main",
      task: "degraded task",
      createdAt: NOW.toISOString(),
      worktree: "/tmp/ctrl-worktree-degraded",
    },
    { warn: () => {} },
  )

  const stored = getPendingEdit(db, "job-degraded")
  assert.equal(stored?.branch, "self/degraded")
  assert.equal(stored?.task, "degraded task")
  assert.equal(stored?.worktree, undefined, "the worktree path cannot be stored without the column")
})

test("a degraded claim warns and still keeps the pending row on disk", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await withoutWorktreeColumn(db)
  const home = await scratch("ctrl-hardening-warn-")
  const warns: string[] = []
  const gate = makeGate({ repo, db, home, warn: (message) => warns.push(message) })

  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  assert.equal(warns.filter((message) => message.includes("no worktree column")).length, 1, warns.join("\n"))
  assert.equal(warns.some((message) => message.includes("could not claim")), false, warns.join("\n"))
  const rows = listPendingEdits(db)
  assert.equal(rows.length, 1, "the job is still recoverable after a restart")
  assert.equal(rows[0]?.jobId, started.jobId)
  assert.equal(rows[0]?.worktree, undefined)
})

test("the worktree path is stored when the column exists", async () => {
  const db = await makeDb()
  claimPendingEdit(db, {
    proposalId: "stored",
    jobId: "job-stored",
    branch: "self/stored",
    base: "main",
    task: "stored task",
    createdAt: NOW.toISOString(),
    worktree: "/tmp/ctrl-worktree-stored",
  })
  assert.equal(getPendingEdit(db, "job-stored")?.worktree, "/tmp/ctrl-worktree-stored")
})

test("settle finds the worktree through git when the pending row has no worktree path", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-hardening-recover-")
  const file = memoryDbPath(await scratch("ctrl-hardening-recover-db-"))
  const first = openMemoryDb(file)
  dbs.push(first)
  await withoutWorktreeColumn(first)
  const before = makeGate({ repo, db: first, home })
  const started = await before.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  const worktree = started.worktree
  assert.ok(worktree !== undefined)
  await writeFile(path.join(worktree, "answer.txt"), "42\n", "utf8")
  assert.deepEqual(
    listPendingEdits(first).map((row) => row.worktree),
    [undefined],
    "the degraded claim drops the worktree path",
  )

  dbs.splice(dbs.indexOf(first), 1)
  first.close()
  const second = new DatabaseSync(file)
  dbs.push(second)
  const after = makeGate({ repo, db: second, home })
  const proposal = await after.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)
  assert.equal(proposal.status, "open")
  assert.notEqual(proposal.reason, "no_changes", "the settle found the worktree through git")
  assert.equal((await mustGit(repo, ["show", `${started.branch}:answer.txt`])).trim(), "42")
  assert.equal(existsSync(worktree), false, "the worktree is settled and removed")
})

test("settle is refused, and the live repo is never checked out, when the worktree cannot be located", async () => {
  const fixture = await lostWorktree({ forgetInGit: true })
  const gate = makeGate({ repo: fixture.repo, db: fixture.db, worktree: true })
  const spy = await gitSpy()
  const baseHead = (await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim()
  assert.equal(
    (await mustGit(fixture.repo, ["worktree", "list", "--porcelain"])).includes(fixture.branch),
    false,
    "git knows no worktree for the branch",
  )
  assert.equal(listPendingEdits(fixture.db)[0]?.worktree, undefined, "the pending row never stored a worktree path")
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.deepEqual(
    calls.filter((call) => call.includes(`checkout ${fixture.branch}`)),
    [],
    `git checkout ${fixture.branch} ran in the live repo: ${calls.join(" | ")}`,
  )
  assert.deepEqual(calls.filter((call) => call.includes("add -A")), [], `git add -A ran: ${calls.join(" | ")}`)
  assert.deepEqual(calls.filter((call) => call.includes("commit -m")), [], `git commit ran: ${calls.join(" | ")}`)
  const checkouts = calls.filter((call) => call.includes("checkout "))
  assert.deepEqual(
    checkouts.filter((call) => !call.endsWith(" checkout main")),
    [],
    `the only checkout is the return to the base branch: ${checkouts.join(" | ")}`,
  )
  assert.ok(proposal !== undefined, "the refused settle is still recorded as a proposal")
  assert.equal(proposal.status, "failed")
  assert.notEqual(proposal.reason, "no_changes", "a refused settle must not look like a worker that produced nothing")
  assert.equal(proposal.reason, "settle_refused", "the refusal is the gate's failure, not the worker's")
  const error = String(proposal.error ?? "")
  assert.ok(error.includes(fixture.branch), `the error names the branch: ${error}`)
  assert.match(error, /no worktree/)
  assert.match(error, /reclaimed/)
  assert.match(error, /may still be on disk/)
  assert.deepEqual(listPendingEdits(fixture.db), [], "the refused settle still releases the pending row")
  assert.equal((await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim(), baseHead, "the live repo HEAD never moved")
  assert.equal((await mustGit(fixture.repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "main")
})

test("a settle refusal is recognized by its code, never by its message", () => {
  assert.equal(isSettleRefused(new GateError(409, "some unrelated gate problem")), false, "a plain GateError is not a refusal")
  assert.equal(isSettleRefused(new GateError(503, "the memory database is unavailable")), false)
  assert.equal(
    isSettleRefused(new Error("refusing to settle self/20261122-093000: no worktree for that branch could be found")),
    false,
    "the refusal text alone must not be enough — it has to come from the gate",
  )
  assert.equal(isSettleRefused(undefined), false)
  assert.equal(isSettleRefused("settle_refused"), false, "a bare string is not a refusal")
  assert.equal(isSettleRefused(new GateError(409, "refusing to settle", SETTLE_REFUSED_CODE)), true)
})

test("a worker that really failed keeps worker_failed instead of settle_refused", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-hardening-crash-")
  const gate = makeGate({ repo, db, home })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  const worktree = started.worktree
  assert.ok(worktree !== undefined, "the gate runs the worker in a worktree")
  await writeFile(path.join(worktree, "answer.txt"), "42\n", "utf8")
  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 1 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "failed")
  assert.equal(proposal.reason, "worker_failed")
  assert.match(String(proposal.error ?? ""), /exited with code 1/)
  assert.equal(existsSync(worktree), false, "the settle still ran and cleaned up the worktree")
})

test("a gate with worktree disabled still settles in the live repo when git knows no worktree", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gate = makeGate({ repo, db, worktree: false })
  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  assert.equal(started.worktree, undefined, "a worktree-disabled gate hands the worker the live repo")
  assert.ok(started.branch !== undefined)
  await mustGit(repo, ["checkout", "-q", "main"])
  assert.equal(
    (await mustGit(repo, ["worktree", "list", "--porcelain"])).includes(started.branch),
    false,
    "no worktree holds the branch",
  )
  await writeFile(path.join(repo, "answer.txt"), "42\n", "utf8")

  const spy = await gitSpy()
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: started.jobId ?? "", code: 0 }))
  const calls = await spy.calls()
  assert.ok(
    calls.some((call) => call.includes(`checkout ${started.branch}`)),
    `a worktree-disabled gate checks the branch out in the live repo: ${calls.join(" | ")}`,
  )
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "green")
  assert.equal((await mustGit(repo, ["show", `${started.branch}:answer.txt`])).trim(), "42")
})

test("settle uses the recorded worktree path when git cannot name the branch holder", async () => {
  const fixture = await lostWorktree({ recordWorktree: true })
  const gate = makeGate({ repo: fixture.repo, db: fixture.db })
  const spy = await gitSpy({ failWorktreeList: true })
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.deepEqual(
    calls.filter((call) => call.includes(`checkout ${fixture.branch}`)),
    [],
    `the live repo was checked out: ${calls.join(" | ")}`,
  )
  assert.ok(calls.some((call) => call.includes("add -A")), `the worktree change is staged: ${calls.join(" | ")}`)
  assert.ok(calls.some((call) => call.includes("commit -m")), `the worktree change is committed: ${calls.join(" | ")}`)
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "green")
  assert.equal((await mustGit(fixture.repo, ["show", `${fixture.branch}:answer.txt`])).trim(), "42")
  assert.equal(existsSync(fixture.worktree), false, "a settled worktree is removed")
})

test("settle uses the git-located worktree without touching the live repo", async () => {
  const fixture = await lostWorktree()
  const gate = makeGate({ repo: fixture.repo, db: fixture.db })
  const spy = await gitSpy()
  const baseHead = (await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim()
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.ok(calls.some((call) => call.includes("worktree list")), "the holder is looked up through git")
  assert.deepEqual(
    calls.filter((call) => call.includes(`checkout ${fixture.branch}`)),
    [],
    `the live repo was checked out: ${calls.join(" | ")}`,
  )
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "green")
  assert.equal((await mustGit(fixture.repo, ["show", `${fixture.branch}:answer.txt`])).trim(), "42")
  assert.equal((await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim(), baseHead, "the live repo HEAD never moved")
  assert.equal(existsSync(fixture.worktree), false, "the settled worktree is removed")
})

test("a refused settle keeps the unreachable worktree and its change on disk", async () => {
  const fixture = await lostWorktree({ forgetInGit: true })
  const gate = makeGate({ repo: fixture.repo, db: fixture.db })
  const spy = await gitSpy()
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.deepEqual(
    calls.filter((call) => call.includes("worktree remove")),
    [],
    `git worktree remove ran: ${calls.join(" | ")}`,
  )
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "failed")
  assert.equal(proposal.reason, "settle_refused", "the refusal is a failed settle, not a silent no_changes")
  assert.equal(existsSync(fixture.worktree), true, "the worktree directory stays on disk")
  assert.equal(
    (await readFile(path.join(fixture.worktree, "answer.txt"), "utf8")).trim(),
    "42",
    "the only copy of the change survives the refusal",
  )
})

interface HollowPending {
  repo: string
  db: DatabaseSync
  branch: string
  worktree: string
  jobId: string
}

async function hollowPending(): Promise<HollowPending> {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-hardening-hollow-")
  const branch = "self/20261122-094500"
  await mustGit(repo, ["branch", branch])
  const worktree = path.join(home, "worktrees", branch)
  await mkdir(worktree, { recursive: true })
  const jobId = "job-hollow-worktree"
  claimPendingEdit(db, {
    proposalId: "20261122-094500",
    jobId,
    branch,
    base: "main",
    task: "add the answer file",
    createdAt: NOW.toISOString(),
    worktree,
  })
  return { repo, db, branch, worktree, jobId }
}

interface StalePending {
  repo: string
  db: DatabaseSync
  branch: string
  worktree: string
  stale: string
  jobId: string
}

async function stalePending(): Promise<StalePending> {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-hardening-stale-")
  const branch = "self/20261122-095500"
  const worktree = path.join(home, "worktrees", branch)
  await mustGit(repo, ["worktree", "add", "-q", "-b", branch, worktree, "HEAD"])
  await writeFile(path.join(worktree, "answer.txt"), "42\n", "utf8")
  const stale = path.join(home, "stale", branch)
  await mkdir(stale, { recursive: true })
  const jobId = "job-stale-worktree"
  claimPendingEdit(db, {
    proposalId: "20261122-095500",
    jobId,
    branch,
    base: "main",
    task: "add the answer file",
    createdAt: NOW.toISOString(),
    worktree: stale,
  })
  return { repo, db, branch, worktree, stale, jobId }
}

test("a settle is refused when the recorded worktree path is an empty shell", async () => {
  const fixture = await hollowPending()
  assert.deepEqual(await readdir(fixture.worktree), [], "the recorded path really is an empty shell")
  const baseHead = (await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim()
  const gate = makeGate({ repo: fixture.repo, db: fixture.db, worktree: true })
  const spy = await gitSpy()
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.deepEqual(
    calls.filter((call) => call.includes(`checkout ${fixture.branch}`)),
    [],
    `the live repo was checked out: ${calls.join(" | ")}`,
  )
  assert.deepEqual(calls.filter((call) => call.includes("add -A")), [], `git add -A ran: ${calls.join(" | ")}`)
  assert.deepEqual(calls.filter((call) => call.includes("commit -m")), [], `git commit ran: ${calls.join(" | ")}`)
  assert.deepEqual(
    calls.filter((call) => call.includes("worktree remove")),
    [],
    `git worktree remove ran: ${calls.join(" | ")}`,
  )
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "failed", `an empty shell is never a settle root: ${String(proposal.reason)}`)
  assert.equal(proposal.reason, "settle_refused", "the empty shell is a refusal, not a silent no_changes")
  const error = String(proposal.error ?? "")
  assert.ok(error.includes(fixture.worktree), `the error names the empty shell: ${error}`)
  assert.match(error, /not a worktree of/)
  assert.match(error, /left untouched/)
  assert.deepEqual(await readdir(fixture.worktree), [], "the empty shell is left alone, never filled in")
  assert.equal((await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim(), baseHead, "the live repo HEAD never moved")
  assert.equal((await mustGit(fixture.repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "main")
  assert.deepEqual(listPendingEdits(fixture.db), [], "the refused settle still releases the pending row")
})

test("a settle still accepts a recorded worktree path git really knows", async () => {
  const fixture = await lostWorktree({ recordWorktree: true })
  const gate = makeGate({ repo: fixture.repo, db: fixture.db })
  const spy = await gitSpy({ failWorktreeList: true })
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.deepEqual(
    calls.filter((call) => call.includes(`checkout ${fixture.branch}`)),
    [],
    `the live repo was checked out: ${calls.join(" | ")}`,
  )
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "green")
  assert.equal((await mustGit(fixture.repo, ["show", `${fixture.branch}:answer.txt`])).trim(), "42")
  assert.equal(existsSync(fixture.worktree), false, "a settled worktree is removed")
})

test("a worktree-disabled gate still settles in the live repo when the recorded path is an empty shell", async () => {
  const fixture = await hollowPending()
  await writeFile(path.join(fixture.repo, "answer.txt"), "42\n", "utf8")
  const gate = makeGate({ repo: fixture.repo, db: fixture.db, worktree: false })
  const spy = await gitSpy()
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.ok(
    calls.some((call) => call.includes(`checkout ${fixture.branch}`)),
    `a worktree-disabled gate checks the branch out in the live repo: ${calls.join(" | ")}`,
  )
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "green")
  assert.equal((await mustGit(fixture.repo, ["show", `${fixture.branch}:answer.txt`])).trim(), "42")
  assert.deepEqual(await readdir(fixture.worktree), [], "the empty shell is never used as the settle root")
})

test("settle follows the worktree git names for the branch, not a stale recorded path", async () => {
  const fixture = await stalePending()
  const gate = makeGate({ repo: fixture.repo, db: fixture.db, worktree: true })
  const spy = await gitSpy()
  const baseHead = (await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim()
  const proposal = await withGitSpy(spy, () => gate.handleExit({ id: fixture.jobId, code: 0 }))

  const calls = await spy.calls()
  assert.ok(calls.some((call) => call.includes("worktree list")), "the holder is looked up through git")
  assert.deepEqual(
    calls.filter((call) => call.includes(`checkout ${fixture.branch}`)),
    [],
    `the live repo was checked out: ${calls.join(" | ")}`,
  )
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "green")
  assert.equal((await mustGit(fixture.repo, ["show", `${fixture.branch}:answer.txt`])).trim(), "42")
  assert.equal((await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim(), baseHead, "the live repo HEAD never moved")
  assert.equal(existsSync(fixture.worktree), false, "the git-named worktree is settled and removed")
  assert.deepEqual(await readdir(fixture.stale), [], "the stale recorded path is never used as the settle root")
})

test("an empty shell and a missing worktree are refused with different messages", async () => {
  const missing = await lostWorktree({ forgetInGit: true })
  const missingGate = makeGate({ repo: missing.repo, db: missing.db, worktree: true })
  const missingProposal = await missingGate.handleExit({ id: missing.jobId, code: 0 })
  const hollow = await hollowPending()
  const hollowGate = makeGate({ repo: hollow.repo, db: hollow.db, worktree: true })
  const hollowProposal = await hollowGate.handleExit({ id: hollow.jobId, code: 0 })

  assert.equal(missingProposal?.reason, "settle_refused")
  assert.equal(hollowProposal?.reason, "settle_refused")
  const missingError = String(missingProposal?.error ?? "")
  const hollowError = String(hollowProposal?.error ?? "")
  assert.notEqual(missingError, hollowError, "an empty shell is refused for a different reason than a missing worktree")
  assert.match(missingError, /no worktree for that branch could be found/)
  assert.match(missingError, /may still be on disk/)
  assert.match(hollowError, /not a worktree of/)
  assert.match(hollowError, /empty leftover/)
  assert.ok(hollowError.includes(hollow.worktree), `the empty shell is named: ${hollowError}`)
  assert.equal(hollowError.includes("could be found"), false, `the shell is not reported as missing: ${hollowError}`)
  assert.equal(missingError.includes(hollow.worktree), false, "a missing worktree is never blamed on the shell path")
})
