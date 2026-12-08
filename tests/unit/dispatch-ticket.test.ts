import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/durable.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { delegateWorktreeTaskLine, withoutDelegatePreamble } from "../../src/jobs/delegate-worktree.ts"
import { jobsDir, readJob, readJobMeta } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  FOCUS_STATES,
  attachTicketJob,
  backfillDispatchTickets,
  backfillTicketId,
  backfillTicketKey,
  claimTicketForDispatch,
  closeTicketUnstarted,
  getFocus,
  listFocus,
  openDispatchTicket,
  releaseTicketClaim,
  settleDispatchTicket,
  ticketText,
  upsertFocus,
} from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { findFocusByKey } from "../../src/memory/focus-lookup.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import { pumpableState, schedulableState } from "../../src/server/scheduler.ts"
import { createSchedulerDispatch, settleJobFocus } from "../../src/server/server.ts"
import { withSelfEditTicket } from "../../src/tools/index.ts"

const scratch: string[] = []

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function gitRepo(): string {
  const dir = scratchDir("ctrl-ticket-repo-")
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir })
  execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], {
    cwd: dir,
  })
  return dir
}

function jobContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

interface DelegateCall {
  task: string
  cwd: string
  focusId?: string
}

interface FakeRunner {
  maxWorkers: number
  calls: DelegateCall[]
  delegate(input: DelegateCall, _cwd: string): { ok: boolean; id?: string; state?: string; output: string }
}

const JOB_ID = "20261130T101010Z-abc123"

function fakeRunner(id = JOB_ID): FakeRunner {
  const calls: DelegateCall[] = []
  return {
    maxWorkers: 1,
    calls,
    delegate(input) {
      calls.push(input)
      return { ok: true, id, state: "running", output: `started job ${id}` }
    },
  }
}

function delegateTool(runner: FakeRunner, db: ReturnType<typeof openMemoryDb> | undefined, home: string): ToolSpec {
  const tools = createJobTools({
    runner: runner as unknown as JobRunner,
    agentHome: home,
    ...(db === undefined ? {} : { db }),
  })
  const tool = tools.find((candidate) => candidate.name === "delegate")
  assert.ok(tool, "delegate is missing")
  return tool
}

after(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("a chat delegate opens one ticket in doing and hands its id to the job", async () => {
  const home = scratchDir("ctrl-ticket-chat-")
  const work = scratchDir("ctrl-ticket-work-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner()
  try {
    const tool = delegateTool(runner, db, home)
    const result = await tool.execute(
      { task: "只读：看一眼 src/server/server.ts 里的 dispatch 入口，报告行号", wait: 0 },
      jobContext(work),
    )
    assert.equal(result.ok, true, result.output)
    const items = listFocus(db, { includeDone: true })
    assert.equal(items.length, 1, "one dispatch, one ticket")
    const ticket = items[0] as FocusItem
    assert.equal(ticket.state, "doing", "a fresh ticket is doing, never open")
    assert.equal(ticket.source, "chat", "the origin marker is on the ticket")
    assert.match(ticket.text, /看一眼 src\/server\/server\.ts/u, "the ticket carries the task it was dispatched with")
    assert.ok(
      ticket.evidence?.some((entry) => typeof entry === "object" && entry.kind === "job" && entry.id === JOB_ID),
      "the job is the evidence",
    )
    assert.deepEqual(ticket.blockedBy, [{ kind: "job", id: JOB_ID }], "the ticket waits on its job")
    assert.equal(runner.calls.length, 1)
    assert.equal(runner.calls[0]?.focusId, ticket.id, "the job carries the ticket id, so the two ledgers line up")
    const settled = settleDispatchTicket(db, { focusId: ticket.id, jobId: JOB_ID, state: "exited", code: 0 })
    assert.equal(settled?.state, "done", "a clean exit closes the ticket")
  } finally {
    db.close()
  }
})

test("a delegate that already has a focus opens no ticket", async () => {
  const home = scratchDir("ctrl-ticket-chat-existing-")
  const work = scratchDir("ctrl-ticket-work-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner()
  try {
    upsertFocus(db, { id: "foc-known", text: "手工建的票", state: "open", accept: "做完" })
    const tool = delegateTool(runner, db, home)
    const result = await tool.execute({ task: "只读：报告 src/jobs/store.ts 的行数", wait: 0, focus: "foc-known" }, jobContext(work))
    assert.equal(result.ok, true, result.output)
    assert.equal(listFocus(db, { includeDone: true }).length, 1, "no second ticket is invented")
    assert.equal(runner.calls[0]?.focusId, "foc-known", "the declared focus is what the job carries")
  } finally {
    db.close()
  }
})

test("an exit closes a doing ticket as done and blocks it with the exit code otherwise", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "改 pump", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: JOB_ID })
    const blocked = settleDispatchTicket(db, {
      focusId: ticket.id,
      jobId: JOB_ID,
      state: "exited",
      code: 3,
      summary: "npm test 红了",
    })
    assert.equal(blocked?.state, "blocked")
    assert.match(blocked?.why ?? "", /exit=3/u, "the why carries the exit code")
    assert.ok(blocked?.evidence?.some((entry) => entry === "npm test 红了"), "the result summary lands in evidence")
    assert.equal(
      listFocus(db, { includeDone: true }).filter((item) => item.source === "chat").length,
      1,
      "settling never opens a second ticket",
    )

    const other = openDispatchTicket(db, { task: "改 runner", source: "self-edit" })
    const done = settleDispatchTicket(db, { focusId: other.id, jobId: JOB_ID, state: "killed", signal: "SIGKILL" })
    assert.equal(done?.state, "blocked", "a killed job is blocked")
    assert.match(done?.why ?? "", /SIGKILL/u, "a killed job says so")

    const lost = openDispatchTicket(db, { task: "改 scheduler", source: "chat" })
    const lostSettled = settleDispatchTicket(db, { focusId: lost.id, jobId: JOB_ID, state: "lost" })
    assert.equal(lostSettled?.state, "blocked")
    assert.match(lostSettled?.why ?? "", /丢了/u, "a lost job is marked lost")
  } finally {
    db.close()
  }
})

