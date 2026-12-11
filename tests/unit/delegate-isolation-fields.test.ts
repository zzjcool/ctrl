import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { ToolContext, ToolSpec } from "../../src/engine/durable.ts"
import { delegateInWorktree, isDelegateRefusal } from "../../src/jobs/delegate-worktree.ts"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocus } from "../../src/memory/focus.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

const WORKTREE = "/w/delegate/20261208T000000Z-aaaaaa"

const TASK = "只读：把侧栏改成单层导航。"

const PATH_BODY = "/Users/x/y.ts"

const CONTEXT: ToolContext = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function planIsolated(): Promise<{
  cwd: string
  mode: "auto"
  root: string
  worktree: string
  branch: string
  warnings: string[]
}> {
  return Promise.resolve({
    cwd: WORKTREE,
    mode: "auto",
    root: "/w",
    worktree: WORKTREE,
    branch: "delegate/20261208T000000Z-aaaaaa",
    warnings: [],
  })
}

function planInPlace(): Promise<{ cwd: string; mode: "off"; warnings: string[] }> {
  return Promise.resolve({ cwd: "/w", mode: "off", warnings: [] })
}

interface FakeCall {
  task: string
  cwd: string
  focusId?: string
}

interface FakeRunner {
  maxWorkers: number
  calls: FakeCall[]
  delegate(input: FakeCall, fallbackCwd: string): { ok: boolean; id?: string; state?: string; output: string }
  continueJob(input: { parent: { id: string }; message: string }, fallbackCwd: string): { ok: boolean; id?: string; state?: string; output: string }
}

function fakeRunner(childId: string): FakeRunner {
  const calls: FakeCall[] = []
  return {
    maxWorkers: 4,
    calls,
    delegate(input) {
      calls.push(input)
      return { ok: true, id: childId, state: "running", output: `started job ${childId}` }
    },
    continueJob() {
      return { ok: true, id: childId, state: "running", output: `started job ${childId}` }
    },
  }
}

function toolsFor(
  runner: FakeRunner,
  agentHome: string,
  db: ReturnType<typeof openMemoryDb>,
  plan: () => Promise<unknown>,
): ToolSpec[] {
  return createJobTools({ runner: runner as unknown as JobRunner, agentHome, db, planWorktree: plan as never })
}

function toolNamed(tools: ToolSpec[], name: string): ToolSpec {
  const tool = tools.find((candidate) => candidate.name === name)
  assert.ok(tool, `${name} is missing from the job tools`)
  return tool
}

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await sourceFiles(full)))
    } else if (entry.name.endsWith(".ts")) {
      out.push(full)
    }
  }
  return out
}

test("the isolation carries the caller's task untouched", async () => {
  const home = await scratchDir("ctrl-isolation-home-")
  const isolation = await delegateInWorktree({ cwd: "/w", task: TASK, agentHome: home, planner: planIsolated })
  if (isDelegateRefusal(isolation)) assert.fail(isolation.refused)
  assert.equal(isolation.task, TASK, "the data layer keeps the task exactly as the caller wrote it")
  assert.equal(isolation.task.includes("[工作目录]"), false, "no environment note is welded onto the task")
  assert.equal(isolation.task.includes(WORKTREE), false, "and no worktree path either")
})

test("the isolation keeps the environment note in its own preamble field", async () => {
  const home = await scratchDir("ctrl-isolation-home-")
  const isolation = await delegateInWorktree({ cwd: "/w", task: TASK, agentHome: home, planner: planIsolated })
  if (isDelegateRefusal(isolation)) assert.fail(isolation.refused)
  const preamble = isolation.preamble ?? ""
  assert.match(preamble, /^\[工作目录\] 你已在 /u, "the preamble opens with the work-directory boundary")
  assert.ok(preamble.includes(WORKTREE), "the preamble names the worktree the worker runs in")
  assert.ok(preamble.includes("/w"), "and the repo it must leave alone")
  assert.ok(preamble.includes("不要 cd 到其它目录"), "and the do-not-leave rule")
})

test("an in-place run has no preamble at all", async () => {
  const home = await scratchDir("ctrl-isolation-home-")
  const isolation = await delegateInWorktree({ cwd: "/w", task: TASK, mode: "off", agentHome: home, planner: planInPlace })
  if (isDelegateRefusal(isolation)) assert.fail(isolation.refused)
  assert.equal(isolation.worktree, undefined)
  assert.equal(isolation.preamble, undefined, "nothing to announce when the worker stays in the live checkout")
  assert.equal(isolation.task, TASK)
})

