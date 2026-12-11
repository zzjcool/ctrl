import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { readFileSync, rmSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, beforeEach, test } from "node:test"
import type { TestContext } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { DEFAULT_MAX_QUEUED_JOBS, JobRunner, countQueuedJobs } from "../../src/jobs/runner.ts"
import type { RunnerConfig } from "../../src/jobs/runner.ts"
import {
  JOB_ID_PATTERN,
  MAX_OUTPUT_CHARS,
  countRunning,
  isProcessAlive,
  isProcessGroupAlive,
  jobPaths,
  listJobs,
  newJobId,
  readJob,
  readJobLog,
  readJobMeta,
  updateJobMeta,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import type { JobMeta, JobView } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const FAKE_PI_SOURCE = `#!/bin/sh
printf 'args: %s\\n' "$*"
if [ -n "$FAKE_PI_STDERR" ]; then printf '%s\\n' "$FAKE_PI_STDERR" >&2; fi
sleep "\${FAKE_PI_SLEEP:-0}"
i=0
while [ "$i" -lt "\${FAKE_PI_LINES:-0}" ]; do
  printf 'line %s\\n' "$i"
  i=$((i+1))
done
if [ -n "$FAKE_PI_IGNORE_TERM" ]; then
  trap '' TERM
  n=0
  while :; do sleep 1; n=$((n+1)); [ "$n" -ge "\${FAKE_PI_MAX_SECONDS:-60}" ] && exit 124; done
fi
if [ -n "$FAKE_PI_BIG" ]; then
  j=0
  while [ "$j" -lt "$FAKE_PI_BIG" ]; do
    echo "BIG-LINE-$j-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-END-$j"
    j=$((j+1))
  done
fi
printf 'done\\n'
exit "\${FAKE_PI_EXIT:-0}"
`

const ENV_KEYS = ["FAKE_PI_EXIT", "FAKE_PI_SLEEP", "FAKE_PI_LINES", "FAKE_PI_BIG", "FAKE_PI_STDERR", "FAKE_PI_IGNORE_TERM", "CTRL_WORKER_PROTOCOL"] as const
type EnvKey = (typeof ENV_KEYS)[number]

const savedEnv = new Map<EnvKey, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]))

function setEnv(vars: Partial<Record<EnvKey, string>>): void {
  for (const key of ENV_KEYS) {
    const value = vars[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

let fakePi: string
const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

let agentHome: string

function makeRunner(opts: Partial<RunnerConfig> = {}): JobRunner {
  return new JobRunner({
    agentHome,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    ...opts,
  })
}

function toolContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

function jobTool(runner: JobRunner, name: string) {
  const tool = createJobTools({ runner, agentHome }).find((candidate) => candidate.name === name)
  assert.ok(tool, `tool ${name} is missing from the frozen v3 set`)
  return tool
}

function idOf(output: string): string {
  const match = /^started job (\S+) — poll with job_status$/.exec(output)
  assert.ok(match, `unexpected delegate output: ${output}`)
  return match[1] as string
}

async function waitFor(
  read: () => JobView | undefined,
  done: (job: JobView) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<JobView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = read()
    if (job !== undefined && done(job)) return job
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(job)})`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function waitForLog(id: string, needle: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const text = readJobLog(agentHome, id, { full: true }).text
    if (text.includes(needle)) return text
    if (Date.now() > deadline) throw new Error(`the worker never wrote ${JSON.stringify(needle)}; log: ${text}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function deadPid(): number {
  for (let pid = 900_000; pid < 900_100; pid += 1) {
    if (!isProcessAlive(pid)) return pid
  }
  throw new Error("no free pid found")
}

function spyOnKills(t: TestContext): { calls: { pid: number; signal: string }[] } {
  const real = process.kill.bind(process)
  const calls: { pid: number; signal: string }[] = []
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    calls.push({ pid, signal: String(signal ?? 0) })
    return real(pid, signal)
  })
  return { calls }
}

async function drainJobs(runner: JobRunner, home: string = agentHome): Promise<void> {
  for (let round = 0; round < 24; round += 1) {
    const live = listJobs(home, { limit: 0 }).filter((job) => job.state === "running" || job.state === "queued")
    if (live.length === 0) return
    for (const job of live) await runner.stop(job.id)
  }
}

async function seedJobIn(
  home: string,
  id: string,
  meta: Partial<JobMeta> = {},
  startedAt: string = new Date().toISOString(),
): Promise<string> {
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: `seeded ${id}`,
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: meta.queuedAt === undefined ? startedAt : undefined,
    pid: deadPid(),
    ...meta,
  })
  return id
}

async function seedJob(id: string, startedAt: string, meta: Partial<JobMeta> = {}): Promise<string> {
  return await seedJobIn(agentHome, id, meta, startedAt)
}

beforeEach(() => {
  resetSettings()
})

before(async () => {
  const dir = await scratchDir("ctrl-fake-pi-")
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })
  agentHome = await scratchDir("ctrl-jobs-home-")
})

after(async () => {
  restoreEnv()
  for (const dir of scratch) await rm(dir, { recursive: true, force: true })
})

test("a job id is 20261120T080102Z-a1b2c3 shaped and sortable", () => {
  const early = newJobId(new Date("2026-11-20T08:01:02Z"), "aaaaaa")
  const late = newJobId(new Date("2026-11-20T08:01:03Z"), "bbbbbb")
  assert.equal(early, "20261120T080102Z-aaaaaa")
  assert.match(early, JOB_ID_PATTERN)
  assert.ok(early < late, "ids sort by time")
  assert.notEqual(newJobId(), newJobId(), "the suffix keeps two jobs in one second apart")
})

test("a worker runs the user's own pi: no extension lockdown, and its session lives in the job dir", () => {
  const runner = makeRunner()
  const id = "20261120T080102Z-a1b2c3"
  const argv = runner.workerArgv({ id, task: "t" })
  assert.ok(!argv.includes("-ne"), "workers do not blank out the user's packages")
  assert.ok(!argv.includes("--no-extensions"), "workers do not blank out the user's packages")
  assert.ok(!argv.includes("--no-session"), "a worker keeps a real session")
  assert.equal(argv[argv.indexOf("--session-dir") + 1], jobPaths(agentHome, id).piDir)
})

