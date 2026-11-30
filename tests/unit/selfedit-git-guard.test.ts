import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { GateError, SelfEditGate } from "../../src/selfedit/gate.ts"
import {
  GIT_HARDENING_ARGS,
  git,
  gitAddAll,
  gitBranch,
  gitBranchExists,
  gitCheckout,
  gitCommit,
  gitCreateBranch,
  gitDeleteBranch,
  gitDiff,
  gitDiffNameStatus,
  gitDiffQuiet,
  gitDiffStat,
  gitHasStagedChanges,
  gitMergeNoFf,
  gitRevParse,
  gitShowFile,
  gitStatusPorcelain,
  hardenedGitArgs,
} from "../../src/selfedit/git.ts"
import type { CommandOptions, CommandResult, GitOptions, RunCommandFn } from "../../src/selfedit/git.ts"
import { inspectGitProperties } from "../../src/selfedit/git-guard.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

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
  const repo = await scratch("ctrl-guard-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "guard@example.com"])
  await mustGit(repo, ["config", "user.name", "guard"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# scratch\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-guard-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

async function seedBranch(repo: string, branch: string, files: Record<string, string>): Promise<void> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(repo, name)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, body, "utf8")
  }
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
}

const GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

function seedProposal(db: DatabaseSync, id: string, branch: string, tests: ProposalTests = GREEN): void {
  createProposal(db, {
    id,
    branch,
    base: "main",
    task: `apply ${id}`,
    status: "open",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests,
  })
}

interface GateHarness {
  gate: SelfEditGate
  warns: string[]
}

function makeGate(repo: string, db: DatabaseSync): GateHarness {
  const warns: string[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: { delegate: () => ({ ok: false, output: "no workers here" }) },
    db,
    verifyCommands: ["true"],
    restart: () => {},
    warn: (message: string) => warns.push(message),
  })
  return { gate, warns }
}

async function rejection(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof Error)
    return error
  }
  return assert.fail("expected the call to be rejected")
}

function mainCommits(repo: string): Promise<string> {
  return mustGit(repo, ["log", "--oneline", "main"])
}

async function assertNothingMerged(repo: string): Promise<void> {
  assert.equal((await mainCommits(repo)).trim().split("\n").length, 1)
}

function hasGitGuardState(db: DatabaseSync): boolean {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get("git_guard_baseline")
  const marker = db.prepare("SELECT value FROM meta WHERE key = ?").get("git_guard_baseline_at")
  return table !== undefined || marker !== undefined
}

test("a pre-commit hook blocks apply, and deleting it unblocks the same gate without any recorded state", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await seedBranch(repo, "self/hook", { "src/web/extra.ts": "export const extra = 2\n" })
  seedProposal(db, "hook", "self/hook")

  const hook = path.join(repo, ".git", "hooks", "pre-commit")
  await writeFile(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 })

  const { gate, warns } = makeGate(repo, db)
  const error = await rejection(() => gate.apply("hook"))

  assert.ok(error instanceof GateError)
  assert.equal((error as GateError).status, 409)
  assert.match(error.message, /pre-commit/)
  assert.equal(
    warns.some((line) => line.includes("pre-commit")),
    true,
    `warned: ${warns.join(" | ")}`,
  )
  await assertNothingMerged(repo)
  assert.equal(hasGitGuardState(db), false)

  await rm(hook)

  const applied = await gate.apply("hook")
  assert.equal(applied.status, "applied")
  assert.match(await mustGit(repo, ["show", "main:src/web/extra.ts"]), /extra = 2/)
  assert.equal(hasGitGuardState(db), false)
  assert.deepEqual(await inspectGitProperties(repo), [])
})

test("apply is refused when core.hooksPath points somewhere else", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["config", "core.hooksPath", "/tmp/evil"])
  await seedBranch(repo, "self/hooked", { "src/web/extra.ts": "export const extra = 1\n" })
  seedProposal(db, "hooked", "self/hooked")

  const { gate, warns } = makeGate(repo, db)
  const error = await rejection(() => gate.apply("hooked"))

  assert.ok(error instanceof GateError)
  assert.equal((error as GateError).status, 409)
  assert.match(error.message, /hooksPath/)
  assert.match(error.message, /\/tmp\/evil/)
  assert.equal(
    warns.some((line) => line.includes("hooksPath") && line.includes("/tmp/evil")),
    true,
    `warned: ${warns.join(" | ")}`,
  )
  assert.match(warns.find((line) => line.includes("hooksPath")) ?? "", /^\.git guard: config:/)
  await assertNothingMerged(repo)
  assert.equal((await gitShowFile(repo, "main", "src/web/extra.ts")).ok, false)
})

