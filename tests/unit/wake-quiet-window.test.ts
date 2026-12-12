import assert from "node:assert/strict"
import type { ServerResponse } from "node:http"
import { mkdtemp } from "node:fs/promises"
import type { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import { createSession, openSession } from "../../src/engine/durable.ts"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { newJobId, readJob, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { USER_STOP_QUIET_MS, noteUserStop, stopQuietActive } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { handleJobsRoute } from "../../src/server/job-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { __resetTaskRegistryForTests } from "../../src/server/task-registry.ts"
import { createWaker } from "../../src/server/wake.ts"
import type { Waker } from "../../src/server/wake.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

beforeEach(() => {
  __resetTaskRegistryForTests()
})

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) await rmTree(dir)
})

interface Harness {
  home: string
  ctx: AppContext
  waker: Waker
  stopCalls: string[]
  finishJob: (suffix: string) => JobView
  notices: () => Extract<SessionEvent, { type: "focus_notice" }>[]
}

async function harness(): Promise<Harness> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-wake-quiet-"))
  dirs.push(home)
  createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "fake-model" })
  const db = openMemoryDb(":memory:")
  dbs.push(db)
  const stopCalls: string[] = []
  let jobIndex = 0

  const finishJob = (suffix: string): JobView => {
    const finishedAt = new Date(Date.now() - 1_000 * (jobIndex + 1))
    jobIndex += 1
    const id = newJobId(finishedAt, suffix)
    writeJobMeta(home, {
      id,
      task: "count the files",
      cwd: "/w",
      model: "fake-model",
      thinking: "max",
      startedAt: new Date(finishedAt.getTime() - 1_500).toISOString(),
      pid: process.pid,
      exitedAt: finishedAt.toISOString(),
      code: 0,
    })
    const job = readJob(home, id)
    assert.ok(job, `job ${id} is on disk`)
    return job
  }

  const ctx = {
    root: home,
    agent: "scout",
    agentHome: home,
    workspace: "/w",
    defaultModel: "fake-model",
    tools: [],
    memory: { handle: () => db, importEvents: () => undefined },
    jobs: {
      maxWorkers: 3,
      liveJobIds: () => new Set<string>(),
      stop: async (id: string) => {
        stopCalls.push(id)
        return { ok: true, output: `stopped ${id}` }
      },
    },
    turns: {
      start: () => {
        throw new Error("a notice must never start a main-conversation turn")
      },
      isRunning: () => false,
    },
  } as unknown as AppContext

  const waker = createWaker(ctx)
  ctx.wake = waker

  return {
    home,
    ctx,
    waker,
    stopCalls,
    finishJob,
    notices: () =>
      openSession(LOG_ID, { home })
        .events()
        .filter((event): event is Extract<SessionEvent, { type: "focus_notice" }> => event.type === "focus_notice"),
  }
}

function fakeResponse(): { response: ServerResponse; status: () => number } {
  let status = 0
  const response = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return response
    },
    end() {
      response.writableEnded = true
      return response
    },
  }
  return { response: response as unknown as ServerResponse, status: () => status }
}

test("stopping one worker suppresses only its own notice and never opens a global mute", async () => {
  const h = await harness()
  const stopped = h.finishJob("sw0001")
  const other = h.finishJob("sw0002")
  const { response, status } = fakeResponse()

  await handleJobsRoute(response, h.ctx, "POST", stopped.id, undefined, "stop")

  assert.equal(status(), 200)
  assert.deepEqual(h.stopCalls, [stopped.id], "the runner got the stop for that one job")
  assert.equal(stopQuietActive(h.ctx), false, "stopping one worker never mutes every other worker's notice")

  h.waker.notify(other)
  assert.deepEqual(
    h.notices().map((event) => event.data.jobId),
    [other.id],
    "the other worker's notice is written at once, not parked behind a global mute",
  )
  assert.equal(typeof readJobMeta(h.home, other.id)?.notifiedAt, "string", "the written notice is recorded")

  h.waker.notify(stopped)
  assert.deepEqual(
    h.notices().map((event) => event.data.jobId),
    [other.id],
    "a stopped job is never announced as a kill the user ordered",
  )
  assert.equal(readJobMeta(h.home, stopped.id)?.notifiedAt, undefined, "the stopped job stays unmarked")
  h.waker.stop()
})

test("an open quiet window no longer holds a notice back, because a notice needs no turn", async () => {
  const h = await harness()
  const job = h.finishJob("qw0001")
  noteUserStop(h.ctx, Date.now() - USER_STOP_QUIET_MS + 20_000)
  assert.equal(stopQuietActive(h.ctx), true, "the quiet window an aborted turn opens is still open")

  h.waker.notify(job)

  assert.deepEqual(
    h.notices().map((event) => event.data.jobId),
    [job.id],
    "the notice is written straight away instead of waiting for the window to close",
  )
  assert.equal(
    typeof readJobMeta(h.home, job.id)?.notifiedAt,
    "string",
    "and the job is marked at once, so there is no retry to keep",
  )
  h.waker.stop()
})
