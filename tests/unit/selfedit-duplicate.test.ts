import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { SelfEditGate, compareTree, diffExitState, settleOutcome } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner, SettleOutcomeInput } from "../../src/selfedit/gate.ts"
import { git, gitRevParse } from "../../src/selfedit/git.ts"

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

const APP = "src/web/public/app.js"
const SERVER = "src/server/server.ts"
const TEST_FILE = "tests/unit/x.test.ts"

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-duplicate-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "duplicate@example.com"])
  await mustGit(repo, ["config", "user.name", "duplicate"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await mkdir(path.join(repo, "src", "web", "public"), { recursive: true })
  await mkdir(path.join(repo, "src", "server"), { recursive: true })
  await mkdir(path.join(repo, "tests", "unit"), { recursive: true })
  await writeFile(path.join(repo, APP), "export const style = 1\n", "utf8")
  await writeFile(path.join(repo, SERVER), "export const server = 1\n", "utf8")
  await writeFile(path.join(repo, TEST_FILE), "export const x = 1\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-duplicate-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const FOUR_GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

const SOME_DIFFSTAT = " src/web/public/app.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)"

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

const NOW = new Date(2026, 10, 25, 9, 30, 0)

function fakeRunner(): SelfEditRunner {
  let counter = 0
  return {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `20261125T093000Z-job${counter}` }
    },
  }
}

function makeGate(repo: string, db: DatabaseSync, verifyCommands: string[] = ["true", "true", "true", "true"]): {
  gate: SelfEditGate
  warnings: string[]
} {
  const warnings: string[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands,
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: (message) => warnings.push(message),
  })
  return { gate, warnings }
}

async function mergeSameTreeUnderMain(repo: string, file: string, content: string): Promise<void> {
  const wt = await scratch("ctrl-duplicate-mainwt-")
  const add = await git(repo, ["worktree", "add", "-q", wt, "main"])
  assert.equal(add.ok, true, `worktree add failed: ${add.stderr}`)
  await writeFile(path.join(wt, file), content, "utf8")
  await mustGit(wt, ["add", "-A"])
  await mustGit(wt, ["commit", "-q", "-m", "land the same patch on main"])
  await mustGit(repo, ["worktree", "remove", "--force", wt])
}

test("a branch whose tree already matches main is no_changes, not green", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, warnings } = makeGate(repo, db)
  const started = await gate.start("recolor the composer pill")
  assert.equal(started.ok, true, started.output)
  const branch = started.branch ?? ""
  const baseAtStart = await gitRevParse(repo, "main")

  await writeFile(path.join(repo, APP), "export const style = 2\n", "utf8")
  await mergeSameTreeUnderMain(repo, APP, "export const style = 2\n")
  const mainSha = await gitRevParse(repo, "main")
  assert.ok(mainSha !== undefined)
  assert.notEqual(mainSha, baseAtStart, "main must have moved past the proposal base")

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)

  const baseRelative = await git(repo, ["diff", "--stat", `${String(baseAtStart)}...${branch}`])
  assert.equal(baseRelative.ok, true)
  assert.notEqual(baseRelative.stdout.trim(), "", "the base-relative diff is not empty, so the diffstat rule alone misses this")
  const mainVsBranch = await git(repo, ["diff", "--quiet", "main", branch])
  assert.equal(mainVsBranch.code, 0, "the two trees are identical once the branch is committed")

  assert.equal(proposal.reason, "no_changes")
  assert.notEqual(proposal.reason, "green")
  assert.equal(proposal.status, "failed")
  assert.equal(proposal.mergedCommit, undefined)
  assert.match(String(proposal.error), /duplicate/)
  assert.match(String(proposal.error), /identical/)
  assert.ok(proposal.diffstat !== undefined, "the base-relative diffstat is still recorded")
  assert.match(
    warnings.join("\n"),
    new RegExp(`self-edit ${proposal.id}: .*same tree as main at ${mainSha}`),
  )
  assert.match(warnings.join("\n"), /no_changes \(duplicate\)/)
  assert.equal(await readFile(path.join(repo, "src/server/server.ts"), "utf8"), "export const server = 1\n")
})

test("a branch with a real change against main still turns green", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, warnings } = makeGate(repo, db)
  const started = await gate.start("rewrite the server")
  assert.equal(started.ok, true, started.output)

  await writeFile(path.join(repo, SERVER), "export const server = 2\n", "utf8")

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.reason, "green")
  assert.equal(proposal.error, undefined)
  assert.match(String(proposal.diffstat), /src\/server\/server\.ts/)
  assert.doesNotMatch(warnings.join("\n"), /duplicate/)
})

test("a branch that is missing is neither a duplicate nor a real change", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, warnings } = makeGate(repo, db)
  const started = await gate.start("touch nothing at all")
  assert.equal(started.ok, true, started.output)
  const branch = started.branch ?? ""
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["branch", "-D", branch])

  const raw = await git(repo, ["diff", "--quiet", "main", branch])
  assert.equal(raw.ok, false)
  assert.equal(raw.code, 128)

  const check = await compareTree(repo, "main", branch)
  assert.equal(check.state, "unknown")
  assert.notEqual(check.state, "identical")
  assert.notEqual(check.state, "different")
  assert.match(String(check.detail), /cannot resolve/)

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)
  assert.equal(proposal.reason, "no_changes")
  assert.equal(proposal.status, "failed")
  assert.doesNotMatch(String(proposal.error), /duplicate/)
  assert.match(String(proposal.error), /no changes/)
  assert.match(warnings.join("\n"), /could not compare/)
})