test("a worker is the user's own pi: no provider, model or thinking pins by default", () => {
  const runner = makeRunner({ piProvider: undefined, model: undefined, thinking: undefined })
  const id = "20261120T080102Z-a1b2c3"
  assert.deepEqual(runner.workerArgv({ id, task: "count the .ts files" }), [
    "-p",
    "count the .ts files",
    "--mode",
    "json",
    "--session-dir",
    jobPaths(agentHome, id).piDir,
  ])
})

test("the worker command line is the frozen one (CONTRACT §5.1)", () => {
  const runner = makeRunner({ piProvider: "any-endpoint" })
  const id = "20261120T080102Z-a1b2c3"
  assert.deepEqual(runner.workerArgv({ id, task: "count the .ts files" }), [
    "-p",
    "count the .ts files",
    "--provider",
    "any-endpoint",
    "--model",
    "test-model",
    "--thinking",
    "max",
    "--mode",
    "json",
    "--session-dir",
    jobPaths(agentHome, id).piDir,
  ])
  assert.ok(
    runner.workerArgv({ id: "20261120T080102Z-a1b2c3", task: "t" }).join(" ").includes("--mode json"),
    "the worker streams JSON events so its log shows progress and can be watched for stalls",
  )
  assert.deepEqual(
    runner.workerArgv({ id: "20261120T080102Z-a1b2c3", task: "t", model: "other/model", thinking: "low" }).slice(4, 8),
    ["--model", "other/model", "--thinking", "low"],
    "delegate may override model and thinking per job",
  )
})

test("delegate starts a detached pi worker, writes the job dir, and returns at once", async () => {
  setEnv({ FAKE_PI_SLEEP: "0.6" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const started = Date.now()
    const reply = runner.delegate({ task: "say hi" }, work)
    assert.equal(reply.ok, true, reply.output)
    assert.ok(Date.now() - started < 1_000, "delegate must not wait for the worker")
    assert.equal(reply.output, `started job ${reply.id} — poll with job_status`)

    const id = reply.id as string
    assert.match(id, JOB_ID_PATTERN)

    const paths = jobPaths(agentHome, id)
    assert.ok((await stat(paths.metaPath)).isFile())
    assert.ok((await stat(paths.logPath)).isFile())
    assert.ok((await stat(paths.piDir)).isDirectory())

    const meta = readJobMeta(agentHome, id)
    assert.equal(meta?.id, id)
    assert.equal(meta?.task, "say hi")
    assert.equal(meta?.cwd, work, "the job runs in the cwd delegate was given")
    assert.equal(meta?.model, "test-model")
    assert.equal(meta?.thinking, "max")
    assert.equal(typeof meta?.pid, "number")
    assert.ok((meta?.pid ?? 0) > 0, "the pid is on disk, not only in memory")
    assert.equal(meta?.exitedAt, undefined)
    assert.equal(readJob(agentHome, id)?.state, "running")

    const log = await waitForLog(id, "args: -p say hi --provider any-endpoint")
    assert.match(log, /--session-dir/)

    assert.equal(readJob(agentHome, id)?.state, "running")
    assert.equal(countRunning(agentHome), 1)

    const stopped = await runner.stop(id)
    assert.equal(stopped.ok, true, stopped.output)
  } finally {
    setEnv({})
  }
})

test("a finished worker is read from disk: state, exit code and the output tail", async () => {
  setEnv({ FAKE_PI_EXIT: "7", FAKE_PI_LINES: "3", FAKE_PI_STDERR: "something on stderr" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const reply = runner.delegate({ task: "fail please" }, work)
    const id = idOf(reply.output)

    const job = await waitFor(() => readJob(agentHome, id), (candidate) => candidate.exitedAt !== undefined, "job never finished")
    assert.equal(job.state, "failed")
    assert.equal(job.code, 7)
    assert.equal(typeof job.exitedAt, "string")
    assert.ok(job.elapsedMs >= 0)

    const status = jobTool(runner, "job_status")
    const shown = await status.execute({ id, lines: 40 }, toolContext(work))
    assert.equal(shown.ok, true, shown.output)
    assert.ok(shown.output.includes(`job ${id}`), shown.output)
    assert.match(shown.output, /state: failed {2}exit: 7/)
    assert.match(shown.output, /elapsed: \d+\.\ds/)
    assert.match(shown.output, /line 2/, "the tail carries the worker's own output")
    assert.match(shown.output, /done/)
    assert.match(shown.output, /something on stderr/, "stderr lands in the same log")

    assert.equal(readJob(agentHome, id)?.state, "failed")
    assert.equal(makeRunner().delegate({ task: "" }, work).ok, false, "and the cap/validation still answers")
  } finally {
    setEnv({})
  }
})

test("delegate past the concurrency cap queues the job instead of refusing it", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const running = ["cap one", "cap two", "cap three"].map((task) => runner.delegate({ task }, work))
    for (const reply of running) {
      assert.equal(reply.ok, true, reply.output)
      assert.equal(reply.state, "running", "a job that starts at once still says running")
    }
    assert.equal(countRunning(agentHome), 3)

    const queued = runner.delegate({ task: "cap four" }, work)
    assert.equal(queued.ok, true, queued.output)
    assert.equal(queued.state, "queued")
    assert.match(queued.output, /queued job/)
    assert.equal(queued.id, readJobMeta(agentHome, queued.id as string)?.id)

    const meta = readJobMeta(agentHome, queued.id as string)
    assert.equal(meta?.pid, 0, "a queued job has no process yet")
    assert.equal(typeof meta?.queuedAt, "number")
    assert.equal(readJob(agentHome, queued.id as string)?.state, "queued")
    assert.equal(countRunning(agentHome), 3, "the cap still holds with a job in the queue")
    assert.equal(countQueuedJobs(agentHome), 1)

    const shown = await jobTool(runner, "job_status").execute({ id: queued.id, wait: 0 }, toolContext(work))
    assert.match(shown.output, /state: queued/, "job_status shows the job waiting in line")

    await runner.stop(running[0]?.id as string)
    assert.equal(readJob(agentHome, queued.id as string)?.state, "running", "the freed slot starts the queued job")
    assert.equal(countRunning(agentHome), 3)
  } finally {
    await drainJobs(runner)
  }
})

