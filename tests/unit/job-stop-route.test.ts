import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { RunnerReply } from "../../src/jobs/runner.ts"
import { newJobId, writeJobMeta } from "../../src/jobs/store.ts"
import { USER_STOP_QUIET_MS, noteUserStop, stopQuietActive } from "../../src/server/agent-routes.ts"
import { handleJobsRoute } from "../../src/server/job-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const scratch: string[] = []

const started = new Date("2026-11-26T10:00:00.000Z")

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-stop-route-"))
  scratch.push(dir)
  return dir
}

function runningJob(agentHome: string, id: string): void {
  writeJobMeta(agentHome, {
    id,
    task: "sleep tight",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: new Date(started.getTime() - 500).toISOString(),
    pid: process.pid,
  })
}

interface Captured {
  status: number
  body: Record<string, unknown>
}

function fakeResponse(): { response: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: {} }
  const response = {
    writableEnded: false,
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
  return { response: response as unknown as ServerResponse, captured }
}

function fakeContext(agentHome: string, stopCalls: string[], reply: RunnerReply): AppContext {
  return {
    agentHome,
    jobs: {
      stop: async (id: string) => {
        stopCalls.push(id)
        return reply
      },
    },
  } as unknown as AppContext
}

test("posting stop to a running job kills its process group", async () => {
  const agentHome = await home()
  const id = newJobId(started, "aaaaaa")
  runningJob(agentHome, id)
  const stopCalls: string[] = []
  const { response, captured } = fakeResponse()
  const context = fakeContext(agentHome, stopCalls, { ok: true, output: `stopped ${id}` })

  await handleJobsRoute(response, context, "POST", id, undefined, "stop")

  assert.deepEqual(stopCalls, [id], "the route must hand the id to the runner that owns the process group")
  assert.equal(captured.status, 200)
  assert.deepEqual(captured.body, { stopped: true, id })
  assert.equal(
    stopQuietActive(context),
    false,
    "stopping one worker must not mute every other worker's finish wake for the next 30s",
  )
})

test("stopping a job that does not exist answers 404", async () => {
  const agentHome = await home()
  const stopCalls: string[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, stopCalls, { ok: true, output: "stopped" }),
    "POST",
    newJobId(started, "bbbbbb"),
    undefined,
    "stop",
  )

  assert.equal(captured.status, 404)
  assert.equal(captured.body.error, `no such job: ${newJobId(started, "bbbbbb")}`)
  assert.deepEqual(stopCalls, [], "nothing is killed when the id is not on disk")
})

test("a get request to the stop path is not a 405", async () => {
  const agentHome = await home()
  const id = newJobId(started, "cccccc")
  runningJob(agentHome, id)
  const stopCalls: string[] = []
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, stopCalls, { ok: true, output: "stopped" }),
    "GET",
    id,
    undefined,
    "stop",
  )

  assert.notEqual(captured.status, 405, "the stop path is a registered route, not an unsupported method")
  assert.equal(captured.status, 200)
  assert.equal(captured.body.state, "running")
  assert.equal(captured.body.stoppable, true)
  assert.deepEqual(stopCalls, [], "reading the stop path must never kill anything")
})

test("a put to the stop path is a 405 and an unknown action is a 404", async () => {
  const agentHome = await home()
  const id = newJobId(started, "dddddd")
  runningJob(agentHome, id)
  const stopCalls: string[] = []
  const context = fakeContext(agentHome, stopCalls, { ok: true, output: "stopped" })

  const put = fakeResponse()
  await handleJobsRoute(put.response, context, "PUT", id, undefined, "stop")
  assert.equal(put.captured.status, 405)

  const unknown = fakeResponse()
  await handleJobsRoute(unknown.response, context, "POST", id, undefined, "explode")
  assert.equal(unknown.captured.status, 404)

  assert.deepEqual(stopCalls, [])
})

test("a stop the runner refuses on a still running job is a 409, not a lie", async () => {
  const agentHome = await home()
  const id = newJobId(started, "eeeeee")
  runningJob(agentHome, id)
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, [], { ok: false, output: `job ${id} did not stop within 3s` }),
    "POST",
    id,
    undefined,
    "stop",
  )

  assert.equal(captured.status, 409)
  assert.equal(captured.body.stopped, false)
  assert.match(String(captured.body.error), /did not stop/)
})

test("stopping a job that already exited answers 200 with stopped false", async () => {
  const agentHome = await home()
  const id = newJobId(started, "ffffff")
  writeJobMeta(agentHome, {
    id,
    task: "already done",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: new Date(started.getTime() - 500).toISOString(),
    pid: process.pid,
    exitedAt: started.toISOString(),
    code: 0,
  })
  const { response, captured } = fakeResponse()

  await handleJobsRoute(
    response,
    fakeContext(agentHome, [], { ok: false, output: `job ${id} is not running (exited)` }),
    "POST",
    id,
    undefined,
    "stop",
  )

  assert.equal(captured.status, 200)
  assert.deepEqual(captured.body, { stopped: false, id, state: "exited" })
})

test("a stop suppresses that one job's notice instead of muting the whole server", () => {
  const context = { agentHome: "/tmp" } as unknown as AppContext
  assert.equal(stopQuietActive(context), false, "a fresh server narrates whatever its workers report")

  noteUserStop(context)
  assert.equal(stopQuietActive(context), true, "the stop opens the quiet window on this server")
  assert.equal(stopQuietActive(context, Date.now() + USER_STOP_QUIET_MS + 1), false, "the window is short lived")
  assert.equal(stopQuietActive({ agentHome: "/tmp" } as unknown as AppContext), false, "one server's stop never mutes another")

  const source = readFileSync(path.join(repoRoot, "src/server/agent-routes.ts"), "utf8")
  assert.match(source, /if \(origin === "wake" && stopQuietActive\(ctx\)\) \{/, "runTurn keeps a last-resort guard")
  assert.match(source, /onQuietRefusal\?\.\(\)/, "the guard still reports that the turn was never taken")
  assert.match(source, /if \(aborted\) noteUserStop\(ctx\)/, "aborting a turn still opens the quiet window")
  assert.doesNotMatch(source, /ctx\.wake\?\.drain\(\)/, "nothing drains a waker any more")

  const jobSource = readFileSync(path.join(repoRoot, "src/server/job-routes.ts"), "utf8")
  assert.match(
    jobSource,
    /if \(reply\.ok\) \{\s*ctx\.wake\?\.suppress\(id\)/,
    "the stop route suppresses that one job id, the way the notice path checks it",
  )

  const wakeSource = readFileSync(path.join(repoRoot, "src/server/wake.ts"), "utf8")
  assert.match(wakeSource, /if \(suppressed\.has\(job\.id\)\) \{/, "the waker drops a notice for a job the user stopped")
  assert.doesNotMatch(
    wakeSource,
    /stopQuietActive/,
    "the waker no longer owns the quiet policy: a notice needs no turn and no window",
  )

  const settleSource = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  const hookAt = settleSource.indexOf("ctx.turns.onSettled(() => {")
  assert.ok(hookAt > 0, "server.ts still wires the settled hook")
  const hook = settleSource.slice(hookAt, settleSource.indexOf("\n  })\n", hookAt))
  assert.doesNotMatch(hook, /ctx\.wake/, "the settle hook has no wake drain left to queue")
  assert.doesNotMatch(hook, /turnQueue/, "the wake queue is gone from the settle path")
})
