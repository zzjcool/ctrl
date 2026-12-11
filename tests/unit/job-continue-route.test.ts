import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { after, test } from "node:test"
import type { ContinueJobInput } from "../../src/jobs/runner.ts"
import { jobPaths, newJobId, writeJobMeta } from "../../src/jobs/store.ts"
import { handleJobsRoute } from "../../src/server/job-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTree } from "../support/scratch.ts"

const started = new Date("2026-12-09T02:00:00.000Z")

const scratch: string[] = []

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-continue-route-"))
  scratch.push(dir)
  return dir
}

async function exitedJob(agentHome: string, id: string, session = true): Promise<void> {
  writeJobMeta(agentHome, {
    id,
    task: "reality check parent",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: new Date(started.getTime() - 500).toISOString(),
    pid: process.pid,
    exitedAt: started.toISOString(),
    code: 0,
  })
  if (!session) return
  await mkdir(jobPaths(agentHome, id).piDir, { recursive: true })
  await writeFile(path.join(jobPaths(agentHome, id).piDir, "session.jsonl"), "{}\n")
}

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

function fakeContext(agentHome: string, calls: ContinueJobInput[], reply?: Record<string, unknown>): AppContext {
  return {
    agentHome,
    jobs: {
      continueJob: (input: ContinueJobInput) => {
        calls.push(input)
        return reply ?? { ok: true, output: "continued", id: newJobId(started, "cccccc"), state: "running" }
      },
    },
  } as unknown as AppContext
}

test("posting continue to an exited job returns the new job id", async () => {
  const agentHome = await home()
  const id = newJobId(started, "aaaaaa")
  await exitedJob(agentHome, id)
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "POST", id, undefined, "continue", fakeRequest({ message: "test continue" }))

  assert.equal(captured.status, 200)
  assert.deepEqual(captured.body, { id: newJobId(started, "cccccc"), state: "running" })
  assert.equal(calls.length, 1)
  const input = calls[0]
  assert.equal(input.parent.id, id)
  assert.equal(input.message, "test continue")
  assert.equal(input.sessionPath, path.join(jobPaths(agentHome, id).piDir, "session.jsonl"))
  assert.equal(input.cwd, "/tmp")
})

test("continue without a message is a 400 that names the missing field", async () => {
  const agentHome = await home()
  const id = newJobId(started, "bbbbbb")
  await exitedJob(agentHome, id)
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "POST", id, undefined, "continue", fakeRequest({}))

  assert.equal(captured.status, 400)
  assert.match(String(captured.body.error), /message/)
  assert.deepEqual(calls, [])
})

test("continue with an empty message is a 400 and a blank message never reaches the runner", async () => {
  const agentHome = await home()
  const id = newJobId(started, "dddddd")
  await exitedJob(agentHome, id)
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "POST", id, undefined, "continue", fakeRequest({ message: "   " }))

  assert.equal(captured.status, 400)
  assert.match(String(captured.body.error), /non-empty message/)
  assert.deepEqual(calls, [])

  const numeric = fakeResponse()
  await handleJobsRoute(
    numeric.response,
    fakeContext(agentHome, calls),
    "POST",
    id,
    undefined,
    "continue",
    fakeRequest({ message: 42 }),
  )
  assert.equal(numeric.captured.status, 400)
  assert.deepEqual(calls, [], "a non-string message is refused, not coerced")
})

test("continue on a job that does not exist is a 404", async () => {
  const agentHome = await home()
  const id = newJobId(started, "eeeeee")
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "POST", id, undefined, "continue", fakeRequest({ message: "hi" }))

  assert.equal(captured.status, 404)
  assert.equal(captured.body.error, `no such job: ${id}`)
  assert.deepEqual(calls, [])
})

test("continue on a running job is refused before the runner sees it", async () => {
  const agentHome = await home()
  const id = newJobId(started, "ffffff")
  writeJobMeta(agentHome, {
    id,
    task: "still going",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: started.toISOString(),
    pid: process.pid,
  })
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "POST", id, undefined, "continue", fakeRequest({ message: "hi" }))

  assert.equal(captured.status, 409)
  assert.match(String(captured.body.error), /running/)
  assert.deepEqual(calls, [])
})

test("continue on a job that never wrote a session is a 409, not a silent no-op", async () => {
  const agentHome = await home()
  const id = newJobId(started, "gggggg")
  await exitedJob(agentHome, id, false)
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "POST", id, undefined, "continue", fakeRequest({ message: "hi" }))

  assert.equal(captured.status, 409)
  assert.match(String(captured.body.error), /no pi session/)
  assert.deepEqual(calls, [])
})

test("an unknown job action is a 404 the whitelist produces", async () => {
  const agentHome = await home()
  const id = newJobId(started, "hhhhhh")
  await exitedJob(agentHome, id)
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "POST", id, undefined, "frobnicate", fakeRequest({ message: "hi" }))

  assert.equal(captured.status, 404)
  assert.match(String(captured.body.error), /no such job action: frobnicate/)
  assert.deepEqual(calls, [])
})

test("a get on the continue path is a 405 that advertises post", async () => {
  const agentHome = await home()
  const id = newJobId(started, "iiiiii")
  await exitedJob(agentHome, id)
  const calls: ContinueJobInput[] = []
  const { response, captured, headers } = fakeResponse()

  await handleJobsRoute(response, fakeContext(agentHome, calls), "GET", id, undefined, "continue")

  assert.equal(captured.status, 405)
  assert.equal(headers.allow, "POST")
  assert.deepEqual(calls, [], "reading the continue path must never start a job")
})

test("a runner refusal is a 409 carrying the runner's own reason", async () => {
  const agentHome = await home()
  const id = newJobId(started, "jjjjjj")
  await exitedJob(agentHome, id)
  const calls: ContinueJobInput[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, calls, { ok: false, output: "pi binary not found" }),
    "POST",
    id,
    undefined,
    "continue",
    fakeRequest({ message: "hi" }),
  )

  assert.equal(captured.status, 409)
  assert.equal(captured.body.error, "pi binary not found")
})
