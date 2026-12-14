import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { liveJobUsage } from "../../src/jobs/live-usage.ts"
import { jobPaths, readJob, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta, JobView } from "../../src/jobs/store.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs.splice(0)) await rmTree(dir)
})

interface JobFixture {
  home: string
  id: string
  logPath: string
}

async function makeHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-live-usage-"))
  dirs.push(home)
  return home
}

async function makeJob(extra: Partial<JobMeta> = {}, shared?: string): Promise<JobFixture> {
  const home = shared ?? (await makeHome())
  const id = extra.id ?? "20261214T070000Z-ab12cd"
  const paths = jobPaths(home, id)
  await mkdir(paths.piDir, { recursive: true })
  const meta: JobMeta = {
    id,
    task: "修登录",
    cwd: home,
    model: "",
    thinking: "low",
    pid: process.pid,
    startedAt: "2026-12-14T07:00:00.000Z",
    ...extra,
  }
  writeJobMeta(home, meta)
  return { home, id, logPath: path.join(paths.piDir, "2026-12-14T07-00-00-000Z_aaaa.jsonl") }
}

function entry(options: {
  at?: string
  input?: number
  output?: number
  cacheRead?: number
  model?: string
  role?: string
}): string {
  return `${JSON.stringify({
    type: "message",
    id: `m${Math.random().toString(16).slice(2)}`,
    timestamp: options.at ?? "2026-12-14T07:00:01.000Z",
    message: {
      role: options.role ?? "assistant",
      model: options.model ?? "workbuddy/deepseek-v4.1-flash",
      usage: {
        input: options.input ?? 100,
        output: options.output ?? 20,
        cacheRead: options.cacheRead ?? 0,
        cacheWrite: 0,
      },
    },
  })}\n`
}

async function append(logPath: string, text: string): Promise<void> {
  await appendFile(logPath, text)
}

function viewOf(home: string, id: string): JobView {
  const view = readJob(home, id)
  assert.ok(view !== undefined, "the job meta the test wrote must read back")
  return view as JobView
}

test("a running job answers the model it is answering with and the tokens it has spent so far", async () => {
  const job = await makeJob()
  await append(
    job.logPath,
    entry({ input: 100, output: 20, cacheRead: 500, model: "a/one" }) +
      entry({ input: 50, output: 10, cacheRead: 0, model: "b/two", at: "2026-12-14T07:00:05.000Z" }),
  )
  const summary = jobSummary(viewOf(job.home, job.id), job.home)
  assert.equal(summary.model, "b/two", "the model is the one the last answer named")
  assert.equal(summary.tokens, 180, "prompt plus completion, the cached read is not spent again")
})

test("each poll adds only the bytes the run appended, never the whole log again", async () => {
  const job = await makeJob()
  await append(job.logPath, entry({ input: 100, output: 20 }))
  assert.equal(jobSummary(viewOf(job.home, job.id), job.home).tokens, 120, "one answer so far")
  await append(job.logPath, entry({ input: 7, output: 3, at: "2026-12-14T07:00:09.000Z" }))
  assert.equal(jobSummary(viewOf(job.home, job.id), job.home).tokens, 130, "the second poll counts what it appended")
  assert.equal(jobSummary(viewOf(job.home, job.id), job.home).tokens, 130, "a poll with nothing new does not count twice")
})

test("a half-written line is not counted until its newline lands", async () => {
  const job = await makeJob()
  const next = entry({ input: 5, output: 1 })
  await writeFile(job.logPath, entry({ input: 100, output: 20 }) + next.trimEnd())
  assert.equal(jobSummary(viewOf(job.home, job.id), job.home).tokens, 120, "an unfinished line is not a measurement yet")
  await append(job.logPath, "\n")
  assert.equal(jobSummary(viewOf(job.home, job.id), job.home).tokens, 126, "the finished line counts once")
})

test("the settled usage is the number the card keeps, so the end of a run does not move it", async () => {
  const job = await makeJob({
    usage: {
      calls: 2,
      promptTokens: 150,
      completionTokens: 30,
      cachedTokens: 500,
      model: "workbuddy/deepseek-v4.1-flash",
    },
  })
  await append(job.logPath, entry({ input: 100, output: 20 }) + entry({ input: 50, output: 10 }))
  const summary = jobSummary(viewOf(job.home, job.id), job.home)
  assert.equal(summary.tokens, 180, "the settled total and the parsed log are the same measurement")
  assert.equal(summary.model, "workbuddy/deepseek-v4.1-flash", "the settled usage names the model too")
})

test("a run that never settled keeps the count it reached instead of dropping to a dash", async () => {
  const job = await makeJob({ exitedAt: "2026-12-14T07:00:20.000Z", signal: "SIGTERM", code: null })
  await append(job.logPath, entry({ input: 100, output: 20, cacheRead: 400 }))
  const summary = jobSummary(viewOf(job.home, job.id), job.home)
  assert.equal(summary.tokens, 120, "a killed run still spent what its log recorded")
  assert.equal(summary.model, "workbuddy/deepseek-v4.1-flash")
})

test("a continued job counts only the answers its own run appended", async () => {
  const home = await makeHome()
  const parent = await makeJob({ id: "20261214T060000Z-aa11bb" }, home)
  await append(
    parent.logPath,
    entry({ input: 900, output: 90, at: "2026-12-14T06:00:01.000Z" }) +
      entry({ input: 800, output: 80, at: "2026-12-14T06:00:02.000Z" }),
  )
  const child = await makeJob(
    {
      id: "20261214T061000Z-cc22dd",
      continuedFrom: parent.id,
      startedAt: "2026-12-14T06:10:00.000Z",
    },
    home,
  )
  await append(parent.logPath, entry({ input: 11, output: 4, at: "2026-12-14T06:10:05.000Z" }))
  const summary = jobSummary(viewOf(child.home, child.id), child.home)
  assert.equal(summary.tokens, 15, "the parent's earlier answers are not this run's spend")
  assert.equal(liveJobUsage(child.home, viewOf(child.home, child.id))?.calls, 1)
})

test("a queued job with no session yet answers the dash, not a zero", async () => {
  const job = await makeJob({ pid: 0, startedAt: undefined, queuedAt: Date.parse("2026-12-14T07:00:00.000Z") })
  const summary = jobSummary(viewOf(job.home, job.id), job.home)
  assert.equal(summary.state, "queued")
  assert.equal(summary.model, null)
  assert.equal(summary.tokens, null)
})

test("a truncated session starts the count over instead of subtracting from it", async () => {
  const job = await makeJob()
  await append(job.logPath, entry({ input: 100, output: 20 }))
  assert.equal(jobSummary(viewOf(job.home, job.id), job.home).tokens, 120)
  await writeFile(job.logPath, entry({ input: 3, output: 1 }))
  assert.equal(jobSummary(viewOf(job.home, job.id), job.home).tokens, 4, "a rewritten log is read from its start again")
})
