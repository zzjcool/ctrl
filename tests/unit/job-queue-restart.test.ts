import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { TestContext } from "node:test"
import { attachLiveJobs } from "../../src/jobs/attach.ts"
import { JobRunner, countQueuedJobs } from "../../src/jobs/runner.ts"
import { jobPaths, listJobs, readJob, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta } from "../../src/jobs/store.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const START = Date.parse("2026-11-24T12:00:00.000Z")

const POLL_MS = 2_000

const RUNNING_PID = 5_101

const WORKER_SOURCE = `#!/bin/sh
printf 'queued worker is up\\n'
sleep 30
printf 'done\\n'
exit 0
`

const scratch: string[] = []

let fakePi = ""

before(async () => {
  const dir = await makeScratch("queue-restart-bin")
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, WORKER_SOURCE, { mode: 0o755 })
})

after(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true })
})

async function makeScratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ctrl-${prefix}-`))
  scratch.push(dir)
  return dir
}

async function seedJob(home: string, id: string, meta: Partial<JobMeta> = {}): Promise<string> {
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: `seeded ${id}`,
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: meta.queuedAt === undefined ? new Date(START).toISOString() : undefined,
    pid: 0,
    ...meta,
  })
  return id
}

interface FakeClock {
  now: () => number
  advance: (ms: number) => void
}

function fakeClock(start: number = START): FakeClock {
  let value = start
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms
    },
  }
}

interface PumpSpy {
  calls: number
  starts: string[][]
}

function spyPump(runner: JobRunner): PumpSpy {
  const spy: PumpSpy = { calls: 0, starts: [] }
  const real = runner.pumpQueue.bind(runner)
  runner.pumpQueue = () => {
    const started = real()
    spy.calls += 1
    spy.starts.push(started)
    return started
  }
  return spy
}

function makeRunner(home: string, maxWorkers: number): JobRunner {
  resetSettings()
  seedSettings({ maxWorkers })
  return new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    piExtension: "",
    model: "test-model",
    thinking: "max",
  })
}

async function drain(runner: JobRunner, home: string): Promise<void> {
  for (let round = 0; round < 16; round += 1) {
    const live = listJobs(home, { limit: 0 }).filter((job) => job.state === "running" || job.state === "queued")
    if (live.length === 0) return
    for (const job of live) await runner.stop(job.id)
  }
}

test("after a restart a dying worker starts the oldest queued job and only that one", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const home = await makeScratch("queue-restart")
  const work = await makeScratch("queue-restart-work")
  const clock = fakeClock()
  const running = await seedJob(home, "20261124T120000Z-runn01", { pid: RUNNING_PID, cwd: work })

  const runner = makeRunner(home, 1)
  await new Promise((resolve) => setImmediate(resolve))
  const pump = spyPump(runner)

  const oldest = await seedJob(home, "20261124T120001Z-queu01", { pid: 0, cwd: work, queuedAt: START + 1_000 })
  const later = await seedJob(home, "20261124T120002Z-queu02", { pid: 0, cwd: work, queuedAt: START + 2_000 })
  assert.equal(countQueuedJobs(home), 2, "both queued jobs are on disk before the attach runs")

  let alive = true
  const handle = attachLiveJobs({
    agentHome: home,
    onExit: () => {},
    onSettled: () => {
      runner.pumpQueue()
    },
    isAlive: (pid) => pid === RUNNING_PID && alive,
    now: clock.now,
    pollMs: POLL_MS,
    warn: () => {},
  })

  try {
    assert.deepEqual(handle.jobs(), [running], "the restarted attach takes over the live worker")
    t.mock.timers.tick(POLL_MS)
    assert.equal(pump.calls, 0, "a worker that is still alive never pumps the queue")
    assert.equal(readJob(home, oldest)?.state, "queued", "the queue waits for a free slot")
    assert.equal(readJob(home, later)?.state, "queued")

    alive = false
    clock.advance(1_000)
    t.mock.timers.tick(POLL_MS)

    assert.equal(pump.calls, 1, "settling the worker wakes the queue exactly once")
    assert.deepEqual(pump.starts, [[oldest]], "exactly one job starts, and it is the oldest one")
    assert.equal(readJobMeta(home, running)?.recovered, true, "attach wrote the recovered exit record")
    assert.equal(readJobMeta(home, running)?.exitedAt, new Date(START + 1_000).toISOString())
    assert.equal(readJob(home, oldest)?.state, "running", "the queued job really runs now")
    assert.ok((readJobMeta(home, oldest)?.pid ?? 0) > 0, "the queued job spawned a worker")
    assert.equal(readJob(home, later)?.state, "queued", "the cap of one worker keeps the second job waiting")
    assert.equal(readJobMeta(home, later)?.queuedAt, START + 2_000, "the waiting job keeps its place in line")

    t.mock.timers.tick(POLL_MS * 4)
    assert.equal(pump.calls, 1, "a settled job never pumps the queue twice")
    assert.deepEqual(handle.jobs(), [], "the settled job leaves the attach list")
  } finally {
    handle.stop()
    await drain(runner, home)
  }
})

test("a settle with two free slots starts the queue in queuedAt order", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const home = await makeScratch("queue-restart-wide")
  const work = await makeScratch("queue-restart-wide-work")
  const clock = fakeClock()
  const running = await seedJob(home, "20261124T121000Z-runn02", { pid: RUNNING_PID, cwd: work })

  const runner = makeRunner(home, 2)
  await new Promise((resolve) => setImmediate(resolve))
  const pump = spyPump(runner)

  const first = await seedJob(home, "20261124T121001Z-queu03", { pid: 0, cwd: work, queuedAt: START + 3_000 })
  const second = await seedJob(home, "20261124T121002Z-queu04", { pid: 0, cwd: work, queuedAt: START + 1_000 })
  const third = await seedJob(home, "20261124T121003Z-queu05", { pid: 0, cwd: work, queuedAt: START + 2_000 })

  let alive = true
  const handle = attachLiveJobs({
    agentHome: home,
    onExit: () => {},
    onSettled: () => {
      runner.pumpQueue()
    },
    isAlive: (pid) => pid === RUNNING_PID && alive,
    now: clock.now,
    pollMs: POLL_MS,
    warn: () => {},
  })

  try {
    assert.deepEqual(handle.jobs(), [running])
    assert.equal(pump.calls, 0)

    alive = false
    t.mock.timers.tick(POLL_MS)

    assert.equal(pump.calls, 1, "one settle, one pump")
    assert.deepEqual(pump.starts, [[second, third]], "the queue starts by queuedAt, not by the order on disk")
    assert.equal(readJob(home, second)?.state, "running")
    assert.equal(readJob(home, third)?.state, "running")
    assert.equal(readJob(home, first)?.state, "queued", "the newest job is still waiting")
    assert.equal(countQueuedJobs(home), 1)
  } finally {
    handle.stop()
    await drain(runner, home)
  }
})

test("the pump starts a real waiting job and leaves a started job with no pid alone", async () => {
  const home = await makeScratch("queue-restart-spawned")
  const work = await makeScratch("queue-restart-spawned-work")
  const runner = makeRunner(home, 2)
  await new Promise((resolve) => setImmediate(resolve))

  const waiting = await seedJob(home, "20261124T122001Z-queu06", { pid: 0, cwd: work, queuedAt: START + 1_000 })
  const spawned = await seedJob(home, "20261124T122002Z-spaw01", {
    pid: 0,
    cwd: work,
    queuedAt: START + 2_000,
    startedAt: new Date(START + 3_000).toISOString(),
  })

  try {
    assert.equal(readJob(home, waiting)?.state, "queued", "a job with only a queue stamp is still waiting")
    assert.equal(readJob(home, spawned)?.state, "lost", "a job that already started never reads as queued")
    assert.equal(countQueuedJobs(home), 1, "only the job that never started is in the queue")

    assert.deepEqual(runner.pumpQueue(), [waiting], "the pump still starts the real waiting job")
    assert.equal(readJob(home, waiting)?.state, "running")
    assert.equal(readJob(home, spawned)?.state, "lost", "the started job is not spawned a second time")
    assert.equal(readJobMeta(home, spawned)?.pid, 0, "the lost job keeps its empty pid")
    assert.equal(readJobMeta(home, spawned)?.startedAt, new Date(START + 3_000).toISOString())
    assert.deepEqual(runner.pumpQueue(), [], "the queue is empty once the waiting job started")
  } finally {
    await drain(runner, home)
  }
})