test("a ticket parked by a failed exit forgets the park once a retry settles green", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "重试后再收尾", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: JOB_ID })
    const parked = settleDispatchTicket(db, {
      focusId: ticket.id,
      jobId: JOB_ID,
      state: "exited",
      code: 3,
      summary: "第一次红了",
    })
    assert.equal(parked?.state, "blocked")
    assert.match(parked?.why ?? "", /exit=3/u)

    const claimed = claimTicketForDispatch(db, { focusId: ticket.id })
    assert.equal(claimed?.state, "doing", "a retry picks the parked ticket back up")

    const done = settleDispatchTicket(db, {
      focusId: ticket.id,
      jobId: JOB_ID,
      state: "exited",
      code: 0,
      summary: "重试全绿",
    })
    assert.equal(done?.state, "done")
    assert.equal(done?.why, undefined, "the stale park reason does not survive the green exit")
    assert.equal(done?.blockedBy, undefined, "a finished ticket waits on nothing")
    assert.ok(done?.evidence?.some((entry) => entry === "重试全绿"), "the retry summary lands in evidence")
  } finally {
    db.close()
  }
})

test("a failed worker does not reopen a focus item that already carries applied evidence", () => {
  const db = openMemoryDb(":memory:")
  try {
    const merged = upsertFocus(db, {
      id: "foc-merged",
      text: "已经合入的票",
      state: "doing",
      accept: "worker 失败也别打回",
      evidence: ["applied:abc123"],
    })
    const before = getFocus(db, merged.id)
    const settled = settleDispatchTicket(db, { focusId: merged.id, jobId: JOB_ID, state: "killed", signal: "SIGTERM" })
    assert.equal(settled, undefined, "the applied evidence pins the ticket, a kill never reopens it")
    const afterItem = getFocus(db, merged.id)
    assert.equal(afterItem?.state, "doing", "the ticket stays where the merge left it")
    assert.deepEqual(afterItem?.evidence, before?.evidence, "no evidence entry is appended")
    assert.equal(afterItem?.why, undefined, "no park reason is written")
  } finally {
    db.close()
  }
})

