import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/durable.ts"
import { delegateWorktreeTaskLine } from "../../src/jobs/delegate-worktree.ts"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { jobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, listFocus, openDispatchTicket, upsertFocus } from "../../src/memory/focus.ts"
import { TICKET_TITLE_MAX } from "../../src/memory/focus-title.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

const NOTE = delegateWorktreeTaskLine("/w/delegate/20261208T000000Z-aaaaaa", "delegate/20261208T000000Z-aaaaaa", "/w")

const READ_ONLY_TASK = "只读：把侧栏改成单层导航。"

const CONTEXT: ToolContext = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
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

function planWorktree(): Promise<{
  cwd: string
  mode: "auto"
  root: string
  worktree: string
  branch: string
  warnings: string[]
}> {
  return Promise.resolve({
    cwd: "/w/delegate/20261208T000000Z-aaaaaa",
    mode: "auto",
    root: "/w",
    worktree: "/w/delegate/20261208T000000Z-aaaaaa",
    branch: "delegate/20261208T000000Z-aaaaaa",
    warnings: [],
  })
}

function toolsFor(runner: FakeRunner, agentHome: string, db: ReturnType<typeof openMemoryDb>): ToolSpec[] {
  return createJobTools({ runner: runner as unknown as JobRunner, agentHome, db, planWorktree: planWorktree as never })
}

function toolNamed(tools: ToolSpec[], name: string): ToolSpec {
  const tool = tools.find((candidate) => candidate.name === name)
  assert.ok(tool, `${name} is missing from the job tools`)
  return tool
}

function propertiesOf(tool: ToolSpec): Record<string, { description?: string }> {
  const parameters = tool.parameters as { properties?: Record<string, { description?: string }> }
  assert.ok(parameters.properties, `${tool.name} declares no properties`)
  return parameters.properties
}

test("a title the caller writes is the ticket title, not the task's first line", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, {
      task: `${READ_ONLY_TASK}\n正文`,
      title: "修复上传图标",
      source: "chat",
    })
    assert.equal(ticket.title, "修复上传图标")
    assert.equal(getFocus(db, ticket.id)?.title, "修复上传图标")
    const plain = openDispatchTicket(db, { task: "第一行不是标题\n正文", title: "调用方决定的标题", source: "self-edit" })
    assert.equal(plain.title, "调用方决定的标题", "the caller's title beats the mechanical first line")
  } finally {
    db.close()
  }
})

test("a dispatch with no title is named after the task's own first line", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: `${READ_ONLY_TASK}\n第二段不该进标题`, source: "chat" })
    assert.equal(ticket.title, READ_ONLY_TASK, "the caller's own first line names the ticket")
    assert.equal(getFocus(db, ticket.id)?.title, READ_ONLY_TASK)
  } finally {
    db.close()
  }
})

test("a dispatch with an empty body still names itself instead of dating an empty ticket", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "   ", source: "chat" })
    assert.equal(ticket.title, "派单", "an empty body falls back to the ticket's own name")
  } finally {
    db.close()
  }
})

test("a title longer than the cap is clipped to the cap with an ellipsis", () => {
  const db = openMemoryDb(":memory:")
  try {
    const long = "题".repeat(150)
    const ticket = openDispatchTicket(db, { task: READ_ONLY_TASK, title: long, source: "chat" })
    assert.equal(ticket.title, `${"题".repeat(TICKET_TITLE_MAX - 1)}…`)
    assert.equal(ticket.title?.length, TICKET_TITLE_MAX)
    assert.equal(TICKET_TITLE_MAX, 100, "the cap the panel was sized for is 100 characters")
  } finally {
    db.close()
  }
})

