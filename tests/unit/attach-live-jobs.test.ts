import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { TestContext } from "node:test"
import { attachLiveJobs } from "../../src/jobs/attach.ts"
import { jobPaths, readJobMeta, updateJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta, JobView } from "../../src/jobs/store.ts"
import { rmTree, rmTreeSync } from "../support/scratch.ts"

const START = Date.parse("2026-11-24T00:00:00.000Z")

const POLL_MS = 2_000

const scratch: string[] = []

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function makeAgentHome(prefix: string): Promise<string> {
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
    startedAt: "2026-11-24T00:00:00.000Z",
    pid: 9_001,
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

function fakeTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setInterval"] })
}

function collect(_ids: string[]): { seen: string[]; onExit: (job: JobView) => void } {
  const seen: string[] = []
  return {
    seen,
    onExit: (job) => {
      seen.push(job.id)
    },
  }
}

test("only live, unfinished, non-orphaned jobs are attached", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-pick")
  const live = await seedJob(home, "20261124T000001Z-live01", { pid: 4_101 })
  const dead = await seedJob(home, "20261124T000002Z-dead01", { pid: 4_102 })
  const finished = await seedJob(home, "20261124T000003Z-done01", {
    pid: 4_103,
    exitedAt: "2026-11-24T00:30:00.000Z",
    code: 0,
    signal: null,
  })
  const orphaned = await seedJob(home, "20261124T000004Z-orph01", { pid: 4_104, orphaned: true })
  const handler = collect([live])

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: handler.onExit,
    isAlive: (pid) => pid === 4_101,
    now: () => START,
    pollMs: POLL_MS,
    warn: () => {},
  })

  assert.deepEqual(handle.jobs(), [live], "only the live pid is taken over")
  t.mock.timers.tick(POLL_MS * 3)
  assert.deepEqual(handler.seen, [], "a worker that keeps running is never settled")

  assert.equal(readJobMeta(home, dead)?.exitedAt, undefined, "reconcile keeps owning the dead pid")
  assert.equal(readJobMeta(home, dead)?.recovered, undefined)
  assert.equal(readJobMeta(home, finished)?.recovered, undefined)
  assert.equal(readJobMeta(home, orphaned)?.orphanReason, undefined)
  handle.stop()
})

test("a settled job leaves the attach list even when its pid stays alive", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-shared-pid")
  const finished = await seedJob(home, "20261124T000021Z-shrd01", { pid: 9_001 })
  const running = await seedJob(home, "20261124T000022Z-shrd02", { pid: 9_001 })
  const exits: string[] = []
  const settled: string[] = []

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: (job) => {
      exits.push(job.id)
    },
    onSettled: (id) => {
      settled.push(id)
    },
    isAlive: () => true,
    now: () => START,
    pollMs: POLL_MS,
    warn: () => {},
  })

  assert.deepEqual([...handle.jobs()].sort(), [finished, running].sort(), "both jobs share the long-lived daemon pid")
  t.mock.timers.tick(POLL_MS)
  assert.deepEqual(settled, [], "a live job never settles while its meta still runs")

  updateJobMeta(home, finished, {
    exitedAt: "2026-11-24T00:01:00.000Z",
    code: 0,
    signal: null,
  })
  assert.deepEqual(handle.jobs(), [running], "an exited job drops out without waiting for the shared pid to die")
  t.mock.timers.tick(POLL_MS)
  assert.deepEqual(settled, [finished], "the exited job is released exactly once")
  assert.deepEqual(exits, [], "the runner already handled its exit")
  const meta = readJobMeta(home, finished)
  assert.equal(meta?.recovered, undefined, "attach does not overwrite a runner-recorded exit")
  assert.equal(meta?.code, 0)

  updateJobMeta(home, running, {
    exitedAt: "2026-11-24T00:02:00.000Z",
    code: 0,
    signal: null,
  })
  t.mock.timers.tick(POLL_MS * 3)
  assert.deepEqual(settled, [finished, running], "the last exit also releases the poller once")
  assert.deepEqual(handle.jobs(), [], "no ghost job remains in the worker count")
  handle.stop()
})

