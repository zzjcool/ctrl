import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { newJobId, readJob, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import type { AppContext } from "../../src/server/routes.ts"
import {
  PENDING_WAKE_LIMIT,
  PENDING_WAKE_WINDOW_MS,
  WAKE_PREFIX,
  createWaker,
  pendingWakeJobs,
  wakesMissingFromLog,
} from "../../src/server/wake.ts"

const scratch: string[] = []

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-wake-audit-"))
  scratch.push(dir)
  return dir
}

after(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true })
})

function finishedJob(
  agentHome: string,
  id: string,
  opts: { finishedAt: Date; notifiedAt?: string },
): JobView {
  writeJobMeta(agentHome, {
    id,
    task: "count the files",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: new Date(opts.finishedAt.getTime() - 1_500).toISOString(),
    pid: process.pid,
    exitedAt: opts.finishedAt.toISOString(),
    code: 0,
    ...(opts.notifiedAt !== undefined ? { notifiedAt: opts.notifiedAt } : {}),
  })
  const job = readJob(agentHome, id)
  assert.ok(job, `job ${id} is on disk`)
  return job
}

function appendMessage(agentHome: string, text: string): void {
  const log = createSession({ sessionId: LOG_ID, home: agentHome, cwd: "/tmp", model: "fake-model" })
  log.appendUserMessage(text)
}

function wakeLine(id: string): string {
  return `${WAKE_PREFIX} ${id} finished (exited, 1.5s) — report the result to the user.`
}

function minutesAgo(now: number, minutes: number): Date {
  return new Date(now - minutes * 60_000)
}

test("a job marked notified without a wake in the log is reported", async () => {
  const agentHome = await home()
  const now = Date.now()
  const delivered = newJobId(minutesAgo(now, 40), "aaaaaa")
  const lost = newJobId(minutesAgo(now, 80), "bbbbbb")
  const never = newJobId(minutesAgo(now, 120), "cccccc")
  const warnedAt = new Date(now - 39 * 60_000).toISOString()

  finishedJob(agentHome, delivered, { finishedAt: minutesAgo(now, 40), notifiedAt: warnedAt })
  finishedJob(agentHome, lost, { finishedAt: minutesAgo(now, 80), notifiedAt: warnedAt })
  finishedJob(agentHome, never, { finishedAt: minutesAgo(now, 120) })

  appendMessage(agentHome, wakeLine(delivered))
  appendMessage(agentHome, `为什么 ${lost} 没有动静？`)

  assert.deepEqual(
    wakesMissingFromLog(agentHome).map((job) => job.id),
    [lost],
    "a wake recorded in meta but absent from the log must be reported",
  )
  assert.deepEqual(
    pendingWakeJobs(agentHome).map((job) => job.id),
    [never],
    "a finished job without notifiedAt must come back from pendingWakeJobs",
  )

  appendMessage(agentHome, wakeLine(lost))

  assert.deepEqual(
    wakesMissingFromLog(agentHome).map((job) => job.id),
    [],
    "the detector reads the log instead of just listing the notified jobs",
  )
  assert.deepEqual(
    pendingWakeJobs(agentHome).map((job) => job.id),
    [never],
    "wakes already in the log stay out of the sweep",
  )
  assert.equal(readJobMeta(agentHome, never)?.notifiedAt, undefined)
})

test("a queued job is not a finished job for the wake sweep", async () => {
  const agentHome = await home()
  const now = Date.now()
  const queued = newJobId(minutesAgo(now, 5), "queue1")
  writeJobMeta(agentHome, {
    id: queued,
    task: "still waiting for a slot",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: minutesAgo(now, 5).toISOString(),
    pid: 0,
    queuedAt: minutesAgo(now, 5).getTime(),
  })
  assert.equal(readJob(agentHome, queued)?.state, "queued")
  assert.deepEqual(pendingWakeJobs(agentHome), [], "a job that never ran must not wake the agent")
  assert.deepEqual(wakesMissingFromLog(agentHome), [])
})