test("the queue starts jobs the moment a slot frees up, oldest first", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  seedSettings({ maxWorkers: 1 })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const holder = runner.delegate({ task: "fifo holder" }, work)
    const first = runner.delegate({ task: "fifo first" }, work)
    const second = runner.delegate({ task: "fifo second" }, work)
    const third = runner.delegate({ task: "fifo third" }, work)
    for (const reply of [first, second, third]) assert.equal(reply.state, "queued", reply.output)
    assert.equal(countRunning(agentHome), 1)
    assert.equal(countQueuedJobs(agentHome), 3)

    await runner.stop(holder.id as string)
    assert.equal(readJob(agentHome, first.id as string)?.state, "running", "the oldest queued job goes first")
    assert.equal(readJob(agentHome, second.id as string)?.state, "queued")
    assert.equal(readJob(agentHome, third.id as string)?.state, "queued")
    assert.equal(countRunning(agentHome), 1)
    assert.equal(countQueuedJobs(agentHome), 2)

    await runner.stop(first.id as string)
    assert.equal(readJob(agentHome, second.id as string)?.state, "running", "then the next one in line")
    assert.equal(readJob(agentHome, third.id as string)?.state, "queued")
    assert.equal(countRunning(agentHome), 1)
    assert.equal(countQueuedJobs(agentHome), 1)
  } finally {
    await drainJobs(runner)
  }
})

test("the queue caps at eight jobs and keeps the eight that are already waiting", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  seedSettings({ maxWorkers: 1 })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    runner.delegate({ task: "full queue holder" }, work)
    const waiting: string[] = []
    for (let index = 0; index < DEFAULT_MAX_QUEUED_JOBS; index += 1) {
      const reply = runner.delegate({ task: `waiting ${index}` }, work)
      assert.equal(reply.state, "queued", reply.output)
      waiting.push(reply.id as string)
    }
    assert.equal(DEFAULT_MAX_QUEUED_JOBS, 8)
    assert.equal(countQueuedJobs(agentHome), 8)

    const overflow = runner.delegate({ task: "waiting 8" }, work)
    assert.equal(overflow.ok, false)
    assert.equal(overflow.id, undefined, "a refused delegate queues nothing")
    assert.match(overflow.output, /the queue is full \(8 jobs already waiting\)/)
    assert.match(overflow.output, /job_status/)
    assert.equal(countQueuedJobs(agentHome), 8, "the cap keeps the oldest eight instead of dropping one")
    assert.deepEqual(
      listJobs(agentHome, { limit: 0 })
        .filter((job) => job.state === "queued")
        .map((job) => job.id)
        .sort(),
      [...waiting].sort(),
    )
  } finally {
    await drainJobs(runner)
  }
})

test("delegating the same task twice while it waits answers with the queued job", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  seedSettings({ maxWorkers: 1 })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    runner.delegate({ task: "dedupe holder" }, work)
    const first = runner.delegate({ task: "the very same task" }, work)
    const second = runner.delegate({ task: "the very same task" }, work)
    assert.equal(first.state, "queued")
    assert.equal(second.state, "queued")
    assert.equal(second.id, first.id, "a repeat delegate does not pile a second copy into the queue")
    assert.match(second.output, /already queued/)
    assert.equal(countQueuedJobs(agentHome), 1)
  } finally {
    await drainJobs(runner)
  }
})

test("a fresh runner starts the jobs it finds queued, and leaves none behind", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const home = await scratchDir("ctrl-jobs-resume-")
  const work = await scratchDir("ctrl-jobs-work-")
  const queuedAt = Date.now()
  const older = "20261124T120000Z-queue1"
  const newer = "20261124T120001Z-queue2"
  await seedJobIn(home, older, { queuedAt: queuedAt - 2_000, pid: 0, cwd: work, task: "resume one" })
  await seedJobIn(home, newer, { queuedAt: queuedAt - 1_000, pid: 0, cwd: work, task: "resume two" })
  assert.equal(countQueuedJobs(home), 2)

  seedSettings({ maxWorkers: 2 })
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
  })
  try {
    const deadline = Date.now() + 10_000
    while (countRunning(home) < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(countRunning(home), 2, "both queued jobs were started by the boot pump")
    assert.equal(countQueuedJobs(home), 0)
    const resumed = readJobMeta(home, older)
    assert.ok((resumed?.pid ?? 0) > 0, "the queued job has a pid once it starts")
    assert.equal(resumed?.queuedAt, queuedAt - 2_000, "starting keeps the queue wait on disk")
    assert.equal(readJob(home, older)?.queuedMs, Math.max(0, Date.parse(String(resumed?.startedAt)) - (queuedAt - 2_000)))
    assert.equal(readJob(home, newer)?.state, "running")
  } finally {
    await drainJobs(runner, home)
  }
})

test("stopping a queued job cancels it without signalling anything", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  seedSettings({ maxWorkers: 1 })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const holder = runner.delegate({ task: "cancel holder" }, work)
    const waiting = runner.delegate({ task: "cancel me" }, work)
    assert.equal(waiting.state, "queued")

    const stop = jobTool(runner, "job_stop")
    const cancelled = await stop.execute({ id: waiting.id as string }, toolContext(work))
    assert.equal(cancelled.ok, true, cancelled.output)
    assert.match(cancelled.output, /cancelled queued job/)

    const job = readJob(agentHome, waiting.id as string)
    assert.equal(job?.state, "killed")
    assert.equal(typeof job?.queuedAt, "number", "cancelling keeps the queue history")
    assert.equal(job?.queuedMs, undefined, "a job that never ran has no queue wait")
    assert.equal(typeof job?.exitedAt, "string")
    assert.equal(countQueuedJobs(agentHome), 0)
    assert.equal(countRunning(agentHome), 1, "the running job is untouched")
    assert.equal(isProcessAlive(process.pid), true, "a queued cancel never kills pid 0")

    const again = await stop.execute({ id: waiting.id as string }, toolContext(work))
    assert.equal(again.ok, false)
    assert.match(again.output, /is not running \(killed\)/)
  } finally {
    await drainJobs(runner)
  }
})

