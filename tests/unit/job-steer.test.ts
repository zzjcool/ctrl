import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { after, test } from "node:test"
import type { ContinueJobInput } from "../../src/jobs/runner.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import type { RunnerConfig } from "../../src/jobs/runner.ts"
import { jobPaths, newJobId, readJob, writeJobMeta } from "../../src/jobs/store.ts"
import { handleJobsRoute } from "../../src/server/job-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { WORKER_PROTOCOL_VERSION } from "../../src/ports/worker.ts"
import type {
  ControlFrame,
  Frame,
  SettledFrame,
  SubmitFrame,
  WorkerCommandAck,
  WorkerHandle,
  WorkerSpawnSpec,
  WorkerSteerInput,
} from "../../src/ports/worker.ts"
import type { WorkerSupervisorOptions } from "../../src/workers/supervisor.ts"
import { rmTree } from "../support/scratch.ts"

const started = new Date("2026-12-09T02:00:00.000Z")

const scratch: string[] = []

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-steer-"))
  scratch.push(dir)
  return dir
}

interface Steered {
  steers: WorkerSteerInput[]
  aborts: Array<{ clearQueue?: boolean } | undefined>
  options: WorkerSupervisorOptions[]
}

function fakeWorkerFactory(state: Steered, ack: WorkerCommandAck = { ok: true, disposition: "queued" }) {
  return (_spec: WorkerSpawnSpec, options: WorkerSupervisorOptions): WorkerHandle => {
    state.options.push(options)
    const listeners = new Set<(frame: Frame) => void>()
    const handle: WorkerHandle = {
      jobId: options.jobId,
      pid: process.pid,
      steerable: true,
      submit: (frame: SubmitFrame) => void frame,
      control: (frame: ControlFrame) => {
        if (frame.action !== "cancel" && frame.action !== "interrupt") return
        const settled: SettledFrame = {
          v: WORKER_PROTOCOL_VERSION,
          type: "settled",
          jobId: options.jobId,
          outcome: "cancelled",
          code: null,
          reason: frame.reason ?? "cancel",
          at: new Date().toISOString(),
        }
        for (const listener of listeners) listener(settled)
      },
      steer: async (input: WorkerSteerInput) => {
        state.steers.push(input)
        return ack
      },
      abort: async (input?: { clearQueue?: boolean }) => {
        state.aborts.push(input)
        return { ok: true, disposition: "handled" }
      },
      onFrame: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      close: async () => undefined,
    }
    return handle
  }
}

function makeRunner(agentHome: string, state: Steered): JobRunner {
  const config: RunnerConfig = {
    agentHome,
    piBin: process.execPath,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    workerFactory: fakeWorkerFactory(state),
  }
  return new JobRunner(config)
}

