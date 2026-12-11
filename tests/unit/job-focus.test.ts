import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, before, beforeEach, test } from "node:test"
import type { ToolContext, ToolResult } from "../../src/engine/durable.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { listJobIds, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, listFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import type { FocusItem, UpsertFocusInput } from "../../src/memory/focus.ts"
import { createProposal, getProposal } from "../../src/memory/proposals.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const FAKE_PI = `#!/bin/sh
printf 'done\\n'
exit 0
`

const NOW = new Date(2026, 10, 24, 11, 0, 0)

const FIRST_JOB = "20261124T100000Z-aaaaaa"
const SECOND_JOB = "20261124T100001Z-bbbbbb"

const scratch: string[] = []
const openDbs: DatabaseSync[] = []

after(async () => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close()
    } catch {

    }
  }
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

beforeEach(() => {
  resetSettings()
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

interface Harness {
  home: string
  db: DatabaseSync
  runner: JobRunner
  focus(input: UpsertFocusInput): FocusItem
  delegate(args: Record<string, unknown>): Promise<ToolResult>
  list(segments: string[]): Promise<Record<string, any>>
}

let fakePi: string

before(async () => {
  const dir = await scratchDir("ctrl-job-focus-pi-")
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, FAKE_PI, { mode: 0o755 })
})

async function harness(): Promise<Harness> {
  const home = await scratchDir("ctrl-job-focus-")
  const db = openMemoryDb(":memory:")
  openDbs.push(db)
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
  })
  const tools = createJobTools({ runner, agentHome: home, db })
  const delegateTool = tools.find((tool) => tool.name === "delegate")
  assert.ok(delegateTool, "delegate is missing from the job tools")
  return {
    home,
    db,
    runner,
    focus(input) {
      return upsertFocusStrict(db, input)
    },
    async delegate(args) {
      return await delegateTool.execute(args, toolContext(home))
    },
    list(segments) {
      return requireMemory(home, db, segments)
    },
  }
}

function toolContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 25_000, maxOutputChars: 8_000 }
}

function jobIdOf(output: string): string {
  const match = /job (\S{8}T\S{6}Z-[a-z0-9]{6})/.exec(output)
  assert.ok(match, `the reply must name the job id: ${output}`)
  return match[1] as string
}

function seedJob(home: string, id: string, focusId?: string): void {
  writeJobMeta(home, {
    id,
    task: `task ${id}`,
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: "2026-11-24T10:00:00.000Z",
    pid: 0,
    ...(focusId === undefined ? {} : { focusId }),
  })
}

function fakeRequest(): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {},
  } as unknown as IncomingMessage
}

async function requireMemory(home: string, db: DatabaseSync, segments: string[]): Promise<Record<string, any>> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const ctx = { agentHome: home, memory: { handle: () => db } } as unknown as AppContext
  const url = new URL(`http://127.0.0.1${segments.join("/")}`)
  await handleMemoryRoutes(fakeRequest(), response, ctx, url, "GET", segments)
  assert.equal(status, 200, payload)
  return JSON.parse(payload) as Record<string, any>
}