test("a queued job that cannot start is marked failed and the queue keeps moving", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const home = await scratchDir("ctrl-jobs-broken-")
  const work = await scratchDir("ctrl-jobs-work-")
  const queuedAt = Date.now()
  const broken = "20261124T130000Z-broke1"
  const healthy = "20261124T130001Z-queue2"
  await seedJobIn(home, broken, { queuedAt: queuedAt - 2_000, pid: 0, cwd: work, task: "cannot start" })
  await mkdir(jobPaths(home, broken).logPath)
  await seedJobIn(home, healthy, { queuedAt: queuedAt - 1_000, pid: 0, cwd: work, task: "starts fine" })

  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    model: "test-model",
    thinking: "max",
  })
  try {
    const started = runner.pumpQueue()
    assert.deepEqual(started, [healthy], "one broken job does not stop the rest of the queue")

    const failed = readJob(home, broken)
    assert.equal(failed?.state, "failed")
    assert.equal(typeof failed?.queuedAt, "number", "the failed job keeps the queue history")
    assert.equal(failed?.queuedMs, undefined, "a job that never ran has no queue wait")
    assert.equal(readJob(home, healthy)?.state, "running")
    assert.equal(countRunning(home), 1)
    assert.equal(countQueuedJobs(home), 0)
  } finally {
    await drainJobs(runner, home)
  }
})

test("a queued job that spawned but could not be recorded is killed before it is marked failed", async (t) => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const home = await scratchDir("ctrl-jobs-ghost-")
  const work = await scratchDir("ctrl-jobs-work-")
  const ghost = "20261124T131000Z-ghost1"
  const blocker = `${jobPaths(home, ghost).metaPath}.tmp`
  await seedJobIn(home, ghost, { queuedAt: Date.now(), pid: 0, cwd: work, task: "spawn then fail" })
  await mkdir(blocker)

  const kills = spyOnKills(t)
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    model: "test-model",
    thinking: "max",
  })
  try {
    const started = runner.pumpQueue()
    rmSync(blocker, { recursive: true, force: true })
    assert.deepEqual(started, [], "a job that cannot be recorded is not reported as started")

    const hard = kills.calls.filter((call) => call.signal === "SIGKILL")
    assert.equal(hard.length, 1, `expected one SIGKILL, got ${JSON.stringify(kills.calls)}`)
    const target = hard[0]?.pid as number
    assert.ok(target < 0, "the whole process group is killed, not just the leader")
    assert.ok(-target > 1, `the worker pid is a real child, got ${target}`)

    const deadline = Date.now() + 5_000
    while (isProcessAlive(-target) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(isProcessAlive(-target), false, "no orphan worker is left running")
    assert.equal(runner.livePids().has(-target), false, "the runner forgets the pid it killed")

    const settled = await waitFor(() => readJob(home, ghost), (job) => job.state !== "queued", "the ghost never settled")
    assert.equal(settled.state, "killed")
    assert.equal(countQueuedJobs(home), 0, "the dead job is not pumped again")
  } finally {
    await drainJobs(runner, home)
  }
})

test("a queued job that never spawned sends no signal at all", async (t) => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const home = await scratchDir("ctrl-jobs-nopid-")
  const work = await scratchDir("ctrl-jobs-work-")
  const broken = "20261124T131100Z-nopid1"
  await seedJobIn(home, broken, { queuedAt: Date.now(), pid: 0, cwd: work, task: "never spawned" })
  await mkdir(jobPaths(home, broken).logPath)

  const kills = spyOnKills(t)
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    model: "test-model",
    thinking: "max",
  })
  try {
    assert.deepEqual(runner.pumpQueue(), [])
    assert.equal(readJob(home, broken)?.state, "failed")
    assert.deepEqual(
      kills.calls.filter((call) => call.signal !== "0"),
      [],
      "without a pid nothing may be signalled — kill(0) hits our own process group",
    )
    assert.equal(isProcessAlive(process.pid), true)
  } finally {
    await drainJobs(runner, home)
  }
})

test("pumpQueue is public, so the boot path starts the queue itself", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const home = await scratchDir("ctrl-jobs-pump-")
  const work = await scratchDir("ctrl-jobs-work-")
  const waiting = "20261124T131200Z-pumped"

  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    model: "test-model",
    thinking: "max",
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    await seedJobIn(home, waiting, { queuedAt: Date.now(), pid: 0, cwd: work, task: "pump me" })
    assert.equal(typeof runner.pumpQueue, "function", "callers outside the runner need it")
    assert.deepEqual(runner.pumpQueue(), [waiting])
    assert.equal(readJob(home, waiting)?.state, "running")
    assert.deepEqual(runner.pumpQueue(), [], "a second pump starts nothing twice")
    assert.equal(countRunning(home), 1)
  } finally {
    await drainJobs(runner, home)
  }
})

test("the queued delegate answer says it will be woken, so the agent does not poll", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  seedSettings({ maxWorkers: 1 })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    runner.delegate({ task: "wake holder" }, work)
    const reply = await jobTool(runner, "delegate").execute({ task: "只读 wake me", wait: 0 }, toolContext(work))
    assert.equal(reply.ok, true, reply.output)
    assert.match(reply.output, /queued job \S+/)
    assert.match(reply.output, /job_status shows where it is in line/, "the queue position hint survives")
    assert.match(reply.output, /starts on its own when your turn comes/)
    assert.match(reply.output, /you will be woken when it exits/)
    assert.match(reply.output, /Do not poll\./)
  } finally {
    await drainJobs(runner)
  }
})

test("delegate refuses a task or a cwd it cannot honour — without throwing", async () => {
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  assert.equal(runner.delegate({ task: "   " }, work).ok, false)
  assert.match(runner.delegate({ task: "x", cwd: "/definitely/not/here-ctrl" }, work).output, /cwd does not exist/)

  const nested = path.join(work, "sub")
  await mkdir(nested)
  const reply = runner.delegate({ task: "relative", cwd: "sub" }, work)
  assert.equal(reply.ok, true, reply.output)
  assert.equal(readJobMeta(agentHome, reply.id as string)?.cwd, nested)
  await runner.stop(reply.id as string)
})

