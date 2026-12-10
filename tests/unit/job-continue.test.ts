import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import type { ToolContext } from "../../src/engine/durable.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import {
  jobPaths,
  listJobIds,
  readJob,
  readJobLogRaw,
  readJobMeta,
  resolveJobSession,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { waitForJob } from "../support/job-wait.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

process.env.CTRL_WORKER_PROTOCOL = "pi-json"

const FAKE_PI = `#!/bin/sh
printf 'args: %s\\n' "$*"
sleep "\${FAKE_PI_SLEEP:-0}"
printf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hidden"}}'
printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","model":"test-model","usage":{"input":11,"output":3,"cacheRead":2,"cacheWrite":0,"totalTokens":16,"cost":{"total":0}}}}'
printf '%s\\n' '{"type":"turn_end","message":{"role":"assistant","model":"test-model","usage":{"input":11,"output":3,"cacheRead":2,"cacheWrite":0,"totalTokens":16,"cost":{"total":0}}}}'
exit 0
`

const scratch: string[] = []
const dbs: DatabaseSync[] = []
let counter = 0

after(async () => {
  resetSettings()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-job-continue-"))
  scratch.push(dir)
  return dir
}

function nextId(): string {
  counter += 1
  return `20260101T000000Z-cont${String(counter).padStart(2, "0")}`
}

function toolContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 30_000, maxOutputChars: 8_000 }
}

async function until(check: () => boolean, why: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.ok(check(), why)
}

async function writeMeta(home: string, id: string, patch: Partial<Parameters<typeof writeJobMeta>[1]> = {}): Promise<void> {
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  await mkdir(jobPaths(home, id).piDir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: "parent task",
    cwd: home,
    model: "parent-model",
    thinking: "high",
    startedAt: "2026-01-01T00:00:00.000Z",
    exitedAt: "2026-01-01T00:01:00.000Z",
    code: 0,
    pid: 0,
    ...patch,
  })
}

async function makeFakePi(home: string): Promise<string> {
  const file = path.join(home, "fake-pi")
  await writeFile(file, FAKE_PI)
  await chmod(file, 0o755)
  return file
}