async function makeRepo(): Promise<string> {
  const repo = await scratchDir("ctrl-job-focus-repo-")
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "focus@example.com"],
    ["config", "user.name", "focus"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    const result = await git(repo, args)
    assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  await writeFile(path.join(repo, "README.md"), "# focus\n", "utf8")
  for (const args of [["add", "-A"], ["commit", "-q", "-m", "init"]]) {
    const result = await git(repo, args)
    assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  return repo
}

function gateRunner(jobId: string): SelfEditRunner {
  return {
    delegate() {
      return { ok: true, output: "started", id: jobId }
    },
  }
}

test("delegate with a focus writes focusId into the job meta", async () => {
  const h = await harness()
  h.focus({ id: "foc-panel", text: "把 focus 和 job 接上", state: "open", accept: "面板能看到 job" })
  const reply = await h.delegate({ task: "只读 wire the panel", focus: "foc-panel", wait: 0 })
  assert.equal(reply.ok, true, reply.output)
  const id = jobIdOf(reply.output)
  assert.equal(readJobMeta(h.home, id)?.focusId, "foc-panel")
})

test("delegate without a focus refuses an ambiguous dispatch and lists the doing ids", async () => {
  const h = await harness()
  h.focus({ id: "foc-one", text: "第一件", state: "doing", evidence: ["开工"] })
  h.focus({ id: "foc-two", text: "第二件", state: "doing", evidence: ["开工"] })
  const reply = await h.delegate({ task: "只读 no focus given", wait: 0 })
  assert.equal(reply.ok, false, "two doing items are never guessed and no ticket is opened for them")
  assert.match(reply.output, /delegate needs an explicit focus: 2 items are doing/u)
  assert.match(reply.output, /foc-one \(第一件\)/u, "the refusal names the first doing item")
  assert.match(reply.output, /foc-two \(第二件\)/u, "and the second one")
  assert.match(reply.output, /pass focus/u, "and says how to fix it")
  assert.deepEqual(listJobIds(h.home), [], "an ambiguous dispatch starts no job")
})

test("delegate without a focus and no doing item is refused with a way forward", async () => {
  const h = await harness()
  h.focus({ id: "foc-idle", text: "还没开始", state: "open", accept: "能开工" })
  const reply = await h.delegate({ task: "只读 no doing item", wait: 0 })
  assert.equal(reply.ok, false, "an empty doing board is a refusal, not a ticket the delegate invents")
  assert.match(reply.output, /delegate needs a focus: no item is doing/u, "the refusal names the empty doing board")
  assert.match(reply.output, /open a ticket and set it to doing/u, "and the step that unblocks it")
  assert.match(reply.output, /dispatch again/u, "the delegate waits for that ticket instead of opening one")
  assert.match(reply.output, /pass focus/u, "and an explicit focus is the other way through")
})

test("a delegate refused for lack of a focus leaves the jobs table and the board alone", async () => {
  const h = await harness()
  const reply = await h.delegate({ task: "只读 nothing to attribute", wait: 0 })
  assert.equal(reply.ok, false, reply.output)
  assert.deepEqual(listJobIds(h.home), [], "a refused dispatch starts no job")
  assert.deepEqual(listFocus(h.db, { includeDone: true }), [], "and opens no ticket to hang it on")
})

test("an explicit focus dispatches when nothing is doing and is left in its own state", async () => {
  const h = await harness()
  h.focus({ id: "foc-named", text: "用户自己的票", state: "open", accept: "能开工" })
  const reply = await h.delegate({ task: "只读 name the focus", focus: "foc-named", wait: 0 })
  assert.equal(reply.ok, true, reply.output)
  const id = jobIdOf(reply.output)
  assert.equal(readJobMeta(h.home, id)?.focusId, "foc-named", "the job lands on the focus the caller named")
  assert.equal(getFocus(h.db, "foc-named")?.state, "open", "a named ticket is not moved behind the caller's back")
  assert.equal(listFocus(h.db, { includeDone: true }).length, 1, "no ticket is invented on the side")
})

test("delegate with an explicit focus dispatches through an ambiguous board", async () => {
  const h = await harness()
  h.focus({ id: "foc-one", text: "第一件", state: "doing", evidence: ["开工"] })
  h.focus({ id: "foc-two", text: "第二件", state: "doing", evidence: ["开工"] })
  const reply = await h.delegate({ task: "只读 pick one", focus: "foc-two", wait: 0 })
  assert.equal(reply.ok, true, reply.output)
  const id = jobIdOf(reply.output)
  assert.equal(readJobMeta(h.home, id)?.focusId, "foc-two", "the job lands on the focus the caller named")
  assert.equal(listFocus(h.db, { includeDone: true }).length, 2, "no extra ticket is opened")
})

test("job_status names the focus a job belongs to, and falls back to the bare id when it is gone", async () => {
  const h = await harness()
  h.focus({ id: "foc-shown", text: "面板上的这一件", title: "面板焦点", state: "doing", evidence: ["开工"] })
  seedJob(h.home, FIRST_JOB, "foc-shown")
  seedJob(h.home, SECOND_JOB, "foc-gone")
  const status = createJobTools({ runner: h.runner, agentHome: h.home, db: h.db }).find(
    (tool) => tool.name === "job_status",
  )
  assert.ok(status, "job_status is missing from the job tools")
  const shown = await status.execute({ id: FIRST_JOB, lines: 1 }, toolContext(h.home))
  assert.equal(shown.ok, true, shown.output)
  assert.match(shown.output, /^focus: foc-shown — 面板焦点$/m, "the status names the focus id and its title")
  const gone = await status.execute({ id: SECOND_JOB, lines: 1 }, toolContext(h.home))
  assert.equal(gone.ok, true, gone.output)
  assert.match(gone.output, /^focus: foc-gone$/m, "a deleted focus still shows its id")
})

test("delegate without a focus and exactly one doing item attributes it out loud", async () => {
  const h = await harness()
  h.focus({ id: "foc-only", text: "只有这一件在做", state: "doing", evidence: ["开工"] })
  h.focus({ id: "foc-later", text: "还没开始", state: "open", accept: "能开工" })
  const reply = await h.delegate({ task: "只读 inherit the doing item", wait: 0 })
  assert.equal(reply.ok, true, reply.output)
  assert.match(reply.output, /按唯一 doing 项归因到 foc-only/)
  const id = jobIdOf(reply.output)
  assert.equal(readJobMeta(h.home, id)?.focusId, "foc-only")
})

test("delegate with an unknown focus is refused instead of silently dropped", async () => {
  const h = await harness()
  h.focus({ id: "foc-real", text: "真的存在", state: "open", accept: "能读到" })
  const reply = await h.delegate({ task: "只读 point at a ghost", focus: "foc-ghost", wait: 0 })
  assert.equal(reply.ok, false, "an unknown focus must not start a job")
  assert.match(reply.output, /delegate focus does not exist: foc-ghost/)
  assert.deepEqual(listJobIds(h.home), [])
  assert.equal(readJobMeta(h.home, FIRST_JOB), undefined)
})

test("GET /api/focus lists the jobs linked to a focus and their proposal", async () => {
  const h = await harness()
  h.focus({ id: "foc-linked", text: "两个 job 都在这一条下", state: "open", accept: "能看到两个" })
  seedJob(h.home, FIRST_JOB, "foc-linked")
  seedJob(h.home, SECOND_JOB, "foc-linked")
  createProposal(h.db, {
    id: "prop-linked",
    branch: "self/linked",
    base: "main",
    task: "touch the panel",
    status: "open",
    createdAt: NOW.toISOString(),
    jobId: FIRST_JOB,
  })
  const reply = await h.list(["", "focus"])
  const item = (reply.items as Record<string, any>[]).find((entry) => entry.id === "foc-linked")
  assert.ok(item !== undefined, "the focus must be on the panel")
  const jobs = item.jobs as Record<string, any>[]
  assert.equal(jobs.length, 2)
  assert.deepEqual(jobs.map((job) => job.id).sort(), [SECOND_JOB, FIRST_JOB].sort())
  assert.deepEqual(Object.keys(jobs[0] as Record<string, any>).sort(), ["elapsedMs", "id", "startedAt", "state", "task"])
  assert.deepEqual(item.proposals, [{ id: "prop-linked", status: "open" }])
})

test("GET /api/focus answers an unlinked focus with empty job and proposal lists", async () => {
  const h = await harness()
  h.focus({ id: "foc-alone", text: "还没有 job", state: "open", accept: "能看到空" })
  seedJob(h.home, FIRST_JOB, "foc-other")
  const reply = await h.list(["", "focus"])
  const item = (reply.items as Record<string, any>[]).find((entry) => entry.id === "foc-alone")
  assert.ok(item !== undefined)
  assert.deepEqual(item.jobs, [])
  assert.deepEqual(item.proposals, [])
})

test("a settled proposal inherits the focusId of its job", async () => {
  const repo = await makeRepo()
  const home = await scratchDir("ctrl-job-focus-home-")
  const db = openMemoryDb(":memory:")
  openDbs.push(db)
  const jobId = "20261124T101010Z-abc123"
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: gateRunner(jobId),
    db,
    agentHome: home,
    verifyCommands: ["true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
  const started = await gate.start("inherit the focus")
  assert.equal(started.ok, true, started.output)
  seedJob(home, jobId, "foc-inherit")
  await writeFile(path.join(repo, "touched.txt"), "one\n", "utf8")
  const proposal = await gate.handleExit({ id: jobId, code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.focusId, "foc-inherit")
  assert.equal(getProposal(db, proposal.id)?.focusId, "foc-inherit")
  const row = db.prepare("SELECT focus_id FROM proposals WHERE id = ?").get(proposal.id) as Record<string, unknown> | undefined
  assert.equal(row?.focus_id, "foc-inherit")
  const others = db.prepare("SELECT count(*) AS n FROM proposals WHERE focus_id IS NULL").get() as Record<string, unknown>
  assert.equal(Number(others.n), 0, "the settle wrote focus_id, it did not leave it null")
})
