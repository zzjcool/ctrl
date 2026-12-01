import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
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
import type { UsageKind } from "../../src/memory/usage.ts"
import { runTurn } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { __resetTaskRegistryForTests } from "../../src/server/task-registry.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { WAKE_PREFIX, createWaker } from "../../src/server/wake.ts"
import type { Waker } from "../../src/server/wake.ts"

const dirs: string[] = []

beforeEach(() => {
  __resetTaskRegistryForTests()
})

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

interface Sample {
  label: string
  running: boolean
  queued: number
}

interface Harness {
  home: string
  turns: TurnRegistry
  waker: Waker
  samples: Sample[]
  entered: Promise<void>

  release: () => void

  send: (text: string) => boolean

  settleAll: () => Promise<void>

  finishJob: (suffix: string) => JobView

  wakeCalls: () => number

  userTexts: () => string[]
}

interface HarnessOptions {
  drainOnSettle: boolean
  holdFirst?: boolean
  onUserCall?: (index: number, waker: Waker, finishJob: (suffix: string) => JobView) => void
}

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

async function harness(opts: HarnessOptions): Promise<Harness> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-wake-order-"))
  dirs.push(home)
  createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "fake-model" })

  const turns = new TurnRegistry()
  const enteredGate = deferred()
  const releaseGate = deferred()
  const calls = { user: 0, wake: 0 }
  const samples: Sample[] = []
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

  const userClient: LlmClient = {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      calls.user += 1
      const index = calls.user
      enteredGate.open()
      opts.onUserCall?.(index, waker, finishJob)
      if (opts.holdFirst === true && index === 1) await releaseGate.promise
      return answer(`answer ${index}`)
    },
  }

  const wakeClient: LlmClient = {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      calls.wake += 1
      return answer("wake handled")
    },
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
    agentMemory: {
      remember: (input: { kind: string; text: string }) => ({ id: "m1", seq: 0, ts: "", ...input, tags: [], salience: 1 }),
      recall: () => [],
    },
    attachments: new ImageAttachments(),
    memory: { handle: () => undefined, importEvents: () => undefined },
    createLlm: (_model: string, origin: UsageKind) => (origin === "wake" ? wakeClient : userClient),
  } as unknown as AppContext

  const waker = createWaker(ctx)
  ctx.wake = waker
  const sample = (label: string): void => {
    samples.push({ label, running: turns.isRunning(LOG_ID), queued: waker.queued() })
  }
  turns.onSettled(() => sample("before-drain"))
  if (opts.drainOnSettle) turns.onSettled(() => {
    waker.drain()
  })
  turns.onSettled(() => sample("after-drain"))

  const send = (text: string): boolean => {
    const log = openSession(LOG_ID, { home })
    return turns.start(LOG_ID, (signal) => runTurn(ctx, log, text, signal, "turn"))
  }

  const settleAll = async (): Promise<void> => {
    for (;;) {
      if (!turns.isRunning(LOG_ID)) return
      await turns.settled(LOG_ID)
    }
  }

  return {
    home,
    turns,
    waker,
    samples,
    entered: enteredGate.promise,
    release: () => releaseGate.open(),
    send,
    settleAll,
    finishJob,
    wakeCalls: () => calls.wake,
    userTexts: () =>
      openSession(LOG_ID, { home })
        .events()
        .flatMap((event) => (event.type === "user_message" ? [event.data.text] : [])),
  }
}

test("a job that finishes during a turn is delivered in the settled tick, once the slot is free", async () => {
  const h = await harness({ drainOnSettle: true, holdFirst: true })
  const job = h.finishJob("aa0001")

  assert.equal(h.send("count the files"), true, "the user turn starts")
  await h.entered

  h.waker.notify(job)
  assert.equal(h.waker.queued(), 1, "a job finishing mid-turn waits in the queue")
  assert.equal(h.turns.isRunning(LOG_ID), true, "the wake never interrupts the running turn")
  assert.equal(readJobMeta(h.home, job.id)?.notifiedAt, undefined, "a queued wake is not marked delivered")

  const userTurn = h.turns.settled(LOG_ID)
  h.release()
  await userTurn

  assert.deepEqual(
    h.samples.slice(0, 2),
    [
      { label: "before-drain", running: false, queued: 1 },
      { label: "after-drain", running: true, queued: 0 },
    ],
    "the settled hook sees a free slot, then hands it to the wake turn in the same tick",
  )

  await h.settleAll()
  assert.equal(h.turns.isRunning(LOG_ID), false)
  assert.equal(h.waker.queued(), 0, "nothing is left parked")
  assert.equal(h.wakeCalls(), 1, "exactly one wake turn ran")
  assert.equal(typeof readJobMeta(h.home, job.id)?.notifiedAt, "string", "the wake is recorded as delivered")
  assert.ok(
    h.userTexts().some((text) => text.startsWith(WAKE_PREFIX) && text.includes(job.id)),
    "the wake turn carried the job id into the log",
  )

  assert.equal(h.send("next question"), true, "a send right after quiescence is accepted, never 409")
  await h.settleAll()
  assert.equal(h.turns.isRunning(LOG_ID), false)
})

