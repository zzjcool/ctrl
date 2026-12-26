import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { jobPaths, readJob, writeJobMeta } from "../../src/jobs/store.ts"
import { JobSummaryStore, jobSummary } from "../../src/server/job-routes.ts"
import { rmTree } from "../support/scratch.ts"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rmTree(home)
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-summary-"))
  homes.push(dir)
  return dir
}

function seed(dir: string, options: { exited: boolean }): string {
  const id = "20261130T000000Z-aa0001"
  writeJobMeta(dir, {
    id,
    task: "count the files",
    cwd: "/w",
    model: "fake-model",
    thinking: "max",
    startedAt: new Date(Date.now() - 2_000).toISOString(),
    pid: 1,
    ...(options.exited ? { exitedAt: new Date().toISOString(), code: 0 } : {}),
  })
  return id
}

test("the summary keeps the log tail out of the second read", async () => {
  const dir = await home()
  const id = seed(dir, { exited: true })
  await writeFile(jobPaths(dir, id).logPath, "line one\nline two\n", "utf8")
  const cache = new JobSummaryStore()
  const job = readJob(dir, id)
  assert.ok(job)
  const first = jobSummary(job, dir, cache)
  assert.equal(cache.size(), 1)
  assert.match(String(first.output), /line two/)
  const second = jobSummary(job, dir, cache)
  assert.deepEqual(second, first, "the cached read answers the same shape")
})

test("a running job whose log grows is read again", async () => {
  const dir = await home()
  const id = seed(dir, { exited: false })
  await writeFile(jobPaths(dir, id).logPath, "first\n", "utf8")
  const cache = new JobSummaryStore()
  const job = readJob(dir, id)
  assert.ok(job)
  assert.match(String(jobSummary(job, dir, cache).output), /first/)
  await writeFile(jobPaths(dir, id).logPath, "first\nsecond line\n", "utf8")
  assert.match(String(jobSummary(job, dir, cache).output), /second line/)
  assert.equal(cache.size(), 2, "the new log identity is a new entry")
})

test("the cache never freezes the fields that move while a job runs", async () => {
  const dir = await home()
  const id = seed(dir, { exited: false })
  await writeFile(jobPaths(dir, id).logPath, "running now\n", "utf8")
  const cache = new JobSummaryStore()
  const running = readJob(dir, id)
  assert.ok(running)
  assert.equal(jobSummary(running, dir, cache).state, "running")
  writeJobMeta(dir, {
    id,
    task: "count the files",
    cwd: "/w",
    model: "fake-model",
    thinking: "max",
    startedAt: running.startedAt,
    pid: 1,
    exitedAt: new Date().toISOString(),
    code: 0,
  })
  const exited = readJob(dir, id)
  assert.ok(exited)
  const after = jobSummary(exited, dir, cache)
  assert.equal(after.state, "exited", "a cached output never pins the state")
  assert.equal(after.code, 0)
  assert.equal(typeof after.elapsedMs, "number")
  assert.match(String(after.output), /running now/, "the unchanged log is still served from the cache")
})

test("the store has a cap and a fresh read wins over an old entry", () => {
  const cache = new JobSummaryStore(2)
  cache.set("a", { output: "1" })
  cache.set("b", { output: "2" })
  assert.equal(cache.get("a")?.output, "1")
  cache.set("c", { output: "3" })
  assert.equal(cache.size(), 2)
  assert.equal(cache.get("b"), undefined, "the least recently used entry is the one that goes")
  cache.set("a", { output: "9" })
  assert.equal(cache.get("a")?.output, "9")
  cache.clear()
  assert.equal(cache.size(), 0)
})

test("a job with no log on disk is answered without a cache entry", async () => {
  const dir = await home()
  const id = seed(dir, { exited: true })
  const cache = new JobSummaryStore()
  const job = readJob(dir, id)
  assert.ok(job)
  const summary = jobSummary(job, dir, cache)
  assert.equal(summary.output, "")
  assert.equal(cache.size(), 0, "nothing to cache when the log file is missing")
})

test("jobSummary without a home still answers the frozen key set", () => {
  const summary = jobSummary({
    id: "20261130T000000Z-aa0002",
    task: "t",
    cwd: "/w",
    model: "m",
    thinking: "max",
    pid: 1,
    startedAt: new Date().toISOString(),
    elapsedMs: 5,
    state: "running",
  })
  assert.deepEqual(Object.keys(summary).sort(), [
    "branch",
    "code",
    "elapsedMs",
    "finishedAt",
    "focusId",
    "id",
    "lastLine",
    "model",
    "output",
    "queuedMs",
    "role",
    "startedAt",
    "state",
    "task",
    "tokens",
  ])
})
