import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"
import { createSelfEditTool } from "../../src/selfedit/tool.ts"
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

const APP = "src/web/public/app.js"
const SERVER = "src/server/server.ts"

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-focus-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "focus@example.com"])
  await mustGit(repo, ["config", "user.name", "focus"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await mkdir(path.join(repo, "src", "web", "public"), { recursive: true })
  await mkdir(path.join(repo, "src", "server"), { recursive: true })
  await writeFile(path.join(repo, APP), "export const style = 1\n", "utf8")
  await writeFile(path.join(repo, SERVER), "export const server = 1\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-focus-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const NOW = new Date(2026, 10, 25, 9, 30, 0)

interface DelegateCall {
  task: string
  cwd?: string
  focusId?: string
}

function capturingRunner(calls: DelegateCall[]): SelfEditRunner {
  let counter = 0
  return {
    delegate(input) {
      counter += 1
      calls.push(input)
      return { ok: true, output: "started", id: `20261125T093000Z-job${counter}` }
    },
  }
}

function makeGate(repo: string, db: DatabaseSync | undefined): {
  gate: SelfEditGate
  calls: DelegateCall[]
  warnings: string[]
} {
  const calls: DelegateCall[] = []
  const warnings: string[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: capturingRunner(calls),
    ...(db === undefined ? {} : { db }),
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: (message) => warnings.push(message),
  })
  return { gate, calls, warnings }
}

function toolContext(repo: string): ToolContext {
  return { cwd: repo, allowBash: false, timeoutMs: 5_000, maxOutputChars: 4_000 }
}

test("a self-edit worker inherits the only doing focus", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-only", text: "ship the focus panel", state: "doing" })
  const { gate, calls, warnings } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill")
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, "foc-only")
  assert.ok(
    warnings.some((message) => message.includes("foc-only")),
    `the implicit attribution must stay explainable in the warnings: ${warnings.join(" | ")}`,
  )
})

test("a self-edit worker is not attributed when no focus is doing", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-idle", text: "ship the focus panel", state: "blocked" })
  const { gate, calls } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill")
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, undefined)
  assert.equal("focusId" in (calls[0] ?? {}), false)
})

test("two doing focuses are a reason not to guess", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-a", text: "ship the focus panel", state: "doing" })
  upsertFocus(db, { id: "foc-b", text: "polish the job list", state: "doing" })
  const { gate, calls } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill")
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, undefined)
  assert.equal("focusId" in (calls[0] ?? {}), false)
})

test("a gate without a memory database still starts the worker", async () => {
  const repo = await makeRepo()
  const { gate, calls } = makeGate(repo, undefined)

  const started = await gate.start("recolor the composer pill")
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, undefined)
  assert.equal("focusId" in (calls[0] ?? {}), false)
})

test("an explicit focus is attributed without guessing from the doing list", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-open", text: "ship the focus panel", state: "open" })
  upsertFocus(db, { id: "foc-doing", text: "polish the job list", state: "doing" })
  const { gate, calls, warnings } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill", { focusId: "foc-open" })
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, "foc-open", "the caller's focus wins over the only doing focus")
  assert.equal(
    warnings.some((message) => message.includes("按唯一 doing 项归因")),
    false,
    `an explicit focus is not a guess: ${warnings.join(" | ")}`,
  )
})

test("an explicit focus that does not exist is refused before any branch is made", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, calls } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill", { focusId: "foc-missing" })
  assert.equal(started.ok, false)
  assert.match(started.output, /delegate focus does not exist: foc-missing/u)
  assert.equal(calls.length, 0, "no worker is started for a focus nobody can settle")
  const branches = await mustGit(repo, ["branch", "--list", "self/*"])
  assert.equal(branches.trim(), "", "no self branch is left behind")
})

test("a self-edit that must attribute refuses to guess between two doing items", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-a", text: "ship the focus panel", state: "doing" })
  upsertFocus(db, { id: "foc-b", text: "polish the job list", state: "doing" })
  const { gate, calls } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill", { refuseAmbiguous: true })
  assert.equal(started.ok, false, "two doing items are never guessed")
  assert.match(started.output, /self_edit needs an explicit focus: 2 items are doing/u)
  assert.match(started.output, /foc-a \(ship the focus panel\)/u, "the refusal names the first doing item")
  assert.match(started.output, /foc-b \(polish the job list\)/u, "and the second one")
  assert.match(started.output, /pass focus/u, "and says how to fix it")
  assert.equal(calls.length, 0, "an ambiguous self-edit starts no worker")
  const branches = await mustGit(repo, ["branch", "--list", "self/*"])
  assert.equal(branches.trim(), "", "no self branch is left behind")
})