test("a worker that dies after the restart is settled exactly once", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-settle")
  const id = await seedJob(home, "20261124T000005Z-live02", { pid: 4_201, task: "keep me" })
  const clock = fakeClock()
  const handler = collect([id])
  let alive = true

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: handler.onExit,
    isAlive: () => alive,
    now: clock.now,
    pollMs: POLL_MS,
    warn: () => {},
  })

  t.mock.timers.tick(POLL_MS)
  assert.deepEqual(handler.seen, [], "still running")
  assert.deepEqual(handle.jobs(), [id])

  alive = false
  clock.advance(5_000)
  t.mock.timers.tick(POLL_MS)
  t.mock.timers.tick(POLL_MS)
  t.mock.timers.tick(POLL_MS)

  assert.equal(handler.seen.length, 1, "three dead ticks still settle once")
  const meta = readJobMeta(home, id)
  assert.equal(meta?.recovered, true)
  assert.equal(meta?.code, null)
  assert.equal(meta?.signal, null)
  assert.equal(meta?.orphaned, undefined, "attach never marks a job orphaned")
  assert.equal(meta?.exitedAt, new Date(START + 5_000).toISOString())
  assert.equal(meta?.task, "keep me", "the rest of meta.json survives the patch")
  assert.equal(meta?.pid, 4_201)
  assert.deepEqual(handle.jobs(), [], "the job leaves the attach list once settled")
  handle.stop()
})

test("a settled worker wakes the queue exactly once", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-pump")
  const id = await seedJob(home, "20261124T000013Z-pump01", { pid: 4_701, task: "pump me" })
  const clock = fakeClock()
  const seen: string[] = []
  let alive = true

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: () => {},
    onSettled: (jobId) => {
      seen.push(jobId)
    },
    isAlive: () => alive,
    now: clock.now,
    pollMs: POLL_MS,
    warn: () => {},
  })

  t.mock.timers.tick(POLL_MS)
  assert.deepEqual(seen, [], "a worker that keeps running never wakes the queue")

  alive = false
  clock.advance(1_000)
  for (let cycle = 0; cycle < 5; cycle += 1) t.mock.timers.tick(POLL_MS)

  assert.deepEqual(seen, [id], "five dead polls still wake the queue exactly once")
  assert.equal(readJobMeta(home, id)?.exitedAt, new Date(START + 1_000).toISOString())
  assert.deepEqual(handle.jobs(), [], "the job leaves the attach list once settled")
  handle.stop()
})

test("a job that disappears during the settle write still wakes the queue", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-gone-write")
  const id = await seedJob(home, "20261124T000017Z-lost01", { pid: 4_705 })
  const seen: string[] = []
  const warnings: string[] = []
  let probes = 0

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: () => {},
    onSettled: (jobId) => {
      seen.push(jobId)
    },
    isAlive: () => {
      probes += 1
      if (probes === 1) return true
      if (probes >= 3) rmSync(jobPaths(home, id).metaPath, { force: true })
      return false
    },
    now: () => START,
    pollMs: POLL_MS,
    warn: (message) => {
      warnings.push(message)
    },
  })

  t.mock.timers.tick(POLL_MS)

  assert.equal(
    warnings.filter((line) => line.includes(`could not read job ${id} back after recovering it`)).length,
    1,
    "the settle really ran through the branch where updateJobMeta answers undefined",
  )
  assert.deepEqual(seen, [id], "a job that vanished mid-settle still wakes the queue")
  assert.deepEqual(handle.jobs(), [], "the vanished job leaves the attach list")
  handle.stop()
})

test("a job deleted while it is being watched still wakes the queue", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-gone-job")
  const id = await seedJob(home, "20261124T000018Z-lost02", { pid: 4_706 })
  const seen: string[] = []
  let alive = true

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: () => {},
    onSettled: (jobId) => {
      seen.push(jobId)
    },
    isAlive: () => alive,
    now: () => START,
    pollMs: POLL_MS,
    warn: () => {},
  })

  assert.deepEqual(handle.jobs(), [id])
  rmTreeSync(jobPaths(home, id).dir)
  alive = false
  t.mock.timers.tick(POLL_MS)

  assert.deepEqual(seen, [id], "a job that vanished off disk never stalls the queue")
  assert.deepEqual(handle.jobs(), [])
  handle.stop()
})

test("a throwing onSettled never blocks the exit handler", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-pump-boom")
  const broken = await seedJob(home, "20261124T000014Z-pump02", { pid: 4_702 })
  const plain = await seedJob(home, "20261124T000015Z-pump03", { pid: 4_703 })
  const exits: string[] = []
  const warnings: string[] = []
  let alive = true

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: (job) => {
      exits.push(job.id)
    },
    onSettled: (jobId) => {
      if (jobId === broken) throw new Error("pump boom")
    },
    isAlive: () => alive,
    now: () => START,
    pollMs: POLL_MS,
    warn: (message) => {
      warnings.push(message)
    },
  })

  alive = false
  t.mock.timers.tick(POLL_MS)

  assert.deepEqual([...exits].sort(), [broken, plain].sort(), "both jobs still settle")
  assert.equal(warnings.filter((line) => line.includes("settled handler failed")).length, 1)
  handle.stop()
})