test("a failed worker still blocks a focus item without applied evidence", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "还没合入的票", source: "chat" })
    const settled = settleDispatchTicket(db, { focusId: ticket.id, jobId: JOB_ID, state: "killed", signal: "SIGTERM" })
    assert.equal(settled?.state, "blocked", "without applied evidence a killed worker still parks the ticket")
    assert.match(settled?.why ?? "", /被终止/u, "the why says the worker was terminated")
    assert.equal(getFocus(db, ticket.id)?.state, "blocked", "the park is what the row reads back")
  } finally {
    db.close()
  }
})

test("settling twice changes nothing and never overwrites a status the user set", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "把 focus 和 job 对上", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: JOB_ID })
    const first = settleDispatchTicket(db, { focusId: ticket.id, jobId: JOB_ID, state: "exited", code: 0, summary: "全绿" })
    const stamp = first?.updatedAt
    const evidence = first?.evidence?.length
    const second = settleDispatchTicket(db, { focusId: ticket.id, jobId: JOB_ID, state: "exited", code: 0, summary: "全绿" })
    assert.equal(second, undefined, "the second settle is a no-op")
    const afterItem = getFocus(db, ticket.id)
    assert.equal(afterItem?.state, "done")
    assert.equal(afterItem?.updatedAt, stamp, "the row is not rewritten")
    assert.equal(afterItem?.evidence?.length, evidence, "no evidence entry is appended twice")

    const manual = openDispatchTicket(db, { task: "人工接管", source: "chat" })
    attachTicketJob(db, { focusId: manual.id, jobId: JOB_ID })
    upsertFocus(db, { id: manual.id, state: "dropped", reason: "用户不要了" })
    assert.equal(
      settleDispatchTicket(db, { focusId: manual.id, jobId: JOB_ID, state: "exited", code: 0 }),
      undefined,
      "a status the user set is never overwritten",
    )
    assert.equal(getFocus(db, manual.id)?.state, "dropped")
  } finally {
    db.close()
  }
})

test("the pump claims the focus it dispatches and opens no ticket of its own", async () => {
  const home = scratchDir("ctrl-ticket-pump-")
  const repo = gitRepo()
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner()
  try {
    upsertFocus(db, { id: "foc-pump", text: "把 pump 改成直接派 worker", state: "open", accept: "worker 起来了" })
    const dispatch = createSchedulerDispatch({
      runner: runner as unknown as JobRunner,
      agentHome: home,
      workspace: repo,
      db,
    })
    const jobId = await dispatch("foc-pump", "把 pump 改成直接派 worker\n\n任务书正文", "delegate")
    assert.equal(jobId, JOB_ID, "the job started")
    const items = listFocus(db, { includeDone: true })
    assert.equal(items.length, 1, "the pump reuses the focus it dispatched, it opens no second ticket")
    const ticket = getFocus(db, "foc-pump")
    assert.equal(ticket?.state, "doing", "the dispatched focus is doing, so it is not pumpable again")
    assert.deepEqual(ticket?.blockedBy, [{ kind: "job", id: JOB_ID }], "the ticket waits on the job it started")
    assert.equal(runner.calls[0]?.focusId, "foc-pump")
  } finally {
    db.close()
  }
})

test("a dispatch that never starts leaves the focus where it was", () => {
  const db = openMemoryDb(":memory:")
  try {
    upsertFocus(db, { id: "foc-stay", text: "别丢了我", state: "open", accept: "还在" })
    const previous = claimTicketForDispatch(db, { focusId: "foc-stay" })
    assert.equal(previous?.state, "doing", "the claim moves it to doing")
    releaseTicketClaim(db, { focusId: "foc-stay", previous: "open" })
    assert.equal(getFocus(db, "foc-stay")?.state, "open", "a failed dispatch hands the state back")
  } finally {
    db.close()
  }
})

test("doing is never pumpable, so a claimed or blocked ticket is not dispatched again", () => {
  assert.equal(pumpableState("doing"), false, "doing is not a pump state")
  assert.equal(pumpableState("open"), true)
  assert.equal(pumpableState("review"), true)
  assert.equal(pumpableState("blocked"), false, "a blocked ticket is never re-dispatched")
  assert.equal(schedulableState("doing"), true, "doing is still an agent-owned state")
  assert.ok((FOCUS_STATES as readonly string[]).includes("doing"), "doing is a real focus state")

  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "失败了就别再派", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: JOB_ID })
    const blocked = settleDispatchTicket(db, { focusId: ticket.id, jobId: JOB_ID, state: "exited", code: 1 })
    assert.equal(blocked?.state, "blocked")
    const items = listFocus(db)
    assert.deepEqual(
      items.filter((item) => pumpableState(item.state)).map((item) => item.id),
      [],
      "a failed ticket never shows up in the pump candidate list",
    )
  } finally {
    db.close()
  }
})