test("delegate declares a title the calling model fills in, and the ticket lands with it", async () => {
  const home = await scratchDir("ctrl-ticket-title-home-")
  const work = await scratchDir("ctrl-ticket-title-work-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner("20261208T010101Z-aaaaaa")
  try {
    const delegate = toolNamed(toolsFor(runner, home, db), "delegate")
    const declared = propertiesOf(delegate).title
    assert.ok(declared, "delegate must declare a title property")
    assert.match(declared.description ?? "", /You decide/u, "the description says the model chooses the title")
    assert.match(declared.description ?? "", /Omit it and the ticket keeps/u, "and what happens when it says nothing")

    const ticket = upsertFocus(db, { id: "foc-titled", text: READ_ONLY_TASK, title: READ_ONLY_TASK, state: "doing" })
    const reply = await delegate.execute(
      { task: READ_ONLY_TASK, title: "修复上传图标", wait: 0 },
      { ...CONTEXT, cwd: work },
    )
    assert.equal(reply.ok, true, reply.output)
    assert.equal(runner.calls.length, 1, "the worker was handed the job")
    assert.equal(runner.calls[0]?.task.startsWith(NOTE), true, "a worktree dispatch still opens with the note")
    assert.equal(runner.calls[0]?.task, `${NOTE}\n\n${READ_ONLY_TASK}`, "the note is composed in front of the caller's own task")
    assert.equal(runner.calls[0]?.focusId, ticket.id, "the job carries the ticket it was attributed to")
    assert.equal(getFocus(db, ticket.id)?.title, "修复上传图标", "the LLM's title is the ticket title")

    const second = await delegate.execute({ task: READ_ONLY_TASK, wait: 0 }, { ...CONTEXT, cwd: work })
    assert.equal(second.ok, true, second.output)
    assert.equal(runner.calls[1]?.focusId, ticket.id, "a dispatch with no title rides the same ticket")
    assert.equal(
      getFocus(db, ticket.id)?.title,
      "修复上传图标",
      "and leaves the title the ticket already carries, never one derived from the note",
    )
    assert.equal(listFocus(db, { includeDone: true }).length, 1, "no ticket is invented beside the open one")
  } finally {
    db.close()
  }
})

test("job_continue declares a title, and a continuation renames the ticket it inherits", async () => {
  const home = await scratchDir("ctrl-ticket-continue-home-")
  const db = openMemoryDb(":memory:")
  const parentId = "20261208T020202Z-bbbbbb"
  const runner = fakeRunner("20261208T020303Z-cccccc")
  try {
    const session = path.join(jobPaths(home, parentId).piDir, "session.jsonl")
    await mkdir(jobPaths(home, parentId).piDir, { recursive: true })
    await writeFile(session, "{\"type\":\"session\"}\n")
    writeJobMeta(home, {
      id: parentId,
      task: READ_ONLY_TASK,
      cwd: home,
      model: "parent-model",
      thinking: "high",
      startedAt: "2026-12-08T02:02:02.000Z",
      exitedAt: "2026-12-08T02:03:03.000Z",
      code: 0,
      pid: 0,
      focusId: "foc-inherited",
    })
    upsertFocus(db, { id: "foc-inherited", text: READ_ONLY_TASK, title: "父票标题", state: "doing", accept: "改完" })

    const tool = toolNamed(toolsFor(runner, home, db), "job_continue")
    const declared = propertiesOf(tool).title
    assert.ok(declared, "job_continue must declare a title property")
    assert.match(declared.description ?? "", /follow-up/u, "the description says it names the follow-up work")
    assert.match(declared.description ?? "", /Omit it and the continuation keeps/u, "and that omitting it keeps the parent ticket's title")

    const renamed = await tool.execute({ id: parentId, message: "继续把图标那条路径补上", title: "续跑：补图标路径" }, CONTEXT)
    assert.equal(renamed.ok, true, renamed.output)
    assert.equal(getFocus(db, "foc-inherited")?.title, "续跑：补图标路径", "the inherited ticket now carries the new title")

    const kept = await tool.execute({ id: parentId, message: "再跑一遍" }, CONTEXT)
    assert.equal(kept.ok, true, kept.output)
    assert.equal(getFocus(db, "foc-inherited")?.title, "续跑：补图标路径", "a continuation with no title leaves the ticket alone")
  } finally {
    db.close()
  }
})

test("focus_set still takes the title from the caller and never derives it from the text", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const created = await tool.execute({ text: "上传按钮的图标换掉", title: "修复上传图标" }, CONTEXT)
    assert.match(String(created.output), /^已新建：/u, String(created.output))
    const id = /\[open\] (\S+)/u.exec(String(created.output))?.[1] as string
    assert.equal(getFocus(db, id)?.title, "修复上传图标")
    assert.equal(getFocus(db, id)?.text, "上传按钮的图标换掉", "the text stays the body, not the title")
    const refused = await tool.execute({ text: "没有标题的新项" }, CONTEXT)
    assert.match(String(refused.output), /title/u, "a new item still needs a title, so nothing derives one from the text")
  } finally {
    db.close()
  }
})

test("a dispatched body is the work itself, in full", () => {
  const db = openMemoryDb(":memory:")
  try {
    const body = "把侧栏改成单层导航。\n验收：npx tsc --noEmit 与 npm test 全绿。"
    const ticket = openDispatchTicket(db, { task: body, source: "chat" })
    assert.equal(ticket.text, body, "the body is the work, every line of it")
    assert.equal(getFocus(db, ticket.id)?.text, body)
    assert.equal(ticket.title, "把侧栏改成单层导航。", "and only its first line names the ticket")
  } finally {
    db.close()
  }
})

test("an empty body falls back to the ticket's own name", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "", source: "chat" })
    assert.equal(ticket.text, "派单", "nothing to show means the ticket shows its own name")
    assert.equal(getFocus(db, ticket.id)?.text, "派单")
  } finally {
    db.close()
  }
})

test("a body with no environment notes is carried over unchanged", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: READ_ONLY_TASK, source: "chat" })
    assert.equal(ticket.text, READ_ONLY_TASK, "a plain dispatch keeps the words it was handed")
    const withPath = openDispatchTicket(db, { task: "看一眼 src/server/server.ts 的 dispatch 入口", source: "chat" })
    assert.equal(withPath.text, "看一眼 src/server/server.ts 的 dispatch 入口", "a path inside a sentence is work, not a footnote")
  } finally {
    db.close()
  }
})

test("a body the caller wrote line by line survives whole", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = "把侧栏改成单层导航。"
    const second = "验收：npx tsc --noEmit 与 npm test 全绿。"
    const task = [first, second].join("\n")
    const ticket = openDispatchTicket(db, { task, source: "chat" })
    assert.equal(ticket.text, `${first}\n${second}`, "every line the caller wrote is the work")
    assert.equal(ticket.title, first, "and the title still comes from the first real line")
  } finally {
    db.close()
  }
})