test("a self-edit that names its focus starts through an ambiguous board", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-a", text: "ship the focus panel", state: "doing" })
  upsertFocus(db, { id: "foc-b", text: "polish the job list", state: "doing" })
  const { gate, calls, warnings } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill", { focusId: "foc-b", refuseAmbiguous: true })
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, "foc-b", "the edit lands on the piece of work the caller named")
  assert.equal(
    warnings.some((message) => message.includes("按唯一 doing 项归因")),
    false,
    `a named focus is not a guess: ${warnings.join(" | ")}`,
  )
})

test("a self-edit that must attribute still inherits the only doing item", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-only", text: "ship the focus panel", state: "doing" })
  const { gate, calls, warnings } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill", { refuseAmbiguous: true })
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, "foc-only")
  assert.ok(
    warnings.some((message) => message.includes("按唯一 doing 项归因到 foc-only")),
    `one doing item is attributed out loud: ${warnings.join(" | ")}`,
  )
})

test("a self-edit that must attribute is told to open a ticket when nothing is doing", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-idle", text: "ship the focus panel", state: "blocked" })
  const { gate, calls } = makeGate(repo, db)

  const started = await gate.start("recolor the composer pill", { refuseAmbiguous: true })
  assert.equal(started.ok, false, "an empty doing board is a refusal, not a silent edit")
  assert.match(started.output, /self_edit needs a focus: no item is doing/u)
  assert.match(started.output, /open a ticket for this change and set it to doing/u, "and the step that unblocks it")
  assert.match(started.output, /pass focus/u, "and a named focus is the other way through")
  assert.equal(calls.length, 0)
})

test("the self_edit tool takes a focus and refuses to pump without one", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-a", text: "ship the focus panel", state: "doing" })
  upsertFocus(db, { id: "foc-b", text: "polish the job list", state: "doing" })
  const { gate, calls } = makeGate(repo, db)
  const [tool] = createSelfEditTool({ gate })
  assert.ok(tool)
  const parameters = tool.parameters as { properties?: Record<string, unknown>; required?: string[] }
  assert.equal(
    parameters.properties?.focus === undefined,
    false,
    "the refusal is only satisfiable when the tool takes focus",
  )
  assert.deepEqual(parameters.required, ["task"], "focus stays optional because the doing board may answer it")

  const refused = await tool.execute({ task: "recolor the composer pill" }, toolContext(repo))
  assert.equal(refused.ok, false, "the tool never attributes an ambiguous board on its own")
  assert.match(refused.output, /self_edit needs an explicit focus: 2 items are doing/u)
  assert.match(refused.output, /foc-a/u)
  assert.match(refused.output, /foc-b/u)
  assert.equal(calls.length, 0, "the refusal starts no worker")

  const started = await tool.execute({ task: "recolor the composer pill", focus: "foc-b" }, toolContext(repo))
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, "foc-b", "the tool hands the named focus to the gate")
})

test("the self_edit tool refuses an edit nobody is doing", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const { gate, calls } = makeGate(repo, db)
  const [tool] = createSelfEditTool({ gate })
  assert.ok(tool)

  const refused = await tool.execute({ task: "recolor the composer pill" }, toolContext(repo))
  assert.equal(refused.ok, false)
  assert.match(refused.output, /self_edit needs a focus: no item is doing/u)
  assert.equal(calls.length, 0)
})

test("the self_edit tool inherits the only doing item", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  upsertFocus(db, { id: "foc-only", text: "ship the focus panel", state: "doing" })
  const { gate, calls } = makeGate(repo, db)
  const [tool] = createSelfEditTool({ gate })
  assert.ok(tool)

  const started = await tool.execute({ task: "recolor the composer pill" }, toolContext(repo))
  assert.equal(started.ok, true, started.output)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.focusId, "foc-only")
})