test("job_status with no id lists the recent jobs, newest first", async () => {
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  setEnv({})
  const older = runner.delegate({ task: "an older task with a long tail so it gets cut in the listing" }, work)
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  const newer = runner.delegate({ task: "the newer one" }, work)
  for (const id of [older.id, newer.id]) {
    await waitFor(() => readJob(agentHome, id as string), (job) => job.state !== "running", "job never finished")
  }

  const status = jobTool(runner, "job_status")
  const reply = await status.execute({}, toolContext(work))
  assert.equal(reply.ok, true)
  const lines = reply.output.split("\n")
  assert.equal(lines[0]?.startsWith(newer.id as string), true, `newest first, got: ${reply.output}`)
  assert.equal(lines[1]?.startsWith(older.id as string), true)
  assert.match(lines[0] ?? "", /^\S+ {2}exited +[\d.]+s {2}the newer one$/)
  assert.ok(reply.output.includes("older task with a long tail"), "the task is shown")

  const tail = await status.execute({ id: newer.id, lines: 2 }, toolContext(work))
  assert.ok(tail.output.trimEnd().endsWith("done"), tail.output)
})

test("full=true returns the whole log but stops at 20000 characters and says so", async () => {
  setEnv({ FAKE_PI_BIG: "300" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const reply = runner.delegate({ task: "be loud" }, work)
    const id = idOf(reply.output)
    await waitFor(() => readJob(agentHome, id), (job) => job.state !== "running", "job never finished")

    const raw = readJobLog(agentHome, id, { full: true })
    assert.ok(raw.truncated, "a 30000+ character log must be cut")
    assert.equal(raw.text.length, MAX_OUTPUT_CHARS)
    assert.ok(raw.text.trimEnd().endsWith("done"), "the tail of the log is what survives")

    const status = jobTool(runner, "job_status")
    const shown = await status.execute({ id, full: true }, toolContext(work))
    assert.ok(shown.output.includes(`truncated to the last ${MAX_OUTPUT_CHARS} characters`), shown.output)
    assert.ok(shown.output.length < MAX_OUTPUT_CHARS + 2_000)

    const tail = await status.execute({ id }, toolContext(work))
    const body = tail.output.split("\n\n").slice(1).join("\n\n")
    assert.equal(body.trim().split("\n").length, 40, "default is the last 40 lines")
  } finally {
    setEnv({})
  }
})

test("job_stop SIGTERMs the worker and the job then reads killed from disk alone", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const reply = runner.delegate({ task: "hang around" }, work)
    const id = idOf(reply.output)
    const pid = readJobMeta(agentHome, id)?.pid ?? 0
    assert.equal(isProcessAlive(pid), true)

    const stop = jobTool(runner, "job_stop")
    const stopped = await stop.execute({ id }, toolContext(work))
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(stopped.output, `stopped ${id}`)
    assert.equal(isProcessAlive(pid), false, "the whole process group is gone")

    const job = readJob(agentHome, id)
    assert.equal(job?.state, "killed")
    assert.equal(job?.signal, "SIGTERM")
    assert.ok(typeof job?.exitedAt === "string")

    const again = await stop.execute({ id }, toolContext(work))
    assert.equal(again.ok, false)
    assert.match(again.output, /is not running \(killed\)/)
  } finally {
    setEnv({})
  }
})

test("a worker past the job timeout is killed by the sweep, and its log says why", async () => {
  setEnv({ FAKE_PI_SLEEP: "5" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    assert.equal(runner.jobTimeoutMinutes, 30)
    const reply = runner.delegate({ task: "never finishes" }, work)
    const id = idOf(reply.output)
    const pid = readJobMeta(agentHome, id)?.pid ?? 0
    assert.equal(isProcessAlive(pid), true)

    const stopped = await runner.sweepTimeouts(Date.now() + 31 * 60_000)
    assert.deepEqual(stopped, [id])

    const job = readJob(agentHome, id)
    assert.equal(job?.state, "killed")
    assert.equal(job?.signal, "SIGTERM")
    assert.equal(isProcessAlive(pid), false, "the worker's process group is gone")

    const log = readJobLog(agentHome, id, { full: true }).text
    assert.match(log, /ctrl: job exceeded 30m — stopped/)
    const status = jobTool(runner, "job_status")
    const shown = await status.execute({ id }, toolContext(work))
    assert.match(shown.output, /state: killed/)
    assert.match(shown.output, /ctrl: job exceeded 30m — stopped/)

    assert.deepEqual(await runner.sweepTimeouts(Date.now() + 31 * 60_000), [])
  } finally {
    setEnv({})
  }
})

test("the sweep leaves a worker alone until it is actually past the timeout", async () => {
  setEnv({ FAKE_PI_SLEEP: "5" })
  const work = await scratchDir("ctrl-jobs-work-")
  try {

    seedSettings({ jobTimeoutMinutes: 0 })
    const unlimited = makeRunner()
    assert.equal(unlimited.jobTimeoutMinutes, 0)
    assert.deepEqual(await unlimited.sweepTimeouts(Date.now() + 365 * 24 * 60 * 60_000), [])

    const runner = makeRunner()
    const reply = runner.delegate({ task: "still young" }, work)
    const id = idOf(reply.output)

    const startedAt = Date.parse(readJobMeta(agentHome, id)?.startedAt ?? "")
    assert.deepEqual(await unlimited.sweepTimeouts(startedAt + 365 * 24 * 60 * 60_000), [])
    assert.equal(readJob(agentHome, id)?.state, "running", "0 disables the sweep")

    seedSettings({ jobTimeoutMinutes: 30 })
    assert.deepEqual(await runner.sweepTimeouts(startedAt + 30 * 60_000), [], "elapsed == timeout is not over")
    assert.deepEqual(await runner.sweepTimeouts(), [])
    assert.equal(readJob(agentHome, id)?.state, "running")

    await runner.stop(id)
    assert.equal(readJob(agentHome, id)?.state, "killed")

    assert.equal(countRunning(agentHome), 0)
    assert.deepEqual(await runner.sweepTimeouts(Date.now() + 365 * 24 * 60 * 60_000), [])
  } finally {
    setEnv({})
  }
})

test("a worker that stopped writing its log is killed by the stall sweep, and its log says why", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    assert.equal(runner.stallMinutes, 8)
    const reply = runner.delegate({ task: "go quiet" }, work)
    const id = idOf(reply.output)
    const pid = readJobMeta(agentHome, id)?.pid ?? 0
    await waitForLog(id, "args: -p go quiet")

    const quietSince = new Date(Date.now() - 10 * 60_000)
    await utimes(jobPaths(agentHome, id).logPath, quietSince, quietSince)
    updateJobMeta(agentHome, id, { startedAt: quietSince.toISOString() })

    assert.deepEqual(await runner.sweepStalls(), [id])

    const job = readJob(agentHome, id)
    assert.equal(job?.state, "killed")
    assert.equal(job?.signal, "SIGTERM")
    assert.equal(isProcessAlive(pid), false, "the worker's process group is gone")

    const log = readJobLog(agentHome, id, { full: true }).text
    assert.match(log, /ctrl: no output for \d+m — stopped/)

    const shown = await jobTool(runner, "job_status").execute({ id }, toolContext(work))
    assert.match(shown.output, /state: killed/)
    assert.match(shown.output, /ctrl: no output for \d+m — stopped/, "the note survives the renderer as a plain line")

    assert.deepEqual(await runner.sweepStalls(), [])
  } finally {
    setEnv({})
  }
})

