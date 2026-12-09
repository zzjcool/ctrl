import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { after, test } from "node:test"
import { executeTool } from "../../src/engine/tools.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { DELEGATE_WORKTREE_TIMEOUT_MS } from "../../src/jobs/delegate-worktree.ts"
import { LOG_FILTER_MODULE, LOG_HEARTBEAT_MS, startLogHeartbeat } from "../../src/jobs/log-filter.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import {
  createJobPaths,
  jobsDir,
  newJobId,
  readJobMeta,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import { DELEGATE_TIMEOUT_MS, createJobTools, isAutoDispatchTicketSource, resolveDelegateFocus } from "../../src/jobs/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, listFocus, openDispatchTicket, upsertFocus } from "../../src/memory/focus.ts"

const scratch: string[] = []

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function gitRepo(): string {
  const dir = scratchDir("ctrl-issue9-repo-")
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir })
  execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], {
    cwd: dir,
  })
  return dir
}

function ctx(cwd: string, maxOutputChars = 8_000): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars }
}

const READ_ONLY_TASK = "只读：看一眼 src/jobs/store.ts 顶部的导出，报告行号"

after(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("executeTool truncateMode head-tail keeps the head metadata and the tail conclusion", async () => {
  const head = "HEAD-METADATA: job 20260101T000000Z-aaaaaa state=exited\n"
  const body = "x".repeat(40_000)
  const tail = "\nTAIL-CONCLUSION: all four gates are green\n"
  const result = await executeTool(
    {
      name: "long-output",
      description: "a job log with a long middle",
      parameters: { type: "object", properties: {} },
      truncateMode: "head-tail",
      execute: async () => ({ ok: true, output: `${head}${body}${tail}` }),
    },
    {},
    ctx("/w", 800),
  )
  assert.equal(result.ok, true)
  assert.ok(result.output.startsWith("HEAD-METADATA"), "the head metadata survives")
  assert.ok(result.output.trimEnd().endsWith("all four gates are green"), "the tail conclusion survives")
  assert.match(result.output, /\.\.\. \[truncated \d+ chars\] \.\.\./, "the omission marker names how much was dropped")
  assert.ok(result.output.length <= 1_200, "the marker does not blow the budget")
})

test("executeTool defaults to the head mode when a spec sets no truncateMode", async () => {
  const result = await executeTool(
    {
      name: "long-output-default",
      description: "a job log with a long middle",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true, output: `HEAD-KEPT\n${"y".repeat(40_000)}\nTAIL-DROPPED` }),
    },
    {},
    ctx("/w", 400),
  )
  assert.ok(result.output.startsWith("HEAD-KEPT"), "the head is what the default keeps")
  assert.ok(!result.output.includes("TAIL-DROPPED"), "the default still cuts the tail")
  assert.match(result.output, /\.\.\. \[truncated \d+ chars\]$/)
})

test("executeTool truncateMode tail keeps only the end", async () => {
  const result = await executeTool(
    {
      name: "long-output-tail",
      description: "a log whose end matters",
      parameters: { type: "object", properties: {} },
      truncateMode: "tail",
      execute: async () => ({ ok: true, output: `HEAD-DROPPED\n${"z".repeat(40_000)}\nTAIL-KEPT` }),
    },
    {},
    ctx("/w", 400),
  )
  assert.ok(result.output.trimEnd().endsWith("TAIL-KEPT"), "the tail survives")
  assert.ok(!result.output.includes("HEAD-DROPPED"), "the head is gone")
  assert.match(result.output, /^\.\.\. \[truncated \d+ chars\]/)
})

test("job_status declares the head-tail truncation mode", () => {
  const db = openMemoryDb(":memory:")
  const home = scratchDir("ctrl-issue9-tools-")
  try {
    const tools = createJobTools({ runner: { maxWorkers: 1 } as unknown as JobRunner, agentHome: home, db })
    const status = tools.find((tool) => tool.name === "job_status")
    assert.ok(status, "job_status is missing")
    assert.equal(status.truncateMode, "head-tail", "the tail of a worker log is the conclusion")
    const delegate = tools.find((tool) => tool.name === "delegate")
    assert.ok(delegate, "delegate is missing")
    assert.equal(delegate.truncateMode, undefined, "other tools keep the default shape")
  } finally {
    db.close()
  }
})

