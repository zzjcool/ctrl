import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession, readRecords } from "../../src/engine/durable.ts"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { isSessionEvent } from "../../src/engine/log.ts"
import { newJobId, readJob, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { LOG_ID, logPath } from "../../src/server/agents.ts"
import type { AppContext } from "../../src/server/routes.ts"
import {
  PENDING_WAKE_LIMIT,
  PENDING_WAKE_WINDOW_MS,
  WAKE_PREFIX,
  createWaker,
  pendingWakeJobs,
  wakesMissingFromLog,
} from "../../src/server/wake.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-wake-audit-"))
  scratch.push(dir)
  return dir
}

after(async () => {
  for (const dir of scratch) await rmTree(dir)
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

function wakeLine(id: string): string {
  return `${WAKE_PREFIX} ${id} finished (exited, 1.5s) — report the result to the user.`
}

function appendLegacyWake(agentHome: string, text: string): void {
  const log = createSession({ sessionId: LOG_ID, home: agentHome, cwd: "/tmp", model: "fake-model" })
  log.appendUserMessage(text)
}

function appendNotice(agentHome: string, jobId: string): void {
  const log = createSession({ sessionId: LOG_ID, home: agentHome, cwd: "/tmp", model: "fake-model" })
  log.appendFocusNotice({
    focusId: jobId,
    kind: "done",
    title: "count the files",
    summary: "the worker exited 0",
    jobId,
  })
}

function noticeRows(agentHome: string): SessionEvent[] {
  const rows: SessionEvent[] = []
  for (const record of readRecords<unknown>(logPath(agentHome))) {
    if (!isSessionEvent(record)) continue
    if (record.type !== "focus_notice") continue
    rows.push(record)
  }
  return rows
}

function minutesAgo(now: number, minutes: number): Date {
  return new Date(now - minutes * 60_000)
}

test("a job marked notified without a notice in the log is reported", async () => {
  const agentHome = await home()
  const now = Date.now()
  const delivered = newJobId(minutesAgo(now, 40), "aaaaaa")
  const lost = newJobId(minutesAgo(now, 80), "bbbbbb")
  const never = newJobId(minutesAgo(now, 120), "cccccc")
  const warnedAt = new Date(now - 39 * 60_000).toISOString()

  finishedJob(agentHome, delivered, { finishedAt: minutesAgo(now, 40), notifiedAt: warnedAt })
  finishedJob(agentHome, lost, { finishedAt: minutesAgo(now, 80), notifiedAt: warnedAt })
  finishedJob(agentHome, never, { finishedAt: minutesAgo(now, 120) })

  appendLegacyWake(agentHome, wakeLine(delivered))
  appendLegacyWake(agentHome, `为什么 ${lost} 没有动静？`)

  assert.deepEqual(
    wakesMissingFromLog(agentHome).map((job) => job.id),
    [lost],
    "a notice recorded in meta but absent from the log must be reported",
  )
  assert.deepEqual(
    pendingWakeJobs(agentHome).map((job) => job.id),
    [never],
    "a finished job without notifiedAt must come back from pendingWakeJobs",
  )

  appendLegacyWake(agentHome, wakeLine(lost))

  assert.deepEqual(
    wakesMissingFromLog(agentHome).map((job) => job.id),
    [],
    "the detector reads the log instead of just listing the notified jobs",
  )
  assert.deepEqual(
    pendingWakeJobs(agentHome).map((job) => job.id),
    [never],
    "notices already in the log stay out of the sweep",
  )
  assert.equal(readJobMeta(agentHome, never)?.notifiedAt, undefined)
})

test("a focus_notice row carrying the job id counts as the notice", async () => {
  const agentHome = await home()
  const now = Date.now()
  const announced = newJobId(minutesAgo(now, 20), "nn0001")
  const silent = newJobId(minutesAgo(now, 25), "nn0002")
  const warnedAt = new Date(now - 19 * 60_000).toISOString()

  finishedJob(agentHome, announced, { finishedAt: minutesAgo(now, 20), notifiedAt: warnedAt })
  finishedJob(agentHome, silent, { finishedAt: minutesAgo(now, 25), notifiedAt: warnedAt })

  appendNotice(agentHome, announced)
  assert.equal(noticeRows(agentHome).length, 1)

  assert.deepEqual(
    wakesMissingFromLog(agentHome).map((job) => job.id),
    [silent],
    "a structured notice is the modern evidence that the job was announced",
  )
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
    pid: 0,
    queuedAt: minutesAgo(now, 5).getTime(),
  })
  assert.equal(readJob(agentHome, queued)?.state, "queued")
  assert.deepEqual(pendingWakeJobs(agentHome), [], "a job that never ran must not be announced")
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

interface WakerBench {
  home: string
  ctx: AppContext
  started: number
  rows: () => string[]
}

function bench(agentHome: string): WakerBench {
  const db = openMemoryDb(":memory:")
  const published: Array<{ topic: string; data: unknown }> = []
  const stub: WakerBench = { home: agentHome, ctx: {} as AppContext, started: 0, rows: () => [] }
  stub.ctx = {
    agentHome,
    memory: { handle: () => db },
    eventBus: {
      publish: (topic: string, data: unknown) => {
        published.push({ topic, data })
      },
    },
    turns: {
      start: () => {
        stub.started += 1
        throw new Error("a notice must never start a main-conversation turn")
      },
      isRunning: () => false,
    },
  } as unknown as AppContext
  stub.rows = () => noticeRows(agentHome).map((row) => String((row.data as { jobId?: unknown }).jobId))
  return stub
}

test("a notify writes the notice at once, without a turn, and a repeat notify is swallowed", async () => {
  const agentHome = await home()
  createSession({ sessionId: LOG_ID, home: agentHome, cwd: "/tmp", model: "fake-model" })
  const now = Date.now()
  const id = newJobId(minutesAgo(now, 5), "dddddd")
  const job = finishedJob(agentHome, id, { finishedAt: minutesAgo(now, 5) })
  const stub = bench(agentHome)
  const waker = createWaker(stub.ctx)

  waker.notify(job)
  assert.equal(stub.started, 0, "the notice needs no main-conversation turn")
  assert.deepEqual(stub.rows(), [id], "one structured notice reaches the log at once")
  assert.equal(typeof readJobMeta(agentHome, id)?.notifiedAt, "string", "the job is marked as announced")

  waker.notify(job)
  assert.deepEqual(stub.rows(), [id], "a job that is already marked is never announced twice")

  waker.stop()
})

test("a notice that cannot be written leaves the job pending for the next boot", async () => {
  const agentHome = await home()
  const now = Date.now()
  const id = newJobId(minutesAgo(now, 6), "eeeeee")
  const job = finishedJob(agentHome, id, { finishedAt: minutesAgo(now, 6) })
  const stub = bench(agentHome)
  const waker = createWaker(stub.ctx)

  waker.notify(job)
  assert.equal(stub.started, 0)
  assert.equal(readJobMeta(agentHome, id)?.notifiedAt, undefined, "an unwritten notice must not be marked")
  assert.deepEqual(
    pendingWakeJobs(agentHome).map((candidate) => candidate.id),
    [id],
    "the next boot has to find the job again",
  )

  createSession({ sessionId: LOG_ID, home: agentHome, cwd: "/tmp", model: "fake-model" })
  waker.notify(job)
  assert.deepEqual(stub.rows(), [id], "the waker survives a session that could not be opened at first")
  assert.equal(typeof readJobMeta(agentHome, id)?.notifiedAt, "string")
  assert.deepEqual(pendingWakeJobs(agentHome), [], "the retried notice takes the job out of the sweep")

  waker.stop()
})
