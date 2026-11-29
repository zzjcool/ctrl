import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { createSession, openSession } from "../../src/engine/durable.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { newJobId, readJob, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { META_PENDING_WAKE, openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import type { UsageKind } from "../../src/memory/usage.ts"
import { USER_STOP_QUIET_MS, noteUserStop, runTurn, stopQuietActive } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { handleJobsRoute } from "../../src/server/job-routes.ts"
import { flushPendingWake } from "../../src/server/pending-wake.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { __resetTaskRegistryForTests } from "../../src/server/task-registry.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { WAKE_PREFIX, createWaker, deliverWake } from "../../src/server/wake.ts"
import type { Waker } from "../../src/server/wake.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const dirs: string[] = []

beforeEach(() => {
  __resetTaskRegistryForTests()
})

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function answer(text: string): LlmResponse {
  return {
    text,
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: "stop",
  }
}

function deferred(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

interface Harness {
  home: string
  db: ReturnType<typeof openMemoryDb>
  ctx: AppContext
  turns: TurnRegistry
  waker: Waker
  stopCalls: string[]
  entered: Promise<void>
  holdTurn: () => boolean
  releaseTurn: () => void
  settleAll: () => Promise<void>
  finishJob: (suffix: string) => JobView
  wakeCalls: () => number
  wakeTexts: () => string[]
}

async function harness(): Promise<Harness> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-wake-quiet-"))
  dirs.push(home)
  createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "fake-model" })
  const db = openMemoryDb(":memory:")
  const turns = new TurnRegistry()
  const enteredGate = deferred()
  const releaseGate = deferred()
  const calls = { wake: 0, user: 0 }
  const stopCalls: string[] = []
  let jobIndex = 0

  const wakeClient: LlmClient = {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      calls.wake += 1
      return answer("wake handled")
    },
  }
  const userClient: LlmClient = {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      calls.user += 1
      enteredGate.open()
      await releaseGate.promise
      return answer("answered")
    },
  }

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
    maxSteps: 4,
    defaultModel: "fake-model",
    tools: [],
    turns,
    attachments: new ImageAttachments(),
    memory: {
      handle: () => db,
      importEvents: () => undefined,
    },
    agentMemory: {
      remember: (input: { kind: string; text: string }) => ({ id: "m1", seq: 0, ts: "", ...input, tags: [], salience: 1 }),
      recall: () => [],
    },
    jobs: {
      maxWorkers: 3,
      liveJobIds: () => new Set<string>(),
      stop: async (id: string) => {
        stopCalls.push(id)
        return { ok: true, output: `stopped ${id}` }
      },
    },
    createLlm: (_model: string, origin: UsageKind) => (origin === "wake" ? wakeClient : userClient),
  } as unknown as AppContext

  const waker = createWaker(ctx)
  ctx.wake = waker

  const holdTurn = (): boolean => {
    const log = openSession(LOG_ID, { home })
    return turns.start(LOG_ID, (signal) => runTurn(ctx, log, "count the files", signal, "turn"))
  }

  const settleAll = async (): Promise<void> => {
    for (;;) {
      if (!turns.isRunning(LOG_ID)) return
      await turns.settled(LOG_ID)
    }
  }

  return {
    home,
    db,
    ctx,
    turns,
    waker,
    stopCalls,
    entered: enteredGate.promise,
    holdTurn,
    releaseTurn: () => releaseGate.open(),
    settleAll,
    finishJob,
    wakeCalls: () => calls.wake,
    wakeTexts: () =>
      openSession(LOG_ID, { home })
        .events()
        .flatMap((event) => (event.type === "user_message" ? [event.data.text] : []))
        .filter((text) => text.startsWith(WAKE_PREFIX)),
  }
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, label: string, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(read())})`)
    await new Promise((resolve) => setTimeout(resolve, 10))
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

test("a wake that lands in the quiet window stays queued, unmarked, and is delivered when the window closes", async () => {
  const h = await harness()
  const job = h.finishJob("qw0001")
  noteUserStop(h.ctx, Date.now() - USER_STOP_QUIET_MS + 120)

  h.waker.notify(job)

  assert.equal(stopQuietActive(h.ctx), true, "the quiet window is open")
  assert.equal(h.turns.isRunning(LOG_ID), false, "no wake turn is started while the window is open")
  assert.equal(h.wakeCalls(), 0, "the wake model is never asked to speak")
  assert.equal(h.waker.queued(), 1, "the wake waits in the queue instead of being thrown away")
  assert.equal(readJobMeta(h.home, job.id)?.notifiedAt, undefined, "a wake that never ran is never marked notified")
  assert.deepEqual(h.wakeTexts(), [], "nothing reached the log yet")

  const notified = await waitFor(
    () => readJobMeta(h.home, job.id)?.notifiedAt,
    (value) => typeof value === "string" && value !== "",
    "the queued wake never auto-delivered when the quiet window closed",
  )
  assert.equal(typeof notified, "string")
  assert.equal(h.waker.queued(), 0, "the delayed wake left the queue once it was delivered")
  const texts = h.wakeTexts()
  assert.equal(texts.length, 1, "exactly one wake turn carried the job into the log")
  assert.ok(texts[0]?.includes(job.id), `the wake names the job, got: ${texts[0] ?? "(none)"}`)

  await h.settleAll()
  h.waker.stop()
})

test("stopping one worker does not open the global quiet window the other workers wait on", async () => {
  const h = await harness()
  const stopped = h.finishJob("sw0001")
  const other = h.finishJob("sw0002")
  const { response, status } = fakeResponse()

  await handleJobsRoute(response, h.ctx, "POST", stopped.id, undefined, "stop")

  assert.equal(status(), 200)
  assert.deepEqual(h.stopCalls, [stopped.id], "the runner got the stop for that one job")
  assert.equal(stopQuietActive(h.ctx), false, "stopping one worker never mutes every other worker's finish wake")
  assert.equal(h.turns.isRunning(LOG_ID), false)

  h.waker.notify(other)

  assert.equal(h.waker.queued(), 0, "the other worker's wake is delivered at once, not parked behind a global mute")
  assert.equal(typeof readJobMeta(h.home, other.id)?.notifiedAt, "string", "the delivered wake is recorded")
  await h.settleAll()
  assert.ok(
    h.wakeTexts().some((text) => text.includes(other.id)),
    "the other worker's wake really reached the log",
  )
  assert.equal(readJobMeta(h.home, stopped.id)?.notifiedAt, undefined, "the stopped job is not announced as a delivered wake")

  h.waker.notify(stopped)
  assert.equal(h.waker.queued(), 0, "a stopped job is suppressed instead of waking the agent about a kill it ordered")
  h.waker.stop()
})

test("a pending wake takes the turn slot before the wake queue and is only cleared once it landed", async () => {
  const h = await harness()
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  const hookAt = source.indexOf("ctx.turns.onSettled(() => {")
  assert.ok(hookAt > 0, "server.ts wires the settled hook")
  const hook = source.slice(hookAt, source.indexOf("\n  })\n", hookAt))
  const flushAt = hook.indexOf("flushPendingWake(")
  const drainAt = hook.indexOf("ctx.wake?.drain()")
  assert.ok(flushAt >= 0 && drainAt >= 0, "the settled hook handles both the pending wake and the wake queue")
  assert.ok(
    flushAt < drainAt,
    "the post-boot pending wake must take the slot before the wake queue can starve it",
  )

  const text = "[ctrl] you applied 20261121-155859. Run the experience script and a live smoke, then report."
  writeMeta(h.db, META_PENDING_WAKE, text)
  const warnings: string[] = []
  const warn = (message: string) => {
    warnings.push(message)
  }

  assert.equal(
    flushPendingWake({ db: () => h.db, inject: () => false, warn }),
    false,
    "a wake handed to a turn that never took it is not a delivery",
  )
  assert.equal(readMeta(h.db, META_PENDING_WAKE), text, "the pending wake survives a refused injection")
  assert.match(warnings.join("\n"), /pending wake/i, "the refusal is reported instead of silently dropping it")

  assert.equal(flushPendingWake({ db: () => h.db, inject: () => true, warn }), true)
  assert.equal(readMeta(h.db, META_PENDING_WAKE), undefined, "a consumed pending wake is cleared")
  assert.equal(stopQuietActive(h.ctx), false)
  h.waker.stop()
})

test("a pending wake refused by the quiet window stays persisted for the next attempt", async () => {
  const h = await harness()
  const job = h.finishJob("pw0001")
  const text = `[ctrl] worker ${job.id} finished — report it.`
  writeMeta(h.db, META_PENDING_WAKE, text)
  noteUserStop(h.ctx, Date.now() - USER_STOP_QUIET_MS + 5_000)
  const log = openSession(LOG_ID, { home: h.home })
  const inject = (body: string): boolean => deliverWake(h.ctx, log, body)

  assert.equal(flushPendingWake({ db: () => h.db, inject }), false)
  assert.equal(readMeta(h.db, META_PENDING_WAKE), text, "a wake swallowed by the quiet window is not deleted")
  assert.equal(h.wakeCalls(), 0, "the muted wake never reached the model")
  await h.settleAll()
  h.waker.stop()
})

test("two notifies for the same job keep one queue entry and deliver one wake", async () => {
  const h = await harness()
  const job = h.finishJob("dd0001")

  assert.equal(h.holdTurn(), true, "a user turn owns the slot")
  await h.entered

  h.waker.notify(job)
  h.waker.notify(job)

  assert.equal(h.waker.queued(), 1, "the same job id never queues twice")
  assert.equal(readJobMeta(h.home, job.id)?.notifiedAt, undefined)

  h.releaseTurn()
  await h.settleAll()
  h.waker.drain()
  await h.settleAll()

  assert.equal(h.waker.queued(), 0)
  assert.equal(h.wakeCalls(), 1, "the duplicate never became a second wake turn")
  const texts = h.wakeTexts()
  assert.equal(texts.length, 1, `one wake reached the log, got: ${JSON.stringify(texts)}`)
  assert.equal(typeof readJobMeta(h.home, job.id)?.notifiedAt, "string")
  h.waker.stop()
})