test("the restart sweep covers the last day and stops at the cap", async () => {
  const agentHome = await home()
  const now = Date.now()
  const staleAt = minutesAgo(now, 30 * 60)
  const stale = newJobId(staleAt, "stale0")
  finishedJob(agentHome, stale, { finishedAt: staleAt })

  assert.deepEqual(
    pendingWakeJobs(agentHome).map((job) => job.id),
    [],
    "a job finished more than a day ago is out of the restart sweep",
  )
  assert.equal(PENDING_WAKE_WINDOW_MS, 24 * 60 * 60 * 1_000)

  const recent: string[] = []
  const total = 55
  for (let index = 0; index < total; index += 1) {
    const finishedAt = minutesAgo(now, total - index)
    const id = newJobId(finishedAt, `j${String(index).padStart(5, "0")}`)
    finishedJob(agentHome, id, { finishedAt })
    recent.push(id)
  }

  const swept = pendingWakeJobs(agentHome)
  assert.equal(swept.length, 50, "the sweep is capped at 50 so a restart does not replay everything")
  assert.equal(PENDING_WAKE_LIMIT, 50)
  assert.deepEqual(
    swept.map((job) => job.id),
    recent.slice(0, 50),
    "the cap keeps the oldest wakes in the window, so the newest are still swept by the next boot",
  )
  assert.deepEqual(
    pendingWakeJobs(agentHome, 3).map((job) => job.id),
    recent.slice(0, 3),
    "an explicit limit keeps the same oldest-first order",
  )
})

interface WakerStub {
  ctx: AppContext
  started: number
  running: boolean
}

function stubContext(agentHome: string): WakerStub {
  const stub: WakerStub = { ctx: {} as AppContext, started: 0, running: false }
  stub.ctx = {
    agentHome,
    memory: { handle: () => undefined },
    turns: {
      isRunning: () => stub.running,
      start: () => {
        stub.started += 1
        stub.running = true
        return true
      },
    },
  } as unknown as AppContext
  return stub
}

test("a wake parked during a turn is delivered by a drain, not by the next turn", async () => {
  const agentHome = await home()
  createSession({ sessionId: LOG_ID, home: agentHome, cwd: "/tmp", model: "fake-model" })
  const now = Date.now()
  const id = newJobId(minutesAgo(now, 5), "dddddd")
  const job = finishedJob(agentHome, id, { finishedAt: minutesAgo(now, 5) })
  const stub = stubContext(agentHome)
  const waker = createWaker(stub.ctx)

  stub.running = true
  waker.notify(job)
  assert.equal(waker.queued(), 1, "a wake during a turn waits in the queue")
  assert.equal(stub.started, 0)
  assert.equal(readJobMeta(agentHome, id)?.notifiedAt, undefined, "a queued wake is not marked delivered")

  stub.running = false
  waker.drain()
  assert.equal(stub.started, 1, "the idle drain starts the wake turn without waiting for another turn")
  assert.equal(waker.queued(), 0)
  assert.equal(typeof readJobMeta(agentHome, id)?.notifiedAt, "string")

  waker.drain()
  assert.equal(stub.started, 1, "an empty queue delivers nothing")

  stub.running = true
  waker.notify(job)
  assert.equal(waker.queued(), 0, "a job that is already marked delivered is never queued twice")

  waker.stop()
})

test("the wake drain timer is built even when the scheduler is switched off", () => {
  const source = readFileSync(new URL("../../src/server/server.ts", import.meta.url), "utf8")
  const branch = source.indexOf("if (schedulerConfig.enabled !== false) {")
  const timerAt = source.indexOf("retryTimer = setInterval")
  assert.ok(branch > 0 && timerAt > 0)
  const branchEnd = source.indexOf("\n  }\n", branch)
  assert.ok(timerAt > branchEnd, "the drain timer must not live inside the scheduler branch")
})