test("apply is refused when the local config carries an include", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["config", "include.path", "/tmp/whatever"])
  await seedBranch(repo, "self/included", { "src/web/extra.ts": "export const extra = 9\n" })
  seedProposal(db, "included", "self/included")

  const { gate, warns } = makeGate(repo, db)
  const error = await rejection(() => gate.apply("included"))

  assert.ok(error instanceof GateError)
  assert.equal((error as GateError).status, 409)
  assert.match(error.message, /include\.path/)
  assert.match(error.message, /\.git\/config/)
  assert.equal(
    warns.some((line) => line.includes("include.path") && line.includes(".git/config")),
    true,
    `warned: ${warns.join(" | ")}`,
  )
  await assertNothingMerged(repo)
})

test("a clean repository applies and the guard reports nothing", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const hooksDir = path.join(repo, ".git", "hooks")
  const samples = await readdir(hooksDir)
  assert.equal(
    samples.every((name) => name.endsWith(".sample")),
    true,
    `a fresh repo only carries *.sample hooks: ${samples.join(",")}`,
  )
  assert.deepEqual(await inspectGitProperties(repo), [])

  await seedBranch(repo, "self/plain", { "src/web/extra.ts": "export const extra = 3\n" })
  seedProposal(db, "plain", "self/plain")

  const { gate, warns } = makeGate(repo, db)
  const applied = await gate.apply("plain")

  assert.equal(applied.status, "applied")
  assert.match(await mustGit(repo, ["show", "main:src/web/extra.ts"]), /extra = 3/)
  assert.deepEqual(
    warns.filter((line) => /hooksPath|fsmonitor|include|hooks\//.test(line)),
    [],
  )
  assert.deepEqual(await inspectGitProperties(repo), [])
})

test("apply is refused when core.fsmonitor is a command path", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["config", "core.fsmonitor", "/tmp/evil.sh"])
  await seedBranch(repo, "self/fsmon", { "src/web/extra.ts": "export const extra = 4\n" })
  seedProposal(db, "fsmon", "self/fsmon")

  const { gate, warns } = makeGate(repo, db)
  const error = await rejection(() => gate.apply("fsmon"))

  assert.ok(error instanceof GateError)
  assert.equal((error as GateError).status, 409)
  assert.match(error.message, /fsmonitor/)
  assert.match(error.message, /\/tmp\/evil\.sh/)
  assert.equal(
    warns.some((line) => line.includes("fsmonitor") && line.includes("/tmp/evil.sh")),
    true,
    `warned: ${warns.join(" | ")}`,
  )
  await assertNothingMerged(repo)
})

test("apply is refused when the hooks directory is a symbolic link", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const hooksDir = path.join(repo, ".git", "hooks")
  await rm(hooksDir, { recursive: true, force: true })
  await symlink("/tmp/ctrl-guard-elsewhere", hooksDir, "dir")
  await seedBranch(repo, "self/linked", { "src/web/extra.ts": "export const extra = 5\n" })
  seedProposal(db, "linked", "self/linked")

  const { gate, warns } = makeGate(repo, db)
  const violations = await inspectGitProperties(repo)
  assert.equal(
    violations.some((violation) => violation.property === "hooks-directory"),
    true,
    `violations: ${JSON.stringify(violations)}`,
  )

  const error = await rejection(() => gate.apply("linked"))
  assert.ok(error instanceof GateError)
  assert.equal((error as GateError).status, 409)
  assert.match(error.message, /symbolic link/)
  assert.match(error.message, /hooks/)
  assert.equal(
    warns.some((line) => line.includes("symbolic link")),
    true,
    `warned: ${warns.join(" | ")}`,
  )
  await assertNothingMerged(repo)
})