test("the worker still opens with the environment note, composed at the call site", async () => {
  const home = await scratchDir("ctrl-isolation-home-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner("20261208T010101Z-aaaaaa")
  try {
    upsertFocus(db, { id: "foc-note", text: TASK, title: TASK, state: "doing" })
    const delegate = toolNamed(toolsFor(runner, home, db, planIsolated), "delegate")
    const reply = await delegate.execute({ task: TASK, wait: 0 }, CONTEXT)
    assert.equal(reply.ok, true, reply.output)
    const handed = runner.calls[0]?.task ?? ""
    const first = handed.split("\n")[0] ?? ""
    assert.ok(first.startsWith("[工作目录]"), `the worker prompt must open with the note, got: ${first}`)
    assert.ok(first.includes(WORKTREE), "the note names the worktree the worker runs in")
    assert.ok(handed.endsWith(TASK), "and the caller's task still closes the prompt")
  } finally {
    db.close()
  }
})

test("the ticket body is the work itself, with no note to strip", async () => {
  const home = await scratchDir("ctrl-isolation-home-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner("20261208T010101Z-aaaaaa")
  try {
    const ticket = upsertFocus(db, { id: "foc-body", text: TASK, title: TASK, state: "doing" })
    const delegate = toolNamed(toolsFor(runner, home, db, planIsolated), "delegate")
    const reply = await delegate.execute({ task: TASK, wait: 0 }, CONTEXT)
    assert.equal(reply.ok, true, reply.output)
    const focusId = runner.calls[0]?.focusId
    assert.equal(focusId, ticket.id, "the dispatch rides the ticket that was already open")
    const item = getFocus(db, focusId)
    assert.ok((runner.calls[0]?.task ?? "").startsWith("[工作目录]"), "the note goes into the worker prompt")
    assert.equal(item?.text, TASK, "the body is the work, not the environment note above it")
    assert.equal(item?.text.includes("[工作目录]"), false, "no note reaches the body")
    assert.equal(item?.title, TASK, "and the title is its own first line")
  } finally {
    db.close()
  }
})

test("a body that is a bare path survives the prompt instead of being read as a note", async () => {
  const home = await scratchDir("ctrl-isolation-home-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner("20261208T010101Z-aaaaaa")
  try {
    const ticket = upsertFocus(db, { id: "foc-path", text: TASK, title: TASK, state: "doing" })
    const delegate = toolNamed(toolsFor(runner, home, db, planInPlace), "delegate")
    const reply = await delegate.execute({ task: PATH_BODY, role: "scout", wait: 0 }, CONTEXT)
    assert.equal(reply.ok, true, reply.output)
    assert.equal(runner.calls[0]?.focusId, ticket.id, "the dispatch rides the ticket that was already open")
    assert.ok((runner.calls[0]?.task ?? "").endsWith(PATH_BODY), "an absolute path is work, not a footnote")

    const sentence = `看 ${PATH_BODY}`
    const second = await delegate.execute({ task: sentence, role: "scout", wait: 0 }, CONTEXT)
    assert.equal(second.ok, true, second.output)
    assert.equal(runner.calls[1]?.focusId, ticket.id, "the second dispatch rides the same ticket")
    assert.ok((runner.calls[1]?.task ?? "").endsWith(sentence), "a path inside a sentence is still work")
    assert.equal(getFocus(db, ticket.id)?.text, TASK, "neither body is grafted onto the ticket on the side")
  } finally {
    db.close()
  }
})

test("no source guesses which line is a note, and the task field is never spliced", async () => {
  const files = await sourceFiles(path.join(repoRoot, "src"))
  const offenders: string[] = []
  for (const file of files) {
    const text = await readFile(file, "utf8")
    for (const symbol of ["stripEnvFootnotes", "isEnvironmentNote", "PATH_ONLY", "ENVIRONMENT_NOTE"]) {
      if (text.includes(symbol)) offenders.push(`${path.relative(repoRoot, file)}: ${symbol}`)
    }
  }
  assert.deepEqual(offenders, [], "no downstream regex is left to tell a note from the work")
  const isolation = await readFile(path.join(repoRoot, "src/jobs/delegate-worktree.ts"), "utf8")
  assert.match(isolation, /task: input\.task,/u, "the isolation copies the caller's task verbatim")
  assert.doesNotMatch(isolation, /task: `\$\{isolation/u, "the task is never a prefix-welded template")
  assert.doesNotMatch(isolation, /task: `\$\{preamble/u, "the task is never a prefix-welded template")
})