test("a self_edit from the chat opens a ticket and stamps it on the job", async () => {
  const home = scratchDir("ctrl-ticket-selfedit-")
  const db = openMemoryDb(":memory:")
  const started: string[] = []
  let active: string | undefined
  const gate = {
    activeJobId: () => active,
    start: (task: string) => {
      started.push(task)
      active = JOB_ID
      return { ok: true, output: "started", jobId: JOB_ID }
    },
  }
  const outer: ToolSpec = {
    name: "self_edit",
    description: "test double",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => ({ ok: true, output: "started" }),
  }
  try {
    const wrapped = withSelfEditTicket(outer, {
      gate: gate as never,
      agentHome: home,
      db,
    })
    const result = await wrapped.execute({ task: "把 focus 做成派单的唯一真相" }, jobContext(home))
    assert.equal(result.ok, true)
    const items = listFocus(db, { includeDone: true })
    assert.equal(items.length, 1, "the self-edit path opens a ticket too")
    const ticket = items[0] as FocusItem
    assert.equal(ticket.state, "doing")
    assert.equal(ticket.source, "self-edit", "the origin is marked self-edit")
    assert.equal(readJobMeta(home, JOB_ID), undefined, "the meta is only stamped when the job exists")

    mkdirSync(path.join(jobsDir(home), JOB_ID), { recursive: true })
    writeFileSync(
      path.join(jobsDir(home), JOB_ID, "meta.json"),
      JSON.stringify({ id: JOB_ID, task: "x", cwd: home, model: "", thinking: "", pid: 1, startedAt: "2026-11-30T10:10:10.000Z" }),
    )
    active = JOB_ID
    await wrapped.execute({ task: "再来一次" }, jobContext(home))
    const stamped = readJobMeta(home, JOB_ID)?.focusId
    assert.ok(stamped !== undefined, "the running job is stamped with a ticket id")
    assert.equal(getFocus(db, stamped)?.source, "self-edit", "the stamped ticket is the one this dispatch opened")
    assert.equal(getFocus(db, stamped)?.state, "doing", "the stamped ticket is doing")
    assert.equal(listFocus(db, { includeDone: true }).length, 2, "each dispatch opens its own ticket")
  } finally {
    db.close()
  }
})

test("backfill opens one ticket per running job, never for history, and never twice", () => {
  const home = scratchDir("ctrl-ticket-backfill-")
  const db = openMemoryDb(":memory:")
  const RUNNING = "20261130T101010Z-run001"
  const QUEUED = "20261130T101011Z-que001"
  const GONE = "20261130T101012Z-gon001"
  for (const id of [RUNNING, QUEUED, GONE]) {
    mkdirSync(path.join(jobsDir(home), id), { recursive: true })
  }
  writeFileSync(
    path.join(jobsDir(home), RUNNING, "meta.json"),
    JSON.stringify({ id: RUNNING, task: "从对话直接派的活", cwd: home, model: "", thinking: "", pid: 1, startedAt: "2026-11-30T10:10:10.000Z" }),
  )
  try {
    const jobs = [
      { id: RUNNING, task: "从对话直接派的活", state: "running" as const },
      { id: QUEUED, task: "还没跑起来", state: "queued" as const },
      { id: GONE, task: "早就退出的历史 job", state: "exited" as const },
    ]
    const first = backfillDispatchTickets({ db, agentHome: home, jobs })
    assert.deepEqual(first.map((entry) => entry.jobId), [RUNNING], "only the job that is really running is backfilled")
    const items = listFocus(db, { includeDone: true })
    assert.equal(items.length, 1)
    const ticket = items[0] as FocusItem
    assert.equal(ticket.id, backfillTicketId(RUNNING))
    assert.equal(ticket.state, "doing")
    assert.equal(ticket.source, "backfill")
    assert.deepEqual(ticket.blockedBy, [{ kind: "job", id: RUNNING }])
    assert.equal(readJobMeta(home, RUNNING)?.focusId, ticket.id, "the running job now names its ticket")

    const second = backfillDispatchTickets({ db, agentHome: home, jobs })
    assert.deepEqual(second, [], "a restart never backfills the same job twice")
    assert.equal(listFocus(db, { includeDone: true }).length, 1)

    const retired = backfillDispatchTickets({
      db,
      agentHome: home,
      jobs: [{ id: GONE, task: "早就退出的历史 job", state: "exited" as const }],
    })
    assert.deepEqual(retired, [], "a job that already exited is never backfilled")
  } finally {
    db.close()
  }
})