test("the stall sweep leaves a young worker and a busy worker alone", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const reply = runner.delegate({ task: "just started" }, work)
    const id = idOf(reply.output)
    await waitForLog(id, "args: -p just started")

    assert.deepEqual(await runner.sweepStalls(), [], "the two-minute grace covers a fresh worker")
    assert.equal(readJob(agentHome, id)?.state, "running")

    updateJobMeta(agentHome, id, { startedAt: new Date(Date.now() - 10 * 60_000).toISOString() })
    assert.deepEqual(await runner.sweepStalls(), [], "an old job whose log just grew is still working")
    assert.equal(readJob(agentHome, id)?.state, "running")

    await runner.stop(id)
    assert.equal(readJob(agentHome, id)?.state, "killed")
  } finally {
    setEnv({})
  }
})

test("stallMinutes 0 turns the stall sweep off", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const runner = makeRunner()
    const reply = runner.delegate({ task: "quiet for an hour" }, work)
    const id = idOf(reply.output)
    await waitForLog(id, "args: -p quiet for an hour")

    const quietSince = new Date(Date.now() - 60 * 60_000)
    await utimes(jobPaths(agentHome, id).logPath, quietSince, quietSince)
    updateJobMeta(agentHome, id, { startedAt: quietSince.toISOString() })

    seedSettings({ stallMinutes: 0 })
    assert.equal(runner.stallMinutes, 0)
    assert.deepEqual(await runner.sweepStalls(), [])
    assert.equal(readJob(agentHome, id)?.state, "running")

    seedSettings({ stallMinutes: 8 })
    assert.deepEqual(await runner.sweepStalls(), [id], "raising it back re-arms the sweep")
    assert.equal(readJob(agentHome, id)?.state, "killed")
  } finally {
    setEnv({})
  }
})

test("the tools answer a bad id with a sentence instead of throwing", async () => {
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  const status = jobTool(runner, "job_status")
  const stop = jobTool(runner, "job_stop")

  const missing = await status.execute({ id: "20261120T080102Z-ffffff" }, toolContext(work))
  assert.equal(missing.ok, false)
  assert.match(missing.output, /no such job/)

  const escaping = await status.execute({ id: "../../etc/passwd" }, toolContext(work))
  assert.equal(escaping.ok, false, "a path is not a job id")

  const stopMissing = await stop.execute({ id: "20261120T080102Z-ffffff" }, toolContext(work))
  assert.equal(stopMissing.ok, false)
  assert.match(stopMissing.output, /no such job/)

  const stopNothing = await stop.execute({}, toolContext(work))
  assert.equal(stopNothing.ok, false)
  assert.match(stopNothing.output, /requires an id/)
})

test("a job's state is derived from meta.json plus a liveness probe", async () => {
  const live = await seedJob(newJobId(new Date("2026-11-20T08:00:00Z"), "live01"), "2020-01-01T00:00:00.000Z", {
    pid: process.pid,
  })
  const dead = await seedJob(newJobId(new Date("2026-11-20T08:00:01Z"), "dead01"), "2020-01-01T00:00:01.000Z")
  const ok = await seedJob(newJobId(new Date("2026-11-20T08:00:02Z"), "ok0001"), "2020-01-01T00:00:02.000Z", {
    exitedAt: "2020-01-01T00:00:12.000Z",
    code: 0,
    signal: null,
  })
  const bad = await seedJob(newJobId(new Date("2026-11-20T08:00:03Z"), "bad001"), "2020-01-01T00:00:03.000Z", {
    exitedAt: "2020-01-01T00:00:13.000Z",
    code: 3,
    signal: null,
  })
  const killed = await seedJob(newJobId(new Date("2026-11-20T08:00:04Z"), "kill01"), "2020-01-01T00:00:04.000Z", {
    exitedAt: "2020-01-01T00:00:14.000Z",
    code: null,
    signal: "SIGTERM",
  })

  assert.equal(readJob(agentHome, live)?.state, "running", "a live pid is running")
  assert.equal(readJob(agentHome, dead)?.state, "lost", "gone with no exit recorded = ctrl died while it ran")
  assert.equal(readJob(agentHome, ok)?.state, "exited")
  assert.equal(readJob(agentHome, bad)?.state, "failed")
  assert.equal(readJob(agentHome, killed)?.state, "killed")

  assert.equal(readJob(agentHome, ok)?.elapsedMs, 10_000)
  assert.ok((readJob(agentHome, live)?.elapsedMs ?? 0) > 0)

  const seeded = [live, dead, ok, bad, killed]
  const listed = listJobs(agentHome, { limit: 0 })
    .map((job) => job.id)
    .filter((id) => seeded.includes(id))
  assert.deepEqual(listed, [killed, bad, ok, dead, live])

  const empty = await scratchDir("ctrl-jobs-empty-")
  assert.deepEqual(listJobs(empty), [])
  assert.equal(readJob(empty, "20261120T080102Z-ffffff"), undefined)
  assert.equal(countRunning(empty), 0)
})

