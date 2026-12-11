import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import type { Proposal } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

const NOW = new Date(2026, 10, 24, 20, 24, 28)

const HEADER = "[failed tests]"

const TAIL_HEADER = "[tail of output]"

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
  const repo = await scratch("ctrl-failure-extract-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "failure-extract@example.com"])
  await mustGit(repo, ["config", "user.name", "failure extract"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# temp\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-failure-extract-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function fakeRunner(): SelfEditRunner {
  let counter = 0
  return {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `20261124T202428Z-job${counter}` }
    },
  }
}

async function fakeVerify(body: string): Promise<string> {
  const dir = await scratch("ctrl-failure-extract-script-")
  const script = path.join(dir, "fake-verify.mjs")
  await writeFile(script, body, "utf8")
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`
}

async function runRed(repo: string, command: string): Promise<Proposal> {
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db: await makeDb(),
    verifyCommands: [command],
    verifyTimeoutMs: 30_000,
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const started = await gate.start("break one test out of three hundred")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "broken.txt"), "oops\n", "utf8")
  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal, "a red verification still records the proposal")
  return proposal
}

function typecheckOutput(proposal: Proposal): string {
  const output = proposal.tests?.typecheck?.output
  assert.equal(typeof output, "string", "the failing slot must record its output")
  return String(output)
}

function longTapFailure(): string {
  const lines: string[] = []
  for (let index = 1; index <= 299; index += 1) lines.push(`ok ${index} - pass ${index}`)
  lines.push("not ok 300 - the one that broke")
  lines.push("  ---")
  lines.push("  duration_ms: 12.3")
  lines.push("  type: 'test'")
  lines.push("  failureType: 'testCodeFailure'")
  lines.push("  error: |-")
  lines.push("    Expected values to be strictly equal:")
  lines.push("    ")
  lines.push("    38 !== 0")
  lines.push("  code: 'ERR_ASSERTION'")
  lines.push("  expected: 0")
  lines.push("  actual: 38")
  lines.push("  operator: 'strictEqual'")
  lines.push("  stack: |-")
  lines.push("    TestContext.<anonymous> (file:///repo/tests/unit/cycles.test.ts:4:10)")
  lines.push("  ...")
  lines.push("1..300")
  lines.push("# tests 300")
  lines.push("# pass 299")
  lines.push("# fail 1")
  lines.push("# duration_ms 4812.5")
  lines.push("")
  for (let index = 0; index < 900; index += 1) lines.push(`noise ${index} ${"x".repeat(20)}`)
  return `${lines.join("\n")}\n`
}

test("a failure buried past the twenty thousand char tail still names the failing test first", async () => {
  const repo = await makeRepo()
  const body = longTapFailure()
  const output = await runRed(
    repo,
    await fakeVerify(`process.stdout.write(${JSON.stringify(body)}); process.exit(1)\n`),
  )
  const recorded = typecheckOutput(output)
  const tailStart = recorded.indexOf(TAIL_HEADER)
  assert.match(recorded, /the one that broke/, "the failing test name must survive truncation")
  assert.match(recorded, /# fail 1/, "the fail count must be recorded")
  assert.ok(body.length > 20_000, "the raw output is longer than the tail cap")
  assert.match(recorded, /expected: 0/, "the assertion detail must be recorded")
  assert.match(recorded, /actual: 38/, "the assertion detail must be recorded")
  assert.ok(tailStart > 0, "the record carries a tail section")
  assert.equal(recorded.indexOf(HEADER), 0, "the failed tests must come first")
  assert.ok(recorded.indexOf("the one that broke") < tailStart, "the failing test must be before the tail")
  assert.ok(recorded.indexOf("not ok 300 - the one that broke") >= 0)
  assert.ok(!recorded.slice(0, tailStart).includes("noise 10  "), "the head must stay a summary, not a dump")
  assert.ok(!recorded.includes("stack: |-"), "the stack is dropped so the head stays short")
})

test("output that carries no test names says so instead of staying silent", async () => {
  const repo = await makeRepo()
  const body = "boom: the tool crashed\nnothing looks like a test here\n"
  const output = await runRed(
    repo,
    await fakeVerify(`process.stdout.write(${JSON.stringify(body)}); process.exit(1)\n`),
  )
  const recorded = typecheckOutput(output)
  assert.equal(recorded.indexOf(HEADER), 0)
  assert.match(recorded, /未能提取/, "an empty extraction must be announced, not left blank")
  assert.ok(recorded.indexOf(TAIL_HEADER) > 0, "the tail still follows")
  assert.match(recorded, /boom: the tool crashed/)
})

test("a typecheck failure records its error TS lines", async () => {
  const repo = await makeRepo()
  const body = [
    "src/a.ts(1,2): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts(9,7): error TS1005: ';' expected.",
    "",
  ].join("\n")
  const output = await runRed(
    repo,
    await fakeVerify(`process.stderr.write(${JSON.stringify(body)}); process.exit(2)\n`),
  )
  const recorded = typecheckOutput(output)
  assert.equal(recorded.indexOf(HEADER), 0)
  assert.match(recorded, /error TS2322/, "a typecheck failure has no not ok lines, so error TS lines are recorded")
  assert.match(recorded, /error TS1005/)
  assert.ok(recorded.indexOf("error TS2322") < recorded.indexOf(TAIL_HEADER))
  assert.doesNotMatch(recorded, /未能提取/)
})

test("a failure inside a nested suite keeps its multi line assertion text", async () => {
  const repo = await makeRepo()
  const body = [
    "    not ok 1 - deep one that broke",
    "      ---",
    "      duration_ms: 0.6",
    "      type: 'test'",
    "      failureType: 'testCodeFailure'",
    "      error: |-",
    "        Expected values to be strictly equal:",
    "",
    "        38 !== 0",
    "      code: 'ERR_ASSERTION'",
    "      expected: 0",
    "      actual: 38",
    "      stack: |-",
    "        TestContext.<anonymous> (file:///repo/s.test.ts:6:14)",
    "      ...",
    "    # fail 1",
    "",
  ].join("\n")
  const output = await runRed(
    repo,
    await fakeVerify(`process.stdout.write(${JSON.stringify(body)}); process.exit(1)\n`),
  )
  const recorded = typecheckOutput(output)
  const head = recorded.slice(0, recorded.indexOf(TAIL_HEADER))
  assert.match(head, /^ {4}not ok 1 - deep one that broke$/m, "the not ok line is kept as printed")
  assert.match(head, /^ {2}error: \|-$/m)
  assert.match(head, /^ {4}38 !== 0$/m, "the assertion text under error is kept")
  assert.match(head, /^ {2}expected: 0$/m)
  assert.match(head, /^ {2}actual: 38$/m)
  assert.doesNotMatch(head, /TestContext/, "the stack is dropped")
})

test("at most twenty failing tests are named", async () => {
  const repo = await makeRepo()
  const lines: string[] = []
  for (let index = 1; index <= 40; index += 1) lines.push(`not ok ${index} - failure number ${index}`)
  lines.push("# fail 40")
  const body = `${lines.join("\n")}\n`
  const output = await runRed(
    repo,
    await fakeVerify(`process.stdout.write(${JSON.stringify(body)}); process.exit(1)\n`),
  )
  const recorded = typecheckOutput(output)
  const head = recorded.slice(0, recorded.indexOf(TAIL_HEADER))
  assert.match(head, /not ok 20 - failure number 20/)
  assert.doesNotMatch(head, /not ok 21 - failure number 21/, "the head keeps twenty failures at most")
  assert.match(head, /# fail 40/)
})