test("an unresolvable base ref falls back instead of calling the branch identical", async () => {
  const repo = await makeRepo()
  const check = await compareTree(repo, "no-such-base", "main")
  assert.equal(check.state, "unknown")
  assert.match(String(check.detail), /cannot resolve no-such-base/)
})

test("the diff exit code is read as 0 identical, 1 different, anything else unknown", () => {
  assert.equal(diffExitState({ ok: true, code: 0, timedOut: false }), "identical")
  assert.equal(diffExitState({ ok: false, code: 1, timedOut: false }), "different")
  const missing = diffExitState({ ok: false, code: 128, timedOut: false })
  assert.equal(missing, "unknown")
  assert.notEqual(missing, "identical")
  assert.notEqual(missing, "different")
  assert.equal(diffExitState({ ok: false, code: 129, timedOut: false }), "unknown")
  assert.equal(diffExitState({ ok: false, code: null, timedOut: true }), "unknown")
  assert.equal(diffExitState({ ok: false, code: null, timedOut: false }), "unknown")
})

test("compareTree resolves both refs and reports identical or different", async () => {
  const repo = await makeRepo()
  const same = await compareTree(repo, "main", "main")
  assert.equal(same.state, "identical")
  assert.equal(same.ref, "main")
  assert.equal(same.sha, await gitRevParse(repo, "main"))

  await mustGit(repo, ["checkout", "-q", "-b", "self/moved"])
  await writeFile(path.join(repo, SERVER), "export const server = 9\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "real change"])
  await mustGit(repo, ["checkout", "-q", "main"])

  const different = await compareTree(repo, "main", "self/moved")
  assert.equal(different.state, "different")
  assert.equal(different.sha, await gitRevParse(repo, "main"))
})

test("an untouched branch keeps the plain empty-diffstat wording, not the duplicate one", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, warnings } = makeGate(repo, db)
  const started = await gate.start("do nothing at all")
  assert.equal(started.ok, true, started.output)

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)
  assert.equal(proposal.reason, "no_changes")
  assert.equal(proposal.status, "failed")
  assert.match(String(proposal.error), /no changes/)
  assert.doesNotMatch(String(proposal.error), /duplicate/)
  assert.match(warnings.join("\n"), /no diff produced \(diffstat empty\)/)
  assert.doesNotMatch(warnings.join("\n"), /no_changes \(duplicate\)/)
})

test("the empty diffstat rule keeps its own no_changes wording", async () => {
  const empty = outcome({ diffstat: "" })
  assert.equal(empty.reason, "no_changes")
  assert.equal(empty.status, "failed")
  assert.match(empty.error, /no changes/)
  assert.doesNotMatch(empty.error, /duplicate/)

  const blank = outcome({ diffstat: "   \n" })
  assert.equal(blank.reason, "no_changes")
  assert.match(blank.error, /no changes/)
  assert.doesNotMatch(blank.error, /duplicate/)

  const duplicated = outcome({ diffstat: "   \n", duplicateTree: { ref: "main", sha: "a".repeat(40) } })
  assert.equal(duplicated.reason, "no_changes")
  assert.match(duplicated.error, /no changes/)
})

test("a duplicate tree is never timeout_green", () => {
  const plain = outcome({ exitCode: 143, jobError: "worker exited with code 143", diffstat: SOME_DIFFSTAT })
  assert.equal(plain.reason, "timeout_green")
  assert.equal(plain.status, "open")

  const duplicated = outcome({
    exitCode: 143,
    jobError: "worker exited with code 143",
    diffstat: SOME_DIFFSTAT,
    duplicateTree: { ref: "main", sha: "b".repeat(40) },
  })
  assert.equal(duplicated.reason, "no_changes")
  assert.equal(duplicated.timedOutGreen, false)
  assert.equal(duplicated.status, "failed")
  assert.match(duplicated.error, /duplicate/)
  assert.match(duplicated.error, new RegExp(`main at ${"b".repeat(40)}`))
})

test("a duplicate tree is still no_changes when a manual merge would otherwise be needed", () => {
  const manual = outcome({ manual: true, duplicateTree: { ref: "main", sha: "c".repeat(40) } })
  assert.equal(manual.reason, "no_changes")
  assert.equal(manual.status, "failed")
})

test("a red verify slot still fails a real proposal without calling it a duplicate", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, warnings } = makeGate(repo, db, ["true", "false", "true", "true"])
  const started = await gate.start("rewrite the server")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, SERVER), "export const server = 3\n", "utf8")

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)
  assert.equal(proposal.status, "failed")
  assert.equal(proposal.reason, "verification_failed")
  assert.equal(proposal.tests?.unit?.ok, false)
  assert.equal(proposal.tests?.typecheck?.ok, true)
  assert.doesNotMatch(warnings.join("\n"), /duplicate/)
})