test("resolveDelegateFocus never attributes to an auto-dispatch ticket", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "只读：派出去的活", source: "chat" })
    assert.deepEqual(resolveDelegateFocus(db, ""), {}, "a chat ticket is not a business focus")
    upsertFocus(db, { id: "foc-business", text: "用户自己维护的活", state: "doing", accept: "做完" })
    const attributed = resolveDelegateFocus(db, "")
    assert.equal(attributed.focusId, "foc-business", "a single business doing focus is still attributed")
    assert.notEqual(attributed.focusId, ticket.id, "the auto ticket stays out of the way")
    assert.equal(getFocus(db, ticket.id)?.source, "chat")
  } finally {
    db.close()
  }
})

interface DelegateCall {
  task: string
  cwd: string
  focusId?: string
}

interface FakeRunner {
  maxWorkers: number
  calls: DelegateCall[]
  delegate(input: DelegateCall, fallbackCwd: string): { ok: boolean; id?: string; state?: string; output: string }
}

function fakeRunner(reply: (call: DelegateCall, index: number) => { ok: boolean; id?: string; state?: string; output: string }): FakeRunner {
  const calls: DelegateCall[] = []
  return {
    maxWorkers: 4,
    calls,
    delegate(input) {
      const index = calls.length
      calls.push(input)
      return reply(input, index)
    },
  }
}

function delegateTool(
  runner: FakeRunner,
  db: ReturnType<typeof openMemoryDb>,
  home: string,
  planWorktree?: (options: { cwd: string }) => Promise<{
    cwd: string
    mode: "auto"
    root?: string
    worktree?: string
    branch?: string
    warnings: string[]
  }>,
): ToolSpec {
  const tools = createJobTools({
    runner: runner as unknown as JobRunner,
    agentHome: home,
    db,
    ...(planWorktree === undefined ? {} : { planWorktree: planWorktree as never }),
  })
  const tool = tools.find((candidate) => candidate.name === "delegate")
  assert.ok(tool, "delegate is missing")
  return tool
}

test("two no-arg delegates ride the only doing ticket and open none of their own", async () => {
  const home = scratchDir("ctrl-issue9-chat-")
  const work = scratchDir("ctrl-issue9-chat-work-")
  const db = openMemoryDb(":memory:")
  const ids = ["20261130T101010Z-aaaaaa", "20261130T101011Z-bbbbbb"]
  const runner = fakeRunner((_call, index) => {
    const id = ids[index] as string
    return { ok: true, id, state: "running", output: `started job ${id}` }
  })
  try {
    const ticket = upsertFocus(db, { id: "foc-issue9", text: READ_ONLY_TASK, title: "派出去的活", state: "doing" })
    const tool = delegateTool(runner, db, home)
    const first = await tool.execute({ task: `${READ_ONLY_TASK}（第一票）`, wait: 0 }, ctx(work))
    const second = await tool.execute({ task: `${READ_ONLY_TASK}（第二票）`, wait: 0 }, ctx(work))
    assert.equal(first.ok, true, first.output)
    assert.equal(second.ok, true, second.output)
    assert.equal(runner.calls.length, 2)
    const firstFocus = runner.calls[0]?.focusId
    const secondFocus = runner.calls[1]?.focusId
    assert.equal(firstFocus, ticket.id, "the first dispatch rides the only doing ticket")
    assert.equal(secondFocus, ticket.id, "and so does the second, because none is invented for it")
    const rows = listFocus(db, { includeDone: true })
    assert.equal(rows.length, 1, "two dispatches leave the board exactly as they found it")
    assert.deepEqual(
      rows.filter((item) => isAutoDispatchTicketSource(item.source)),
      [],
      "no dispatch ticket is grafted onto the board",
    )
  } finally {
    db.close()
  }
})