test("a backfilled ticket carries the job body, never the worktree preamble", () => {
  const home = scratchDir("ctrl-ticket-backfill-preamble-")
  const db = openMemoryDb(":memory:")
  const JOB_ID = "20261130T101013Z-wtm001"
  const worktree = path.join(home, "worktrees", "plainer")
  const branch = "delegate/20261130T101013Z-wtm001"
  const repoRoot = path.join(home, "repo")
  const body = "把 /Users/zheng/code/ctrl/src/memory/focus.ts:614 的 backfill 修掉"
  const preamble = delegateWorktreeTaskLine(worktree, branch, repoRoot)
  const task = `${preamble}\n\n${body}`
  mkdirSync(path.join(jobsDir(home), JOB_ID), { recursive: true })
  writeFileSync(
    path.join(jobsDir(home), JOB_ID, "meta.json"),
    JSON.stringify({
      id: JOB_ID,
      task,
      cwd: worktree,
      model: "",
      thinking: "",
      pid: 1,
      startedAt: "2026-11-30T10:10:13.000Z",
      worktree,
      branch,
      repoRoot,
    }),
  )
  try {
    const opened = backfillDispatchTickets({
      db,
      agentHome: home,
      jobs: [{ id: JOB_ID, task, state: "running" as const }],
    })
    assert.deepEqual(opened.map((entry) => entry.jobId), [JOB_ID])
    const ticket = getFocus(db, backfillTicketId(JOB_ID)) as FocusItem
    assert.equal(ticket.text, ticketText(body), "the ticket text is the task, not the worktree preamble")
    assert.equal(ticket.title, ticketText(body), "the ticket title is never the worktree preamble")
    assert.ok(!ticket.text.includes("[工作目录]"), "the preamble never reaches the ticket body")
    assert.ok(ticket.text.includes("/Users/zheng/code/ctrl/src/memory/focus.ts:614"), "an absolute path in the body is untouched")

    assert.equal(
      withoutDelegatePreamble(task),
      body,
      "a job that never recorded its refs still loses the marker line and keeps the body",
    )
    assert.equal(
      withoutDelegatePreamble(task, { worktree: path.join(home, "other") }),
      body,
      "a preamble the refs do not reproduce is still cut at the structural separator",
    )
    assert.equal(withoutDelegatePreamble(body, { worktree, branch, repoRoot }), body, "a body without a preamble is untouched")
    assert.equal(withoutDelegatePreamble("[工作目录] 只有一行", { worktree, branch, repoRoot }), "[工作目录] 只有一行")
  } finally {
    db.close()
  }
})

test("a backfill ticket is named by its job key, so two jobs with one task stay two tickets", () => {
  const home = scratchDir("ctrl-ticket-backfill-key-")
  const db = openMemoryDb(":memory:")
  const FIRST = "20261130T111010Z-key001"
  const SECOND = "20261130T111011Z-key002"
  try {
    const done = backfillDispatchTickets({
      db,
      agentHome: home,
      jobs: [
        { id: FIRST, task: "同一句话的活", state: "running" as const },
        { id: SECOND, task: "同一句话的活", state: "running" as const },
      ],
    })
    assert.deepEqual(
      done.map((entry) => entry.id),
      [backfillTicketId(FIRST), backfillTicketId(SECOND)],
      "the ticket id follows the job, not the task text",
    )
    assert.equal(listFocus(db, { includeDone: true }).length, 2, "the same words from two jobs are two tickets")
    assert.equal(findFocusByKey(db, backfillTicketKey(FIRST))?.id, backfillTicketId(FIRST))
    assert.equal(findFocusByKey(db, backfillTicketKey(SECOND))?.id, backfillTicketId(SECOND))
    const again = backfillDispatchTickets({
      db,
      agentHome: home,
      jobs: [
        { id: FIRST, task: "同一句话的活", state: "running" as const },
        { id: SECOND, task: "同一句话的活", state: "running" as const },
      ],
    })
    assert.deepEqual(again, [], "the second backfill run opens nothing")
    assert.equal(listFocus(db, { includeDone: true }).length, 2)
  } finally {
    db.close()
  }
})