test("three wakes across three turns never leave an idle slot with a parked wake", async () => {
  const jobs: JobView[] = []
  const h = await harness({
    drainOnSettle: true,
    onUserCall: (index, waker, finishJob) => {
      if (index > 3) return
      const job = finishJob(["bb0001", "bb0002", "bb0003"][index - 1] as string)
      jobs.push(job)
      waker.notify(job)
      assert.equal(waker.queued(), 1, `job ${job.id} parks while the turn runs`)
    },
  })

  for (let cycle = 1; cycle <= 3; cycle += 1) {
    assert.equal(h.send(`question ${cycle}`), true)
    await h.settleAll()
    assert.equal(h.turns.isRunning(LOG_ID), false)
    assert.equal(
      h.waker.queued() > 0 && !h.turns.isRunning(LOG_ID),
      false,
      `cycle ${cycle}: an idle slot never keeps a parked wake (the quiesce() predicate holds)`,
    )
    assert.equal(h.waker.queued(), 0, `cycle ${cycle}: the wake was delivered`)
  }

  assert.equal(h.wakeCalls(), 3, "every finished job got its own wake turn")
  const texts = h.userTexts()
  for (const job of jobs) {
    assert.ok(
      texts.some((text) => text.startsWith(WAKE_PREFIX) && text.includes(job.id)),
      `the wake for ${job.id} reached the log`,
    )
  }
  assert.equal(h.send("after the last wake"), true, "a send after the last wake settles is accepted")
  await h.settleAll()
})

test("without the settled hook the wake is stranded on an idle slot (the hook is load-bearing)", async () => {
  let job: JobView | undefined
  const h = await harness({
    drainOnSettle: false,
    onUserCall: (index, waker, finishJob) => {
      if (index > 1) return
      job = finishJob("cc0001")
      waker.notify(job)
    },
  })

  assert.equal(h.send("count the files"), true)
  await h.settleAll()

  assert.equal(h.turns.isRunning(LOG_ID), false, "the turn ended")
  assert.equal(h.waker.queued(), 1, "runTurn's own finally drain ran while the slot was still taken")
  assert.equal(h.wakeCalls(), 0, "the wake turn never started")

  assert.equal(h.send("another question"), true)
  await h.settleAll()
  assert.equal(h.waker.queued(), 1, "the queue survives every later turn")
  assert.equal(h.wakeCalls(), 0)
  assert.ok(job !== undefined)
  assert.equal(readJobMeta(h.home, job.id)?.notifiedAt, undefined, "the stranded wake was never marked delivered")

  h.waker.stop()
})

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

function serverSource(): string {
  return readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
}

test("buildContext hands the settled slot to the pending wake before the wake queue", () => {
  const source = serverSource()
  const at = source.indexOf("ctx.turns.onSettled(() => {")
  assert.ok(at > 0, "server.ts wires the wake drain to the settled hook")
  const hook = balancedBlock(source, source.indexOf("{", at))
  const drain = hook.indexOf("ctx.wake?.drain()")
  const flush = hook.indexOf("flushPendingWake(")
  assert.ok(drain >= 0, "the hook drains the wake queue")
  assert.ok(flush >= 0, "the hook flushes the post-boot pending wake")
  assert.ok(
    flush < drain,
    "the pending wake takes the slot first, so the wake queue can never starve it",
  )
})

function functionSource(name: string): { text: string; start: number } {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const start = at >= 6 && appJs.slice(at - 6, at) === "async " ? at - 6 : at
  const open = appJs.indexOf("{", at)
  return { text: balancedBlock(appJs, open), start }
}

function balancedBlock(text: string, open: number): string {
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(open, index + 1)
    }
  }
  assert.fail("the block never closes")
}

test("the 409 a wake turn can still cause parks the line in the queue, never as a failed send", () => {
  const send = functionSource("sendMessage")
  const at = appJs.indexOf("if (error && error.status === 409) {", send.start)
  assert.ok(
    at > send.start && at < send.start + send.text.length,
    "sendMessage handles the 409 a wake turn can still answer with",
  )
  const branch = balancedBlock(appJs, appJs.indexOf("{", at))

  assert.match(branch, /enqueueMessage\(text\)/u, "a busy server parks the line in the queue instead of dropping it")
  assert.equal(branch.includes("失败"), false, "the 409 never reads as a failure")
  assert.equal(branch.includes("throw"), false, "the 409 does not rethrow into the page")
  assert.match(branch, /els\.input\.value = ""/u, "the line leaves the input for the queue bar, so it is typed once")
  assert.equal(/toast\(/u.test(branch), false, "a queued line is not an error and needs no hint")
  assert.equal(
    send.text.includes("发送失败："),
    true,
    "the failure wording stays for the errors that really are failures",
  )
})
