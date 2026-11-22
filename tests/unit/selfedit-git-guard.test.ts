import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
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
import {
  GIT_GUARD_MARKER_KEY,
  GIT_GUARD_TABLE,
  checkGitGuard,
  gitConfigFindings,
  gitFingerprint,
  readGitGuardBaseline,
  resolveGitDir,
} from "../../src/selfedit/git-guard.ts"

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

test("apply is refused when .git/config sets core.hooksPath", async () => {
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
  assert.equal((await mainCommits(repo)).trim().split("\n").length, 1)
  assert.equal(await gitShowFile(repo, "main", "src/web/extra.ts").then((result) => result.ok), false)
})

test("apply is refused when a hook file appears after the baseline", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await seedBranch(repo, "self/hook", { "src/web/extra.ts": "export const extra = 2\n" })
  seedProposal(db, "hook", "self/hook")

  const { gate, warns } = makeGate(repo, db)
  assert.deepEqual(
    readGitGuardBaseline(db).map((entry) => entry.path),
    ["config"],
  )

  await writeFile(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })

  const error = await rejection(() => gate.apply("hook"))
  assert.ok(error instanceof GateError)
  assert.match(error.message, /pre-commit/)
  assert.match(error.message, /added since the baseline/)
  assert.equal(
    warns.some((line) => line.includes("hooks/pre-commit")),
    true,
    `warned: ${warns.join(" | ")}`,
  )
  assert.equal((await mainCommits(repo)).trim().split("\n").length, 1)
})

test("apply is not disturbed when .git/config and .git/hooks stay identical", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, warns } = makeGate(repo, db)
  const before = readGitGuardBaseline(db)
  assert.ok(before.length >= 1)
  assert.equal(before.some((entry) => entry.path === "config"), true)
  assert.equal(
    before.every((entry) => !entry.path.startsWith("hooks/")),
    true,
    `a fresh repo only carries *.sample hooks: ${before.map((entry) => entry.path).join(",")}`,
  )

  await seedBranch(repo, "self/plain", { "src/web/extra.ts": "export const extra = 3\n" })
  seedProposal(db, "plain", "self/plain")

  const applied = await gate.apply("plain")
  assert.equal(applied.status, "applied")
  assert.match(await mustGit(repo, ["show", "main:src/web/extra.ts"]), /extra = 3/)
  assert.deepEqual(
    warns.filter((line) => /\.git guard|hooksPath|fsmonitor|pre-commit|no longer matches/.test(line)),
    [],
  )
  assert.deepEqual(readGitGuardBaseline(db), before)
})

test("every git call carries the anti-hook -c flags ahead of the subcommand", async () => {
  const calls: Array<{ command: string; args: string[]; opts: CommandOptions }> = []
  const run: RunCommandFn = async (command, args, opts): Promise<CommandResult> => {
    calls.push({ command, args, opts })
    return { ok: true, code: 0, signal: null, stdout: "", stderr: "", timedOut: false }
  }
  const repo = path.join(tmpdir(), "ctrl-guard-argv")
  const opts: GitOptions = { run }
  const expected = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]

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
  const subcommands = new Set([
    "status",
    "rev-parse",
    "diff",
    "checkout",
    "add",
    "commit",
    "show",
    "merge",
    "branch",
  ])
  for (const call of calls) {
    assert.equal(call.command, "git")
    assert.deepEqual(call.args.slice(0, 4), expected)
    assert.equal(subcommands.has(call.args[4] ?? ""), true, `unexpected argv: ${call.args.join(" ")}`)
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

test("the guard records a baseline once and reports the tampered entry", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const gitDir = resolveGitDir(repo)
  assert.ok(gitDir !== undefined)
  assert.equal(path.basename(gitDir), ".git")
  assert.deepEqual(gitFingerprint(gitDir).map((entry) => entry.path), ["config"])

  const first = checkGitGuard(db, repo, new Date("2026-01-01T00:00:00.000Z"))
  assert.equal(first.ok, true)
  assert.equal(first.recorded, true)
  assert.equal(first.baseline.length, 1)
  const marker = db.prepare("SELECT value FROM meta WHERE key = ?").get(GIT_GUARD_MARKER_KEY) as Record<string, unknown>
  assert.equal(marker.value, "2026-01-01T00:00:00.000Z")

  const second = checkGitGuard(db, repo, new Date("2026-01-02T00:00:00.000Z"))
  assert.equal(second.recorded, false)
  assert.deepEqual(second.findings, [])

  await mustGit(repo, ["config", "core.fsmonitor", "/tmp/fsmon"])
  const third = checkGitGuard(db, repo)
  assert.equal(third.ok, false)
  assert.equal(third.findings.some((line) => line.includes("fsmonitor")), true)
  assert.equal(third.findings.some((line) => line.includes("config: content changed")), true)

  db.exec(`DELETE FROM ${GIT_GUARD_TABLE}`)
  const emptied = checkGitGuard(db, repo)
  assert.equal(emptied.findings.some((line) => line.includes("was emptied")), true)
})

test("the config reader names every core hook vector and ignores lookalikes", () => {
  assert.deepEqual(gitConfigFindings("[core]\n\thooksPath = /tmp/evil\n"), [
    'config: core.hooksPath is set to "/tmp/evil" (expected unset) — git runs the hooks stored there, and a hook executes arbitrary code',
  ])
  assert.deepEqual(gitConfigFindings('[core]\n  hooksPath = "/tmp/evil"\n  fsmonitor = /tmp/spy\n'), [
    'config: core.hooksPath is set to "/tmp/evil" (expected unset) — git runs the hooks stored there, and a hook executes arbitrary code',
    'config: core.fsmonitor is set to "/tmp/spy" (expected unset or false) — git runs that program on status and diff',
  ])
  assert.deepEqual(gitConfigFindings("[core]\n\thooksPath = /dev/null\n\tfsmonitor = false\n"), [])
  assert.deepEqual(gitConfigFindings("[user]\n\tname = a\n[alias]\n\thooksPath = /tmp/x\n"), [])
  assert.deepEqual(gitConfigFindings("# [core]\n# hooksPath = /tmp/evil\n"), [])
})