test("the job api always exposes focusId and legacy jobs say null", () => {
  const legacy = {
    id: JOB_ID,
    task: "老 job",
    cwd: "/tmp",
    model: "",
    thinking: "",
    pid: 1,
    startedAt: "2026-11-28T01:43:59.000Z",
    state: "exited" as const,
    elapsedMs: 10,
  }
  const linked = { ...legacy, focusId: "foc-1" }
  const legacySummary = jobSummary(legacy)
  const linkedSummary = jobSummary(linked)
  assert.equal(legacySummary.focusId, null, "a job without a ticket answers null, not undefined")
  assert.ok(Object.hasOwn(legacySummary, "focusId"), "the field is always present")
  assert.equal(linkedSummary.focusId, "foc-1")
})

test("the ticket text is the body itself, never edited, cut at 200 characters", () => {
  assert.equal(ticketText("\n\n第一行\n第二行"), "第一行\n第二行", "the whole body is the work, not just its first line")
  assert.equal(ticketText("   "), "")
  assert.equal(ticketText("字".repeat(500)).length, 200)
  assert.equal(
    ticketText("看一眼 /Users/x/y.ts"),
    "看一眼 /Users/x/y.ts",
    "a path inside the work is the work, so nothing is guessed out of the body",
  )
  assert.equal(
    ticketText("/Users/x/y.ts"),
    "/Users/x/y.ts",
    "a body that is one absolute path stays whole, because no note reaches this layer",
  )
})

test("a review item is claimed, ticketed and dispatched instead of refused", async () => {
  const home = scratchDir("ctrl-ticket-review-")
  const repo = gitRepo()
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner()
  try {
    upsertFocus(db, { id: "foc-review", text: "复核过的活再派一遍", state: "review" })
    assert.equal(
      claimTicketForDispatch(db, { focusId: "foc-review" })?.state,
      "doing",
      "review is pumpable, so its claim lands instead of being refused",
    )
    releaseTicketClaim(db, { focusId: "foc-review", previous: "review" })
    assert.equal(getFocus(db, "foc-review")?.state, "review", "a dispatch that never starts hands the review state back")

    upsertFocus(db, { id: "foc-review-twin", text: "复核第二条", state: "review" })
    const ticket = openDispatchTicket(db, { task: "复核第二条", source: "chat" })
    assert.equal(ticket.id, "foc-review-twin", "the review twin becomes the ticket instead of a second row")
    assert.equal(ticket.state, "doing")

    const dispatch = createSchedulerDispatch({
      runner: runner as unknown as JobRunner,
      agentHome: home,
      workspace: repo,
      db,
    })
    assert.equal(
      await dispatch("foc-review", "复核过的活再派一遍\n\n任务书正文", "delegate"),
      JOB_ID,
      "the pump dispatches a review item",
    )
    assert.equal(getFocus(db, "foc-review")?.state, "doing")
    assert.equal(runner.calls.at(-1)?.focusId, "foc-review")
  } finally {
    db.close()
  }
})

test("a self_edit on a review twin moves that twin to doing instead of being refused", async () => {
  const home = scratchDir("ctrl-ticket-selfedit-review-")
  const db = openMemoryDb(":memory:")
  const gate = { activeJobId: () => JOB_ID }
  const outer: ToolSpec = {
    name: "self_edit",
    description: "test double",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => ({ ok: true, output: "started" }),
  }
  try {
    upsertFocus(db, { text: "把 focus 做成派单的唯一真相", state: "review" })
    const wrapped = withSelfEditTicket(outer, { gate: gate as never, agentHome: home, db })
    const result = await wrapped.execute({ task: "把 focus 做成派单的唯一真相" }, jobContext(home))
    assert.equal(result.ok, true, String(result.output))
    const items = listFocus(db, { includeDone: true })
    assert.equal(items.length, 1, "the review twin is the ticket, not a second row")
    assert.equal(items[0]?.state, "doing", "the twin moved to doing instead of the dispatch being refused")
  } finally {
    db.close()
  }
})