async function waitForRunning(runner: JobRunner, agentHome: string, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const job = readJob(agentHome, id)
    if (job !== undefined && job.state === "running" && runner.liveJobIds().has(id)) return
    if (Date.now() > deadline) throw new Error(`job ${id} never started (last: ${JSON.stringify(job)})`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("a live worker is steerable and the runner forwards the steer and the abort", async () => {
  const agentHome = await home()
  const cwd = await home()
  const state: Steered = { steers: [], aborts: [], options: [] }
  const runner = makeRunner(agentHome, state)
  const reply = runner.delegate({ task: "count the files", cwd }, cwd)
  assert.equal(reply.ok, true, reply.output)
  const id = reply.id as string
  await waitForRunning(runner, agentHome, id)

  assert.equal(state.options.length, 1)
  assert.equal(state.options[0]?.rpc, true, "every delegated worker runs on the rpc protocol")
  assert.equal(state.options[0]?.initialPrompt, "count the files", "the task travels as the first prompt")

  assert.equal(runner.isSteerable(id), true)
  const ack = await runner.steer(id, { id: "local-1", text: "also count the tests" })
  assert.deepEqual(ack, { ok: true, disposition: "queued" })
  assert.deepEqual(state.steers, [{ id: "local-1", text: "also count the tests" }])

  const aborted = await runner.abortJob(id, { clearQueue: true })
  assert.deepEqual(aborted, { ok: true, disposition: "handled" })
  assert.deepEqual(state.aborts, [{ clearQueue: true }])

  const stopped = await runner.stop(id)
  assert.equal(stopped.ok, true, stopped.output)
  assert.equal(runner.isSteerable(id), false)
  assert.deepEqual(await runner.steer(id, { text: "after the end" }), { ok: false, reason: "exited" })
})

test("a rejected ack travels back unchanged so the caller sees why", async () => {
  const agentHome = await home()
  const cwd = await home()
  const state: Steered = { steers: [], aborts: [], options: [] }
  const runner = new JobRunner({
    agentHome,
    piBin: process.execPath,
    workerFactory: fakeWorkerFactory(state, { ok: false, reason: "settling" }),
  })
  const reply = runner.delegate({ task: "count the files", cwd }, cwd)
  const id = reply.id as string
  await waitForRunning(runner, agentHome, id)

  assert.deepEqual(await runner.steer(id, { text: "too late" }), { ok: false, reason: "settling" })
  await runner.stop(id)
})

test("a running job adopted from disk has no stdin, so it is never advertised as steerable", async () => {
  const agentHome = await home()
  const id = newJobId(started, "abcdef")
  writeJobMeta(agentHome, {
    id,
    task: "adopted after a restart",
    cwd: "/tmp",
    model: "",
    thinking: "",
    startedAt: started.toISOString(),
    pid: process.pid,
  })
  const runner = new JobRunner({ agentHome, piBin: process.execPath })

  assert.equal(readJob(agentHome, id)?.state, "running")
  assert.equal(runner.isSteerable(id), false)
  assert.deepEqual(await runner.steer(id, { text: "hello" }), { ok: false, reason: "not-steerable" })
  assert.deepEqual(await runner.abortJob(id), { ok: false, reason: "not-steerable" })
})

test("a finished or unknown job answers exited instead of pretending to steer", async () => {
  const agentHome = await home()
  const id = newJobId(started, "bbbbbb")
  writeJobMeta(agentHome, {
    id,
    task: "already done",
    cwd: "/tmp",
    model: "",
    thinking: "",
    startedAt: started.toISOString(),
    pid: 0,
    exitedAt: started.toISOString(),
    code: 0,
  })
  const runner = new JobRunner({ agentHome, piBin: process.execPath })

  assert.equal(runner.isSteerable(id), false)
  assert.deepEqual(await runner.steer(id, { text: "hello" }), { ok: false, reason: "exited" })
  assert.deepEqual(await runner.abortJob(id), { ok: false, reason: "exited" })
  assert.equal(runner.isSteerable("../escape"), false)
  assert.deepEqual(await runner.steer("../escape", { text: "hello" }), { ok: false, reason: "not-steerable" })
})

interface Captured {
  status: number
  body: Record<string, unknown>
}

function fakeResponse(): { response: ServerResponse; captured: Captured; headers: Record<string, string> } {
  const captured: Captured = { status: 0, body: {} }
  const headers: Record<string, string> = {}
  const response = {
    writableEnded: false,
    setHeader(name: string, value: string) {
      headers[name] = value
      return response
    },
    writeHead(status: number) {
      captured.status = status
      return response
    },
    end(body: string) {
      captured.body = body === "" ? {} : (JSON.parse(body) as Record<string, unknown>)
      response.writableEnded = true
      return response
    },
  }
  return { response: response as unknown as ServerResponse, captured, headers }
}

function fakeRequest(body?: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  return Readable.from([Buffer.from(text)]) as unknown as IncomingMessage
}

interface SteerCall {
  id: string
  input: WorkerSteerInput
}

function fakeContext(agentHome: string, calls: SteerCall[], ack: WorkerCommandAck): AppContext {
  return {
    agentHome,
    jobs: {
      steer: async (id: string, input: WorkerSteerInput) => {
        calls.push({ id, input })
        return ack
      },
      continueJob: (input: ContinueJobInput) => ({ ok: false, output: `unused ${input.parent.id}` }),
      stop: async (id: string) => ({ ok: false, output: `unused ${id}` }),
    },
  } as unknown as AppContext
}

async function seedJob(agentHome: string, id: string, exited = false): Promise<void> {
  await mkdir(jobPaths(agentHome, id).dir, { recursive: true })
  writeJobMeta(agentHome, {
    id,
    task: "steer me",
    cwd: "/tmp",
    model: "",
    thinking: "",
    startedAt: started.toISOString(),
    pid: process.pid,
    ...(exited ? { exitedAt: started.toISOString(), code: 0 } : {}),
  })
}

test("posting steer returns the disposition and forwards mode and images", async () => {
  const agentHome = await home()
  const id = newJobId(started, "cccccc")
  await seedJob(agentHome, id)
  const calls: SteerCall[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, calls, { ok: true, disposition: "queued" }),
    "POST",
    id,
    undefined,
    "steer",
    fakeRequest({ text: " also count the tests ", mode: "follow_up", images: [{ data: "AAAA", mimeType: "image/png" }] }),
  )

  assert.equal(captured.status, 200)
  assert.deepEqual(captured.body, { ok: true, id, mode: "follow_up", disposition: "queued" })
  assert.deepEqual(calls, [
    { id, input: { text: "also count the tests", mode: "follow_up", images: [{ data: "AAAA", mimeType: "image/png" }] } },
  ])
})

test("steer defaults to steer mode when the body does not name one", async () => {
  const agentHome = await home()
  const id = newJobId(started, "dddddd")
  await seedJob(agentHome, id)
  const calls: SteerCall[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, calls, { ok: true, disposition: "handled" }),
    "POST",
    id,
    undefined,
    "steer",
    fakeRequest({ text: "hurry" }),
  )

  assert.equal(captured.status, 200)
  assert.deepEqual(captured.body, { ok: true, id, mode: "steer", disposition: "handled" })
  assert.deepEqual(calls[0]?.input, { text: "hurry", mode: "steer" })
})

