import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import type { TestContext } from "node:test"
import {
  DEFAULT_JOB_TIMEOUT_MINUTES,
  DEFAULT_MAX_QUEUED_JOBS,
  DEFAULT_MAX_WORKERS,
  DEFAULT_STALL_MINUTES,
  JobRunner,
  STALL_GRACE_MS,
  countQueuedJobs,
} from "../../src/jobs/runner.ts"
import type { RunnerReply } from "../../src/jobs/runner.ts"
import { countRunning, jobPaths, readJob, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta, JobState } from "../../src/jobs/store.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const START = Date.parse("2026-11-24T12:00:00.000Z")

const scratch: string[] = []

after(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true })
})

beforeEach(() => {
  resetSettings()
})

async function makeHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ctrl-${prefix}-`))
  scratch.push(dir)
  return dir
}

function makeRunner(home: string): JobRunner {
  return new JobRunner({
    agentHome: home,
    piBin: process.execPath,
    piProvider: "any-endpoint",
    piExtension: "",
    model: "test-model",
    thinking: "max",
  })
}

async function seedJob(home: string, id: string, startedAt: number, meta: Partial<JobMeta> = {}): Promise<string> {
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: `seeded ${id}`,
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: new Date(startedAt).toISOString(),
    pid: 0,
    ...meta,
  })
  return id
}

function fakeProcs(t: TestContext, pids: number[]): Set<number> {
  const alive = new Set(pids)
  const real = process.kill.bind(process)
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number): boolean => {
    const target = Math.abs(pid)
    if (!alive.has(target)) return real(pid, signal) as boolean
    if (signal === undefined || signal === 0) return true
    if (pid < 0) throw Object.assign(new Error(`no such process group: ${target}`), { code: "ESRCH" })
    alive.delete(target)
    return true
  })
  return alive
}

interface StartInput {
  id: string
  task: string
  cwd: string
  model: string
  thinking: string
  startedAt: string
}

interface StubReply {
  ok: boolean
  output: string
  id?: string
  state?: JobState
}

function stubSpawn(runner: JobRunner, home: string, alive: Set<number>, firstPid: number): void {
  const next = { pid: firstPid }
  const target = runner as unknown as { startJob: (input: StartInput) => StubReply }
  target.startJob = (input: StartInput): StubReply => {
    next.pid += 1
    const pid = next.pid
    alive.add(pid)
    writeJobMeta(home, {
      id: input.id,
      task: input.task,
      cwd: input.cwd,
      model: input.model,
      thinking: input.thinking,
      startedAt: input.startedAt,
      pid,
    })
    const reply: RunnerReply = { ok: true, output: `started job ${input.id}`, id: input.id, state: "running" }
    return reply
  }
}

test("raising maxWorkers starts two more workers on the runner that was already built", async (t: TestContext) => {
  const home = await makeHome("settings-core-workers")
  const alive = fakeProcs(t, [7_100_001, 7_100_002, 7_100_003])
  await seedJob(home, "20261124T120001Z-wrk001", START, { pid: 7_100_001 })
  await seedJob(home, "20261124T120002Z-wrk002", START, { pid: 7_100_002 })
  await seedJob(home, "20261124T120003Z-wrk003", START, { pid: 7_100_003 })

  seedSettings({ maxWorkers: 3 })
  const runner = makeRunner(home)
  stubSpawn(runner, home, alive, 7_100_100)

  const fourth = runner.delegate({ task: "the fourth worker" }, home)
  assert.equal(fourth.state, "queued", fourth.output)
  assert.equal(countRunning(home), 3, "the cap of three still holds the fourth job back")

  seedSettings({ maxWorkers: 5 })
  const fifth = runner.delegate({ task: "the fifth worker" }, home)
  const sixth = runner.delegate({ task: "the sixth worker" }, home)
  assert.equal(fifth.state, "running", fifth.output)
  assert.equal(sixth.state, "running", sixth.output)
  assert.equal(countRunning(home), 5, "two more workers run without rebuilding the runner")
})

test("queued jobs start on the next pump at the new maxWorkers", async (t: TestContext) => {
  const home = await makeHome("settings-core-pump")
  const alive = fakeProcs(t, [7_200_001, 7_200_002, 7_200_003])
  await seedJob(home, "20261124T121001Z-run001", START, { pid: 7_200_001 })
  await seedJob(home, "20261124T121002Z-run002", START, { pid: 7_200_002 })
  await seedJob(home, "20261124T121003Z-run003", START, { pid: 7_200_003 })
  const oldest = await seedJob(home, "20261124T121004Z-que001", START, { pid: 0, queuedAt: START + 1_000 })
  const later = await seedJob(home, "20261124T121005Z-que002", START, { pid: 0, queuedAt: START + 2_000 })

  seedSettings({ maxWorkers: 3 })
  const runner = makeRunner(home)
  stubSpawn(runner, home, alive, 7_200_100)
  assert.equal(countQueuedJobs(home), 2)
  assert.deepEqual(runner.pumpQueue(), [], "the old cap of three has no room")

  seedSettings({ maxWorkers: 5 })
  assert.deepEqual(runner.pumpQueue(), [oldest, later], "the next pump starts both, oldest first")
  assert.equal(countQueuedJobs(home), 0)
  assert.equal(countRunning(home), 5)
})

test("maxQueuedJobs 0 refuses the job instead of queueing it", async (t: TestContext) => {
  const home = await makeHome("settings-core-noqueue")
  fakeProcs(t, [7_300_001, 7_300_002, 7_300_003])
  await seedJob(home, "20261124T122001Z-run001", START, { pid: 7_300_001 })
  await seedJob(home, "20261124T122002Z-run002", START, { pid: 7_300_002 })
  await seedJob(home, "20261124T122003Z-run003", START, { pid: 7_300_003 })

  seedSettings({ maxWorkers: 3, maxQueuedJobs: 0 })
  const runner = makeRunner(home)
  const refused = runner.delegate({ task: "the one too many" }, home)
  assert.equal(refused.ok, false)
  assert.equal(refused.id, undefined, "a refused delegate queues nothing")
  assert.equal(refused.state, undefined)
  assert.match(refused.output, /queue is off/)
  assert.equal(countQueuedJobs(home), 0, "no job waits in a queue that is closed")
  assert.equal(countRunning(home), 3)
})

test("jobTimeoutMinutes 0 leaves a job that has been running for hours alone", async (t: TestContext) => {
  const home = await makeHome("settings-core-notimeout")
  const alive = fakeProcs(t, [7_400_001])
  const id = await seedJob(home, "20261124T123001Z-lon001", START, { pid: 7_400_001 })
  const now = START + 3 * 60 * 60_000

  seedSettings({ jobTimeoutMinutes: 0 })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepTimeouts(now), [], "0 turns the hard timeout off")
  assert.equal(readJob(home, id)?.state, "running")

  seedSettings({ jobTimeoutMinutes: 30 })
  assert.deepEqual(await runner.sweepTimeouts(now), [id], "the same job dies once a limit is back")
  assert.equal(readJob(home, id)?.state, "killed")
  assert.equal(alive.has(7_400_001), false, "the worker was signalled exactly once")
})

test("stallMinutes 0 leaves a job whose log has been quiet for an hour alone", async (t: TestContext) => {
  const home = await makeHome("settings-core-nostall")
  const alive = fakeProcs(t, [7_500_001])
  const startedAt = START - 60 * 60_000
  const id = await seedJob(home, "20261124T124001Z-qut001", startedAt, { pid: 7_500_001 })
  const logPath = jobPaths(home, id).logPath
  await writeFile(logPath, "quiet for an hour\n")
  const quietSince = new Date(startedAt)
  await utimes(logPath, quietSince, quietSince)

  seedSettings({ stallMinutes: 0 })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepStalls(START), [], "0 turns the stall guard off")
  assert.equal(readJob(home, id)?.state, "running")

  seedSettings({ stallMinutes: 8 })
  assert.deepEqual(await runner.sweepStalls(START), [id], "eight quiet minutes kill the same job")
  assert.equal(readJob(home, id)?.state, "killed")
  assert.equal(alive.has(7_500_001), false, "the worker was signalled exactly once")
})

test("getIntSetting answers the code constants before any settings are loaded", async () => {
  resetSettings()
  assert.equal(getIntSetting("maxWorkers"), DEFAULT_MAX_WORKERS)
  assert.equal(getIntSetting("maxQueuedJobs"), DEFAULT_MAX_QUEUED_JOBS)
  assert.equal(getIntSetting("jobTimeoutMinutes"), DEFAULT_JOB_TIMEOUT_MINUTES)
  assert.equal(getIntSetting("stallMinutes"), DEFAULT_STALL_MINUTES)
  assert.equal(getIntSetting("stallGraceMs"), STALL_GRACE_MS)

  const runner = makeRunner(await makeHome("settings-core-defaults"))
  assert.equal(runner.maxWorkers, DEFAULT_MAX_WORKERS)
  assert.equal(runner.maxQueuedJobs, DEFAULT_MAX_QUEUED_JOBS)
  assert.equal(runner.jobTimeoutMinutes, DEFAULT_JOB_TIMEOUT_MINUTES)
  assert.equal(runner.stallMinutes, DEFAULT_STALL_MINUTES)
  assert.equal(runner.jobTimeoutMs, DEFAULT_JOB_TIMEOUT_MINUTES * 60_000)
  assert.equal(runner.stallMs, DEFAULT_STALL_MINUTES * 60_000)
})

test("lowering jobTimeoutMinutes kills a job that is already past the new limit", async (t: TestContext) => {
  const home = await makeHome("settings-core-shorter")
  fakeProcs(t, [7_600_001])
  const startedAt = START - 10 * 60_000
  const id = await seedJob(home, "20261124T125001Z-ten001", startedAt, { pid: 7_600_001 })

  seedSettings({ jobTimeoutMinutes: 30 })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepTimeouts(START), [], "ten minutes is inside the old thirty")
  assert.equal(readJob(home, id)?.state, "running")

  seedSettings({ jobTimeoutMinutes: 5 })
  assert.deepEqual(await runner.sweepTimeouts(START), [id], "the new five minute limit kills it at the next sweep")
  assert.equal(readJob(home, id)?.state, "killed")
})

test("stallGraceMs 0 drops the grace that protects a young job", async (t: TestContext) => {
  const home = await makeHome("settings-core-grace")
  fakeProcs(t, [7_700_001])
  const id = await seedJob(home, "20261124T126001Z-yng001", START - 10_000, { pid: 7_700_001 })
  const logPath = jobPaths(home, id).logPath
  await writeFile(logPath, "nothing for an hour\n")
  const quietSince = new Date(START - 60 * 60_000)
  await utimes(logPath, quietSince, quietSince)

  seedSettings({ stallMinutes: 8, stallGraceMs: STALL_GRACE_MS })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepStalls(START), [], "the two minute grace covers a ten second old job")

  seedSettings({ stallGraceMs: 0 })
  assert.deepEqual(await runner.sweepStalls(START), [id], "with no grace the quiet log is enough")
  assert.equal(readJob(home, id)?.state, "killed")
})