test("a delegate on a review twin moves that twin to doing instead of being refused", async () => {
  const home = scratchDir("ctrl-ticket-delegate-review-")
  const work = scratchDir("ctrl-ticket-work-review-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner()
  try {
    upsertFocus(db, { id: "foc-review-delegate", text: "只读：复核 delegate 的派单路径", state: "review" })
    const tool = delegateTool(runner, db, home)
    const result = await tool.execute(
      { task: "只读：复核 delegate 的派单路径", wait: 0, worktree: "off" },
      jobContext(work),
    )
    assert.equal(result.ok, true, String(result.output))
    assert.equal(getFocus(db, "foc-review-delegate")?.state, "doing")
    assert.equal(runner.calls[0]?.focusId, "foc-review-delegate", "the job carries the review twin")
    assert.equal(listFocus(db, { includeDone: true }).length, 1, "no second ticket is opened")
  } finally {
    db.close()
  }
})

test("a ticket that cannot be opened discards the worktree the delegate already made", async () => {
  const home = scratchDir("ctrl-ticket-leak-")
  const repo = gitRepo()
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner()
  try {
    db.exec(
      "CREATE TRIGGER focus_not_writable BEFORE INSERT ON focus WHEN NEW.state = 'doing' " +
        "BEGIN SELECT RAISE(ABORT, 'the focus table is not writable'); END",
    )
    const tool = delegateTool(runner, db, home)
    const result = await tool.execute({ task: "只读：看一眼 README", wait: 0 }, jobContext(repo))
    assert.equal(result.ok, false, String(result.output))
    assert.match(String(result.output), /the focus table is not writable/u, String(result.output))
    assert.equal(runner.calls.length, 0, "no worker starts without a ticket")
    const root = path.join(home, "worktrees", "delegate")
    assert.deepEqual(
      existsSync(root) ? readdirSync(root) : [],
      [],
      "the worktree the delegate already opened is discarded, not leaked",
    )
  } finally {
    db.close()
  }
})

test("a dispatch ticket that lands on a parked twin moves it and keeps its last park note", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "派出去的活失败了", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: JOB_ID })
    const parked = settleDispatchTicket(db, { focusId: ticket.id, jobId: JOB_ID, state: "exited", code: 3 })
    assert.equal(parked?.state, "blocked")
    const again = openDispatchTicket(db, { task: "派出去的活失败了", source: "chat" })
    assert.equal(again.id, ticket.id, "the parked row is the same thing, so it is reused")
    assert.equal(again.state, "doing", "blocked -> doing is a legal move for a system writer")
    assert.match(again.why ?? "", /exit=3/u, "the stale park note stays until the new run settles")
    assert.deepEqual(again.blockedBy, [{ kind: "job", id: JOB_ID }], "the old job ref stays put too")
  } finally {
    db.close()
  }
})

test("an unstarted dispatch is blocked instead of pretending to run", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "派不出去", source: "self-edit" })
    const closed = closeTicketUnstarted(db, { focusId: ticket.id, why: "工作区不干净" })
    assert.equal(closed?.state, "blocked")
    assert.equal(closed?.why, "工作区不干净")
  } finally {
    db.close()
  }
})

test("the exit of a running job settles a ticket through settleJobFocus", () => {
  const home = scratchDir("ctrl-ticket-exit-")
  const db = openMemoryDb(":memory:")
  const id = "20261130T101010Z-exit01"
  const dir = path.join(jobsDir(home), id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "log.jsonl"), "")
  try {
    const ticket = openDispatchTicket(db, { task: "跑完就结账", source: "chat" })
    const job = {
      id,
      task: "跑完就结账",
      cwd: home,
      model: "",
      thinking: "",
      pid: 1,
      startedAt: "2026-11-30T10:10:10.000Z",
      state: "exited" as const,
      elapsedMs: 12,
      code: 0,
      focusId: ticket.id,
    }
    const settled = settleJobFocus({ db, agentHome: home, job })
    assert.equal(settled?.state, "done", "no outcome marker is needed when the job itself succeeded")
    assert.equal(readJob(home, id), undefined, "no job record was written, this test spawned no worker")
  } finally {
    rmSync(home, { recursive: true, force: true })
    db.close()
  }
})