test("without onSettled the settle path stays exactly as it was", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-no-pump")
  const id = await seedJob(home, "20261124T000016Z-pump04", { pid: 4_704 })
  const clock = fakeClock()
  const handler = collect([id])
  const warnings: string[] = []
  let alive = true

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: handler.onExit,
    isAlive: () => alive,
    now: clock.now,
    pollMs: POLL_MS,
    warn: (message) => {
      warnings.push(message)
    },
  })

  t.mock.timers.tick(POLL_MS)
  assert.deepEqual(handler.seen, [], "still running")

  alive = false
  t.mock.timers.tick(POLL_MS * 3)
  clock.advance(3_000)
  t.mock.timers.tick(POLL_MS * 3)

  assert.deepEqual(handler.seen, [id], "one exit callback, exactly as before")
  assert.deepEqual(warnings, [], "no onSettled means no new warnings")
  const meta = readJobMeta(home, id)
  assert.equal(meta?.recovered, true)
  assert.equal(meta?.exitedAt, new Date(START).toISOString(), "the first settle wins")
  assert.deepEqual(handle.jobs(), [])
  handle.stop()
})

test("a worker that dies after stop() is never settled", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-stopped")
  const id = await seedJob(home, "20261124T000006Z-live03", { pid: 4_301 })
  const clock = fakeClock()
  const handler = collect([id])
  let alive = true

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: handler.onExit,
    isAlive: () => alive,
    now: clock.now,
    pollMs: POLL_MS,
    warn: () => {},
  })

  handle.stop()
  alive = false
  t.mock.timers.tick(POLL_MS * 3)

  assert.deepEqual(handler.seen, [], "a stopped handle writes nothing")
  assert.equal(readJobMeta(home, id)?.exitedAt, undefined)
  assert.equal(readJobMeta(home, id)?.recovered, undefined)
})

test("jobs() is empty after stop()", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-list")
  const id = await seedJob(home, "20261124T000007Z-live04", { pid: 4_401 })
  const handle = attachLiveJobs({
    agentHome: home,
    onExit: () => {},
    isAlive: () => true,
    now: () => START,
    pollMs: POLL_MS,
    warn: () => {},
  })

  assert.deepEqual(handle.jobs(), [id])
  handle.stop()
  assert.deepEqual(handle.jobs(), [])
  handle.stop()
})

test("a failing exit handler does not stop the other jobs from settling", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-fail")
  const boomSync = await seedJob(home, "20261124T000008Z-fail01", { pid: 4_501 })
  const boomAsync = await seedJob(home, "20261124T000009Z-fail02", { pid: 4_502 })
  const fine = await seedJob(home, "20261124T000010Z-fail03", { pid: 4_503 })
  const settled: string[] = []
  const warnings: string[] = []

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: (job) => {
      settled.push(job.id)
      if (job.id === boomSync) throw new Error("sync boom")
      if (job.id === boomAsync) return Promise.reject(new Error("async boom"))
    },
    isAlive: () => false,
    now: () => START,
    pollMs: POLL_MS,
    hasPendingEdit: () => true,
    warn: (message) => {
      warnings.push(message)
    },
  })

  t.mock.timers.tick(POLL_MS)
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.deepEqual([...settled].sort(), [boomSync, boomAsync, fine].sort())
  for (const id of [boomSync, boomAsync, fine]) {
    assert.equal(readJobMeta(home, id)?.recovered, true, `${id} is settled on disk`)
  }
  assert.equal(warnings.filter((line) => line.includes("exit handler failed")).length, 2)
  handle.stop()
})

test("a dead worker that still owns a pending self-edit is settled at boot", async (t) => {
  fakeTimers(t)
  const home = await makeAgentHome("attach-pending")
  const pending = await seedJob(home, "20261124T000011Z-pend01", { pid: 4_601 })
  const plain = await seedJob(home, "20261124T000012Z-plain1", { pid: 4_602 })
  const handler = collect([pending])

  const handle = attachLiveJobs({
    agentHome: home,
    onExit: handler.onExit,
    isAlive: () => false,
    now: () => START,
    pollMs: POLL_MS,
    hasPendingEdit: (id) => id === pending,
    warn: () => {},
  })

  assert.deepEqual(handle.jobs(), [], "a dead pid is never in the attach list")
  t.mock.timers.tick(POLL_MS)

  assert.deepEqual(handler.seen, [pending], "the pending proposal is replayed through onExit")
  assert.equal(readJobMeta(home, pending)?.recovered, true)
  assert.equal(readJobMeta(home, plain)?.exitedAt, undefined, "reconcile still owns plain dead jobs")
  handle.stop()
})