test("a failed delegate leaves the board exactly as it found it", async () => {
  const home = scratchDir("ctrl-issue9-fail-")
  const work = scratchDir("ctrl-issue9-fail-work-")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner(() => ({ ok: false, output: "delegate cwd does not exist: /nope" }))
  try {
    const ticket = upsertFocus(db, { id: "foc-issue9-fail", text: READ_ONLY_TASK, title: "失败的派单", state: "doing" })
    const before = listFocus(db, { includeDone: true })
    const tool = delegateTool(runner, db, home)
    const result = await tool.execute({ task: READ_ONLY_TASK, wait: 0 }, ctx(work))
    assert.equal(result.ok, false)
    assert.match(result.output, /delegate cwd does not exist/)
    assert.deepEqual(
      listFocus(db, { includeDone: true }),
      before,
      "a failed dispatch writes no ticket, because it never opened one",
    )
    assert.equal(getFocus(db, ticket.id)?.state, "doing", "the ticket is left where the user put it")
    assert.doesNotMatch(result.output, /was closed again/, "there is no ticket of the delegate's own to roll back")
  } finally {
    db.close()
  }
})

test("a failed delegate removes the worktree it had just created", async () => {
  const repo = gitRepo()
  const home = scratchDir("ctrl-issue9-wt-home-")
  const worktree = path.join(scratchDir("ctrl-issue9-wt-parent-"), "tree")
  execFileSync("git", ["worktree", "add", "-q", "-b", "delegate/issue-9", worktree], { cwd: repo })
  assert.ok(statSync(worktree).isDirectory(), "the worktree exists before the dispatch")
  const db = openMemoryDb(":memory:")
  const runner = fakeRunner(() => ({ ok: false, output: "the worker could not start" }))
  try {
    upsertFocus(db, { id: "foc-issue9-wt", text: READ_ONLY_TASK, title: "失败后收尾", state: "doing" })
    const tool = delegateTool(runner, db, home, async () => ({
      cwd: worktree,
      mode: "auto",
      root: repo,
      worktree,
      branch: "delegate/issue-9",
      warnings: [],
    }))
    const result = await tool.execute({ task: READ_ONLY_TASK, wait: 0 }, ctx(repo))
    assert.equal(result.ok, false)
    assert.equal(
      (() => {
        try {
          statSync(worktree)
          return true
        } catch {
          return false
        }
      })(),
      false,
      "the leaked worktree is gone",
    )
  } finally {
    db.close()
  }
})

test("a delegate that lands on an existing job leaves the board alone", async () => {
  const home = scratchDir("ctrl-issue9-dedupe-")
  const work = scratchDir("ctrl-issue9-dedupe-work-")
  const db = openMemoryDb(":memory:")
  const existing = newJobId(new Date("2026-11-30T10:00:00Z"), "dedupe")
  writeJobMeta(home, {
    id: existing,
    task: "老活",
    cwd: work,
    model: "m",
    thinking: "low",
    startedAt: "2026-11-30T10:00:00.000Z",
    pid: 1,
  })
  const runner = fakeRunner(() => ({
    ok: true,
    id: existing,
    state: "queued",
    output: `job ${existing} is already queued for this task — it starts by itself when a worker exits`,
  }))
  try {
    const ticket = upsertFocus(db, { id: "foc-issue9-dedupe", text: READ_ONLY_TASK, title: "重复派单", state: "doing" })
    const tool = delegateTool(runner, db, home)
    const result = await tool.execute({ task: READ_ONLY_TASK, wait: 0 }, ctx(work))
    assert.equal(result.ok, true, "the queued job is still the answer")
    assert.match(result.output, /already queued/)
    const rows = listFocus(db, { includeDone: true })
    assert.equal(rows.length, 1, "no second ticket is grafted onto the old job")
    assert.equal(getFocus(db, ticket.id)?.state, "doing", "and the ticket the delegate rode is not rolled back")
  } finally {
    db.close()
  }
})