test("a job directory that was hand-made in an earlier run is still readable", async () => {

  const home = await scratchDir("ctrl-jobs-handmade-")
  const id = "20261120T080102Z-a1b2c3"
  await mkdir(path.join(home, "jobs", id, "pi"), { recursive: true })
  await writeFile(
    path.join(home, "jobs", id, "meta.json"),
    JSON.stringify({
      id,
      task: "count the .ts files",
      cwd: "/tmp",
      model: "workbuddy/deepseek-v4.1-flash",
      thinking: "max",
      startedAt: new Date(Date.now() - 2_000).toISOString(),
      pid: deadPid(),
      exitedAt: new Date().toISOString(),
      code: 0,
    }),
  )
  await writeFile(path.join(home, "jobs", id, "out.log"), "found 42 files\ndone\n")

  const job = readJob(home, id)
  assert.equal(job?.state, "exited")
  assert.equal(job?.task, "count the .ts files")
  assert.equal(readJobLog(home, id).text, "found 42 files\ndone")

  const runner = makeRunner()
  const status = createJobTools({ runner, agentHome: home }).find((tool) => tool.name === "job_status")
  const shown = await status?.execute({ id }, toolContext("/tmp"))
  assert.match(shown?.output ?? "", /found 42 files/)
  assert.equal(shown?.output.split("\n\n").slice(1).join("\n\n").trimEnd(), "found 42 files\ndone", "plain log lines stay as they are")
})

test("job_status renders a JSONL worker log as a timeline", async () => {
  const home = await scratchDir("ctrl-jobs-jsonl-")
  const id = await seedJobIn(home, "20261120T080102Z-jsonl1", {
    exitedAt: new Date().toISOString(),
    code: 0,
    signal: null,
  })
  const stream = readFileSync(new URL("./fixtures/pi-json-stream.jsonl", import.meta.url), "utf8")
  const giant = JSON.stringify({ type: "agent_end", messages: [{ role: "system", content: "pad ".repeat(9_000) }] })
  await writeFile(path.join(home, "jobs", id, "out.log"), `${stream}${giant}\nctrl: no output for 4m — stopped\n`)

  const runner = makeRunner()
  const status = createJobTools({ runner, agentHome: home }).find((tool) => tool.name === "job_status")
  const shown = await status?.execute({ id }, toolContext("/tmp"))
  const body = (shown?.output ?? "").split("\n\n").slice(1).join("\n\n").trimEnd()
  assert.equal(
    body,
    [
      "→ bash: echo hello-ctrl",
      "← hello-ctrl",
      "assistant: The command printed `hello-ctrl`.",
      "ctrl: no output for 4m — stopped",
    ].join("\n"),
    shown?.output,
  )
  assert.ok(!shown?.output.includes("tool_execution_start"), "raw events do not leak into the status")
  assert.ok(
    body.includes("→ bash: echo hello-ctrl"),
    "a huge trailing event does not push the timeline out of the window",
  )
  assert.equal(body.split("\n").length, 4)
})

test("a missing pi binary is refused up front, not turned into a ghost job", async () => {
  const work = await scratchDir("ctrl-jobs-work-")
  const before = listJobs(agentHome, { limit: 0 }).length

  const missing = makeRunner({ piBin: "/definitely/not/a/pi-binary" }).delegate({ task: "will not start" }, work)
  assert.equal(missing.ok, false)
  assert.match(missing.output, /pi binary not found or not executable: \/definitely\/not\/a\/pi-binary/)
  assert.match(missing.output, /--pi-bin/)
  assert.equal(listJobs(agentHome, { limit: 0 }).length, before, "a refused delegate leaves no job directory")

  const onPath = makeRunner({ piBin: "ctrl-no-such-pi-binary" })
  assert.match(onPath.delegate({ task: "not on PATH" }, work).output, /pi binary not found/)
})