test("steer refuses an empty text, an unknown mode and malformed images with 400", async () => {
  const agentHome = await home()
  const id = newJobId(started, "eeeeee")
  await seedJob(agentHome, id)
  const calls: SteerCall[] = []
  const context = fakeContext(agentHome, calls, { ok: true, disposition: "queued" })
  const bodies: unknown[] = [
    {},
    { text: "   " },
    { text: 42 },
    { text: "hi", mode: "followUp" },
    { text: "hi", images: "AAAA" },
    { text: "hi", images: [{ data: 7, mimeType: "image/png" }] },
  ]
  for (const body of bodies) {
    const { response, captured } = fakeResponse()
    await handleJobsRoute(response, context, "POST", id, undefined, "steer", fakeRequest(body))
    assert.equal(captured.status, 400, `body ${JSON.stringify(body)} must be refused`)
    assert.equal(captured.body.ok, false)
    assert.equal(typeof captured.body.error, "string")
  }
  assert.deepEqual(calls, [])
})

test("steer answers 409 with the structured reason when the job cannot take it", async () => {
  const agentHome = await home()
  const id = newJobId(started, "ffffff")
  await seedJob(agentHome, id, true)
  const calls: SteerCall[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, calls, { ok: false, reason: "settling" }),
    "POST",
    id,
    undefined,
    "steer",
    fakeRequest({ text: "too late" }),
  )

  assert.equal(captured.status, 409)
  assert.equal(captured.body.ok, false)
  assert.equal(captured.body.id, id)
  assert.equal(captured.body.reason, "settling")
  assert.match(String(captured.body.error), /cannot take a steer \(settling\)/u)
})

test("steer on an unknown job is a 404 and GET is a 405 naming POST", async () => {
  const agentHome = await home()
  const id = newJobId(started, "111111")
  await seedJob(agentHome, id)
  const calls: SteerCall[] = []
  const context = fakeContext(agentHome, calls, { ok: true, disposition: "queued" })

  const missing = fakeResponse()
  await handleJobsRoute(missing.response, context, "POST", "20260101T000000Z-999999", undefined, "steer", fakeRequest({ text: "hi" }))
  assert.equal(missing.captured.status, 404)

  const wrong = fakeResponse()
  await handleJobsRoute(wrong.response, context, "GET", id, undefined, "steer")
  assert.equal(wrong.captured.status, 405)
  assert.equal(wrong.headers.allow, "POST")
  assert.deepEqual(calls, [])
})

test("the steer action does not widen the job action set into free-form routing", async () => {
  const agentHome = await home()
  const id = newJobId(started, "222222")
  await seedJob(agentHome, id)
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, [], { ok: true, disposition: "queued" }),
    "POST",
    id,
    undefined,
    "restart",
    fakeRequest({ text: "hi" }),
  )

  assert.equal(captured.status, 404)
  assert.match(String(captured.body.error), /no such job action: restart/u)
})