test("two violations are both reported instead of stopping at the first one", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["config", "core.hooksPath", "/tmp/hp"])
  await mustGit(repo, ["config", "core.fsmonitor", "/tmp/fs"])
  await seedBranch(repo, "self/both", { "src/web/extra.ts": "export const extra = 6\n" })
  seedProposal(db, "both", "self/both")

  const violations = await inspectGitProperties(repo)
  assert.equal(violations.length, 2, `violations: ${JSON.stringify(violations)}`)
  assert.deepEqual(
    violations.map((violation) => violation.property),
    ["hooks-path", "fsmonitor"],
  )

  const { gate, warns } = makeGate(repo, db)
  const error = await rejection(() => gate.apply("both"))
  assert.ok(error instanceof GateError)
  assert.equal((error as GateError).status, 409)
  assert.match(error.message, /core\.hooksPath/)
  assert.match(error.message, /\/tmp\/hp/)
  assert.match(error.message, /core\.fsmonitor/)
  assert.match(error.message, /\/tmp\/fs/)
  assert.equal(
    warns.filter((line) => line.includes("core.hooksPath")).length,
    1,
    `warned: ${warns.join(" | ")}`,
  )
  assert.equal(
    warns.filter((line) => line.includes("core.fsmonitor")).length,
    1,
    `warned: ${warns.join(" | ")}`,
  )
  await assertNothingMerged(repo)
})

test("the guard never records a baseline or reads stored state", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const first = await inspectGitProperties(repo)
  const second = await inspectGitProperties(repo)
  assert.deepEqual(first, [])
  assert.deepEqual(second, [])
  assert.equal(hasGitGuardState(db), false)

  await writeFile(path.join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  const withHook = await inspectGitProperties(repo)
  assert.equal(withHook.some((violation) => violation.message.includes("post-checkout")), true)
  await rm(path.join(repo, ".git", "hooks", "post-checkout"))
  assert.deepEqual(await inspectGitProperties(repo), [])
  assert.equal(hasGitGuardState(db), false)
})

test("every git call carries the anti-hook -c flags ahead of the subcommand", async () => {
  const calls: Array<{ command: string; args: string[]; opts: CommandOptions }> = []
  const run: RunCommandFn = async (command, args, opts): Promise<CommandResult> => {
    calls.push({ command, args, opts })
    return { ok: true, code: 0, signal: null, stdout: "", stderr: "", timedOut: false }
  }
  const repo = path.join(tmpdir(), "ctrl-guard-argv")
  const opts: GitOptions = { run }
  const expected = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false"]

  assert.deepEqual(hardenedGitArgs(["status", "--porcelain"]), [...expected, "status", "--porcelain"])
  assert.deepEqual([...GIT_HARDENING_ARGS], expected)

  await git(repo, ["status", "--porcelain"], opts)
  await gitBranch(repo, opts)
  await gitStatusPorcelain(repo, opts)
  await gitBranchExists(repo, "main", opts)
  await gitHasStagedChanges(repo, opts)
  await gitCreateBranch(repo, "self/new", opts)
  await gitCheckout(repo, "main", {}, opts)
  await gitCheckout(repo, "main", { force: true }, opts)
  await gitAddAll(repo, opts)
  await gitCommit(repo, "message", opts)
  await gitDiffStat(repo, "main", "self/new", opts)
  await gitDiffQuiet(repo, "main", "self/new", opts)
  await gitDiff(repo, "main", "self/new", opts)
  await gitDiffNameStatus(repo, "main", "self/new", opts)
  await gitShowFile(repo, "main", "package.json", opts)
  await gitRevParse(repo, "HEAD", opts)
  await gitMergeNoFf(repo, "self/new", "merge", opts)
  await gitDeleteBranch(repo, "self/new", opts)

  assert.equal(calls.length, 18)
  const subcommands = new Set(["status", "rev-parse", "diff", "checkout", "add", "commit", "show", "merge", "branch"])
  for (const call of calls) {
    assert.equal(call.command, "git")
    assert.deepEqual(call.args.slice(0, 6), expected)
    assert.equal(subcommands.has(call.args[6] ?? ""), true, `unexpected argv: ${call.args.join(" ")}`)
    assert.equal(call.opts.shell, false)
    assert.equal(call.opts.cwd, repo)
  }
})

test("a real pre-commit hook never runs through the wrapper", async () => {
  const repo = await makeRepo()
  const marker = path.join(repo, "hook-ran")
  await writeFile(path.join(repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
  await writeFile(path.join(repo, "note.txt"), "hi\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  const commit = await gitCommit(repo, "hook test")
  assert.equal(commit.ok, true, commit.stderr)
  assert.equal(existsSync(marker), false)
})