test("the delegate tool returns at once even when the worker is fast", async () => {
  setEnv({ FAKE_PI_SLEEP: "0.2", FAKE_PI_LINES: "1" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  const delegate = createJobTools({ runner, agentHome }).find((tool) => tool.name === "delegate")

  const reply = await delegate?.execute({ task: "只读 quick", wait: 5_000 }, toolContext(work))
  assert.equal(reply?.ok, true, reply?.output)
  assert.match(reply?.output ?? "", /started job/)
  assert.match(reply?.output ?? "", /you will be woken/)
})

test("job_status answers a running worker at once instead of blocking on it", async () => {
  setEnv({ FAKE_PI_SLEEP: "1.5" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  const tools = createJobTools({ runner, agentHome })
  const delegate = tools.find((tool) => tool.name === "delegate")
  const status = tools.find((tool) => tool.name === "job_status")
  const started = await delegate?.execute({ task: "只读 slowish" }, toolContext(work))
  const id = /job (\S+)/.exec(started?.output ?? "")?.[1] as string
  const at = Date.now()
  const shown = await status?.execute({ id }, toolContext(work))
  assert.match(shown?.output ?? "", /state: running/)
  assert.ok(Date.now() - at < 200, `job_status must not block on a running worker, waited ${Date.now() - at}ms`)
  await runner.stop(id)
})

test("a worker that ignores SIGTERM is still stopped, with SIGKILL", async () => {
  setEnv({ FAKE_PI_IGNORE_TERM: "1", CTRL_WORKER_PROTOCOL: "pi-json" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  const reply = runner.delegate({ task: "stubborn" }, work)
  const id = reply.id as string
  await waitForLog(id, "args: -p stubborn")
  await new Promise((resolve) => setTimeout(resolve, 400))
  const stopped = await runner.stop(id)
  assert.equal(stopped.ok, true, stopped.output)
  assert.match(stopped.output, /SIGKILL/)
  assert.equal(readJob(agentHome, id)?.state, "killed")
})

test("job_status answers a running job with a short tail instead of the whole log", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const runner = makeRunner()
  const work = await scratchDir("ctrl-jobs-work-")
  const tools = createJobTools({ runner, agentHome })
  const delegate = tools.find((tool) => tool.name === "delegate")
  const status = tools.find((tool) => tool.name === "job_status")
  const started = await delegate?.execute({ task: "只读 long", wait: 0 }, toolContext(work))
  const id = /job (\S+)/.exec(started?.output ?? "")?.[1] as string
  const running = await status?.execute({ id, wait: 0, full: true, lines: 500 }, toolContext(work))
  assert.match(running?.output ?? "", /state: running/)
  const lines = (running?.output ?? "").split("\n").length
  assert.ok(lines < 40, `a running job must not dump the log, got ${lines} lines`)
  await runner.stop(id)
})

test("the jobs API renders the stream instead of leaking raw pi JSON", async () => {
  const id = "20260101T000000Z-abc123"
  const dir = path.join(agentHome, "jobs", id)
  await mkdir(dir, { recursive: true })
  const lines = [
    { type: "session", id: "s" },
    { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "echo hi" } },
    { type: "tool_execution_end", toolCallId: "c1", result: "hi\n" },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done" } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    { type: "agent_end", messages: [{ role: "system", content: "x".repeat(30_000) }] },
  ]
  await writeFile(path.join(dir, "out.log"), lines.map((line) => JSON.stringify(line)).join("\n"))
  const summary = jobSummary(
    {
      id,
      state: "exited",
      task: "t",
      startedAt: "2026-01-01T00:00:00.000Z",
      elapsedMs: 1000,
      cwd: "/w",
      model: "m",
      thinking: "low",
      pid: 1,
    },
    agentHome,
  )
  const output = String(summary.output ?? "")
  assert.doesNotMatch(output, /\{"type":/)
  assert.match(output, /→ bash: echo hi/)
  assert.match(output, /assistant: done/)
})


test("a huge worker log is read from its tail instead of the whole file", async () => {
  const work = await scratchDir("ctrl-jobs-big-")
  const id = "20260101T000000Z-big001"
  const paths = jobPaths(agentHome, id)
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.metaPath, JSON.stringify({ id, state: "exited", startedAt: new Date().toISOString() }))
  const filler = "x".repeat(1024)
  const head = Array.from({ length: 5000 }, (_, i) => `${i} ${filler}`).join("\n")
  await writeFile(paths.logPath, `${head}\nlast line\n`)

  const started = Date.now()
  const log = readJobLog(agentHome, id, { full: true })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 500, `reading a 5MB log took ${elapsed}ms`)
  assert.match(log.text, /last line/)
  assert.equal(log.truncated, true)
  await rm(work, { recursive: true, force: true })
})

test("cancelling a queued job still tells the exit handler", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  seedSettings({ maxWorkers: 1 })
  const home = await scratchDir("ctrl-jobs-cancel-exit-")
  const exited: JobView[] = []
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    onExit: (job) => {
      exited.push(job)
    },
  })
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    runner.delegate({ task: "cancel exit holder" }, work)
    const waiting = runner.delegate({ task: "cancel exit me" }, work)
    assert.equal(waiting.state, "queued")

    const stop = jobTool(runner, "job_stop")
    const cancelled = await stop.execute({ id: waiting.id as string }, toolContext(work))
    assert.equal(cancelled.ok, true, cancelled.output)

    const told = exited.filter((job) => job.id === waiting.id)
    assert.equal(told.length, 1, "one queued cancel is one exit")
    assert.equal(told[0]?.state, "killed")
    assert.equal(told[0]?.signal, "SIGTERM")
    assert.equal(told[0]?.neverStarted, true, "the exit handler can see this job never ran")
  } finally {
    await drainJobs(runner, home)
  }
})

test("a queued job that cannot start still tells the exit handler", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  const home = await scratchDir("ctrl-jobs-broken-exit-")
  const work = await scratchDir("ctrl-jobs-work-")
  const broken = "20261124T140000Z-brokex"
  await seedJobIn(home, broken, { queuedAt: Date.now(), pid: 0, cwd: work, task: "cannot start" })
  await mkdir(jobPaths(home, broken).logPath)

  const exited: JobView[] = []
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    model: "test-model",
    thinking: "max",
    onExit: (job) => {
      exited.push(job)
    },
  })
  try {
    assert.deepEqual(runner.pumpQueue(), [])
    const told = exited.filter((job) => job.id === broken)
    assert.equal(told.length, 1, "a start failure is one exit")
    assert.equal(told[0]?.state, "failed")
    assert.equal(told[0]?.neverStarted, true, "the exit handler can see this job never ran")
  } finally {
    await drainJobs(runner, home)
  }
})

test("a child the runner still holds keeps its worker slot when disk disagrees", async () => {
  setEnv({ FAKE_PI_SLEEP: "30" })
  seedSettings({ maxWorkers: 1 })
  const home = await scratchDir("ctrl-jobs-slot-")
  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
  })
  const work = await scratchDir("ctrl-jobs-work-")
  try {
    const holder = runner.delegate({ task: "slot holder" }, work)
    assert.equal(holder.state, "running")
    updateJobMeta(home, holder.id as string, { exitedAt: new Date().toISOString(), code: 0, signal: null })
    assert.equal(countRunning(home), 0, "the disk alone says the slot is free")

    const waiting = runner.delegate({ task: "slot waiter" }, work)
    assert.equal(waiting.state, "queued", "the live child still occupies the slot")
  } finally {
    await drainJobs(runner, home)
  }
})

test("the process group probe sees a child that outlived its leader", async () => {
  const leader = spawn("/bin/sh", ["-c", "sleep 30 & exit 0"], { detached: true, stdio: "ignore" })
  const pid = leader.pid ?? 0
  assert.ok(pid > 0)
  leader.unref()
  try {
    const exitedAt = Date.now() + 5_000
    while (isProcessAlive(pid) && Date.now() < exitedAt) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(isProcessAlive(pid), false, "the leader is gone")
    assert.equal(isProcessGroupAlive(pid), true, "the lingering child keeps the group alive")

    process.kill(-pid, "SIGKILL")
    const killedAt = Date.now() + 5_000
    while (isProcessGroupAlive(pid) && Date.now() < killedAt) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(isProcessGroupAlive(pid), false, "killing the group clears the probe")
  } finally {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {

    }
  }
})