async function makeDb(home: string): Promise<DatabaseSync> {
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function toolsFor(runner: JobRunner, home: string): ReturnType<typeof createJobTools> {
  return createJobTools({ runner, agentHome: home })
}

test("job_continue refuses an unknown, running, queued or session-less job", async () => {
  const home = await makeHome()
  const runner = new JobRunner({ agentHome: home, piBin: process.execPath, model: "m", thinking: "low" })
  const tools = toolsFor(runner, home)
  const tool = tools.find((candidate) => candidate.name === "job_continue")
  assert.ok(tool)

  const missing = await tool.execute({ id: "20260101T000000Z-nope00", message: "继续" }, toolContext(home))
  assert.equal(missing.ok, false)
  assert.match(missing.output, /no such job/)

  const runningId = nextId()
  await writeMeta(home, runningId, {
    startedAt: new Date().toISOString(),
    exitedAt: undefined,
    pid: process.pid,
  })
  const running = await tool.execute({ id: runningId, message: "继续" }, toolContext(home))
  assert.equal(running.ok, false)
  assert.match(running.output, /still running/)
  assert.match(running.output, /job_stop/)

  const queuedId = nextId()
  await writeMeta(home, queuedId, { queuedAt: Date.now(), startedAt: undefined, pid: 0, exitedAt: undefined })
  const queued = await tool.execute({ id: queuedId, message: "继续" }, toolContext(home))
  assert.equal(queued.ok, false)
  assert.match(queued.output, /still queued/)

  const noSessionId = nextId()
  await writeMeta(home, noSessionId)
  const noSession = await tool.execute({ id: noSessionId, message: "继续" }, toolContext(home))
  assert.equal(noSession.ok, false)
  assert.match(noSession.output, /has no pi session/)
  assert.match(noSession.output, new RegExp(jobPaths(home, noSessionId).piDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))

  const empty = await tool.execute({ id: noSessionId, message: "   " }, toolContext(home))
  assert.equal(empty.ok, false)
  assert.match(empty.output, /non-empty message/)
})

test("job_continue resumes the newest session of the original job and accounts its own tokens", async () => {
  const home = await makeHome()
  const fakePi = await makeFakePi(home)
  const db = await makeDb(home)
  const parentId = nextId()
  await writeMeta(home, parentId)
  const piDir = jobPaths(home, parentId).piDir
  const older = path.join(piDir, "older.jsonl")
  const newest = path.join(piDir, "newest.jsonl")
  await writeFile(older, "{\"type\":\"session\"}\n")
  await writeFile(newest, "{\"type\":\"session\"}\n")
  await utimes(older, new Date(1_000), new Date(1_000 * 1_000))
  await utimes(newest, new Date(2_000), new Date(2_000 * 1_000))
  assert.equal(resolveJobSession(home, parentId), newest)

  const exited: JobView[] = []
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    model: "fallback-model",
    thinking: "low",
    usageDb: () => db,
    onExit: (job) => {
      exited.push(job)
    },
  })
  const tool = toolsFor(runner, home).find((candidate) => candidate.name === "job_continue")
  assert.ok(tool)

  const reply = await tool.execute({ id: parentId, message: "继续修那个 bug" }, toolContext(home))
  assert.equal(reply.ok, true, reply.output)
  assert.match(reply.output, /continued .* in the background/)
  assert.match(reply.output, new RegExp(`session: ${newest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))

  const childId = listJobIds(home).find((id) => id !== parentId)
  assert.ok(childId, "the continuation must create its own job")
  const settled = await waitForJob(home, childId, 10_000)
  assert.equal(settled?.state, "exited", "the continuation exits on its own although job_continue no longer blocks")
  const child = readJobMeta(home, childId)
  assert.ok(child)
  assert.equal(child.continuedFrom, parentId)
  assert.equal(child.cwd, home)
  assert.equal(child.model, "parent-model", "the continuation keeps the original model")
  assert.equal(child.thinking, "high", "the continuation keeps the original thinking budget")
  assert.notEqual(childId, parentId, "reusing the parent id would double count its tokens")
  assert.deepEqual(child.usage, {
    calls: 1,
    promptTokens: 13,
    completionTokens: 3,
    cachedTokens: 2,
    model: "test-model",
  })

  const log = readJobLogRaw(home, childId)
  assert.match(log, /-p 继续修那个 bug/)
  assert.match(log, /--mode json/)
  assert.match(log, new RegExp(`--session ${newest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
  assert.match(log, new RegExp(`--session-dir ${jobPaths(home, childId).piDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
  assert.match(log, /--model parent-model/)
  assert.match(log, /--thinking high/)
  assert.doesNotMatch(log, /message_update/, "the continuation still runs through the log filter")
  await until(
    () => exited.some((job) => job.id === childId && job.state === "exited"),
    `the continuation still wakes onExit: ${JSON.stringify(exited.map((job) => job.id))}`,
  )

  const rows = db.prepare("SELECT job_id, prompt_tokens, completion_tokens, cached_tokens, model FROM usage WHERE kind = 'worker'").all()
  assert.equal(rows.length, 1)
  const row = rows[0] as Record<string, unknown>
  assert.equal(row.job_id, childId)
  assert.equal(row.prompt_tokens, 13)
  assert.equal(row.completion_tokens, 3)
  assert.equal(row.cached_tokens, 2)
  assert.equal(row.model, "test-model")
})

test("a continuation runs in the surviving worktree and falls back to the original cwd", async () => {
  const home = await makeHome()
  const fakePi = await makeFakePi(home)
  const worktree = path.join(home, "tree")
  await mkdir(worktree, { recursive: true })
  const aliveId = nextId()
  await writeMeta(home, aliveId, { worktree, branch: "delegate/alive0", repoRoot: home })
  await mkdir(jobPaths(home, aliveId).piDir, { recursive: true })
  await writeFile(path.join(jobPaths(home, aliveId).piDir, "s.jsonl"), "{\"type\":\"session\"}\n")
  const goneId = nextId()
  await writeMeta(home, goneId, { worktree: path.join(home, "gone"), branch: "delegate/gone00", repoRoot: home })
  await mkdir(jobPaths(home, goneId).piDir, { recursive: true })
  await writeFile(path.join(jobPaths(home, goneId).piDir, "s.jsonl"), "{\"type\":\"session\"}\n")

  const runner = new JobRunner({ agentHome: home, piBin: fakePi, model: "m", thinking: "low" })
  const tool = toolsFor(runner, home).find((candidate) => candidate.name === "job_continue")
  assert.ok(tool)

  const fromTree = await tool.execute({ id: aliveId, message: "在 worktree 里继续", wait: 10_000 }, toolContext(home))
  assert.equal(fromTree.ok, true, fromTree.output)
  const treeChild = listJobIds(home).find((id) => id !== aliveId && id !== goneId && readJobMeta(home, id)?.continuedFrom === aliveId)
  assert.ok(treeChild)
  assert.equal(readJobMeta(home, treeChild)?.cwd, worktree)

  const fromGone = await tool.execute({ id: goneId, message: "回原目录继续", wait: 10_000 }, toolContext(home))
  assert.equal(fromGone.ok, true, fromGone.output)
  const goneChild = listJobIds(home).find((id) => readJobMeta(home, id)?.continuedFrom === goneId)
  assert.ok(goneChild)
  assert.equal(readJobMeta(home, goneChild)?.cwd, home)
})

test("a chained continuation follows continuedFrom back to the session that exists", async () => {
  const home = await makeHome()
  const fakePi = await makeFakePi(home)
  const rootId = nextId()
  await writeMeta(home, rootId)
  const rootSession = path.join(jobPaths(home, rootId).piDir, "root.jsonl")
  await writeFile(rootSession, "{\"type\":\"session\"}\n")

  const middleId = nextId()
  await writeMeta(home, middleId, { continuedFrom: rootId, startedAt: new Date().toISOString() })
  assert.equal(resolveJobSession(home, middleId), rootSession, "an empty pi dir inherits the parent session")

  const runner = new JobRunner({ agentHome: home, piBin: fakePi, model: "m", thinking: "low" })
  const tool = toolsFor(runner, home).find((candidate) => candidate.name === "job_continue")
  assert.ok(tool)
  const reply = await tool.execute({ id: middleId, message: "第三代继续", wait: 10_000 }, toolContext(home))
  assert.equal(reply.ok, true, reply.output)
  const childId = listJobIds(home).find((id) => readJobMeta(home, id)?.continuedFrom === middleId)
  assert.ok(childId)
  const sessionLine = new RegExp(`--session ${rootSession.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
  await until(() => sessionLine.test(readJobLogRaw(home, childId)), "the continuation must log the inherited session")
})

test("a continuation waits in the queue when every worker slot is busy", async () => {
  const home = await makeHome()
  seedSettings({ maxWorkers: 1 })
  try {
    const busyId = nextId()
    await writeMeta(home, busyId, { startedAt: new Date().toISOString(), exitedAt: undefined, pid: process.pid })
    const parentId = nextId()
    await writeMeta(home, parentId)
    await mkdir(jobPaths(home, parentId).piDir, { recursive: true })
    await writeFile(path.join(jobPaths(home, parentId).piDir, "s.jsonl"), "{\"type\":\"session\"}\n")

    const runner = new JobRunner({ agentHome: home, piBin: process.execPath, model: "m", thinking: "low" })
    const tool = toolsFor(runner, home).find((candidate) => candidate.name === "job_continue")
    assert.ok(tool)
    const reply = await tool.execute({ id: parentId, message: "排队继续" }, toolContext(home))
    assert.equal(reply.ok, true, reply.output)
    assert.match(reply.output, /queued continuation/)
    assert.match(reply.output, /starts by itself/)
    const queued = listJobIds(home)
      .map((id) => readJob(home, id))
      .filter((job) => job?.state === "queued")
    assert.equal(queued.length, 1)
    assert.equal(queued[0]?.continuedFrom, parentId)
    assert.equal(runner.queuePosition(queued[0]?.id as string), 1)

    const duplicate = await tool.execute({ id: parentId, message: "并发重复续跑" }, toolContext(home))
    assert.equal(duplicate.ok, false)
    assert.match(duplicate.output, /already has an active continuation/)
  } finally {
    resetSettings()
  }
})