test("a job that already carries another worktree keeps it", async () => {
  const home = scratchDir("ctrl-issue9-meta-")
  const work = scratchDir("ctrl-issue9-meta-work-")
  const db = openMemoryDb(":memory:")
  const id = newJobId(new Date("2026-11-30T10:00:00Z"), "keep01")
  const runner = fakeRunner(() => {
    writeJobMeta(home, {
      id,
      task: "老活",
      cwd: "/old/tree",
      model: "m",
      thinking: "low",
      worktree: "/old/tree",
      startedAt: "2026-11-30T10:00:00.000Z",
      pid: 1,
    })
    return { ok: true, id, state: "running", output: `started job ${id}` }
  })
  try {
    upsertFocus(db, { id: "foc-issue9-meta", text: READ_ONLY_TASK, title: "保留 worktree", state: "doing" })
    const tool = delegateTool(runner, db, home)
    const result = await tool.execute({ task: READ_ONLY_TASK, wait: 0 }, ctx(work))
    assert.equal(result.ok, true, result.output)
    assert.equal(readJobMeta(home, id)?.worktree, "/old/tree", "the recorded worktree is never overwritten")
    assert.match(result.output, /already carries the worktree/)
  } finally {
    db.close()
  }
})

test("createJobPaths retries an EEXIST id instead of giving up", () => {
  const home = scratchDir("ctrl-issue9-paths-")
  const fixed = new Date("2026-11-30T10:00:00Z")
  const taken = ["20261130T100000Z-retry1", "20261130T100000Z-retry2"]
  for (const id of taken) mkdirSync(path.join(jobsDir(home), id), { recursive: true })
  const ids = [...taken, "20261130T100000Z-retry3"]
  let cursor = 0
  const paths = createJobPaths(home, fixed, () => {
    const id = ids[cursor]
    cursor += 1
    assert.ok(id !== undefined, "the allocator ran out of ids")
    return id
  })
  assert.equal(paths.id, "20261130T100000Z-retry3", "the third attempt wins")
  assert.equal(cursor, 3, "both collisions were retried")
  assert.ok(statSync(paths.dir).isDirectory(), "the winner owns the directory")
  assert.throws(
    () => createJobPaths(home, fixed, () => "20261130T100000Z-retry1"),
    /could not allocate a job id/,
    "eight collisions give the friendly error, not a raw EEXIST",
  )
})

test("startLogHeartbeat keeps beating and stops when asked", async () => {
  let beats = 0
  const stop = startLogHeartbeat(() => {
    beats += 1
  }, 20)
  await new Promise((resolve) => setTimeout(resolve, 90))
  stop()
  const afterStop = beats
  assert.ok(afterStop >= 2, `the heartbeat fired while running, got ${afterStop}`)
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(beats, afterStop, "clearing the interval stops the beats")
})

test("the log filter refreshes the log mtime while a silent child runs", async () => {
  const dir = scratchDir("ctrl-issue9-log-")
  const logPath = path.join(dir, "out.log")
  await writeFile(logPath, "", "utf8")
  const fd = openSync(logPath, "a")
  const handle = spawn(process.execPath, ["--experimental-strip-types", LOG_FILTER_MODULE, "/bin/sh", "-c", "sleep 3"], {
    stdio: ["ignore", fd, "inherit"],
  })
  closeSync(fd)
  const exited = new Promise<number | null>((resolve) => handle.on("exit", (code) => resolve(code)))
  try {
    await new Promise((resolve) => setTimeout(resolve, 300))
    const before = statSync(logPath).mtimeMs
    await new Promise((resolve) => setTimeout(resolve, LOG_HEARTBEAT_MS * 3))
    const code = await exited
    assert.equal(code, 0, "the filter exits with the child")
    assert.ok(
      statSync(logPath).mtimeMs > before,
      "the silent child still sees the log mtime advance, so a stall sweep does not kill it",
    )
  } finally {
    if (handle.exitCode === null) handle.kill("SIGKILL")
  }
})

test("the delegate timeout budget covers the worktree budget", () => {
  assert.ok(
    DELEGATE_TIMEOUT_MS >= DELEGATE_WORKTREE_TIMEOUT_MS,
    `delegate must outlive its worktree budget: ${DELEGATE_TIMEOUT_MS} < ${DELEGATE_WORKTREE_TIMEOUT_MS}`,
  )
})
