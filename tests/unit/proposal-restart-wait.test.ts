import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { jobPaths } from "../../src/jobs/store.ts"
import { MAX_RESTART_DEFERRALS, RESTART_DELAY_MS } from "../../src/selfedit/gate.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

const WORKER_ID = "20261127T055823Z-abc123"

const scratch: string[] = []
const booted: RunningServer[] = []

after(async () => {
  for (const running of booted.splice(0)) await running.close()
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function fakeClient(): LlmClient {
  return {
    model: "fake-model",
    async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
      void request
      return {
        text: "nothing here is worth pushing right now",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

async function boot(): Promise<RunningServer> {
  const running = await startServer({
    root: await scratchDir("ctrl-restart-wait-root-"),
    agent: `restart-wait-${Math.random().toString(36).slice(2, 8)}`,
    workspace: await scratchDir("ctrl-restart-wait-work-"),
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    maxSteps: 2,
    dream: false,
    scheduler: { enabled: false },
    selfEdit: {
      repoRoot: await scratchDir("ctrl-restart-wait-repo-"),
      verifyCommands: ["true"],
      restart: () => {},
    },
    createLlm: () => fakeClient(),
  })
  booted.push(running)
  return running
}

async function seedWorker(agentHome: string): Promise<void> {
  const paths = jobPaths(agentHome, WORKER_ID)
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.logPath, "", "utf8")
  await writeFile(
    paths.metaPath,
    JSON.stringify({
      id: WORKER_ID,
      task: "验收这次改动",
      cwd: agentHome,
      model: "fake-model",
      thinking: "off",
      startedAt: new Date().toISOString(),
      pid: process.pid,
    }),
    "utf8",
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url)
  const text = await response.text()
  assert.equal(response.status, 200, text)
  return JSON.parse(text) as T
}

test("/api/agent reports a deferred restart on its own top level, never inside the jobs summary", async () => {
  const running = await boot()
  const idle = await getJson<Record<string, unknown>>(`${running.url}/api/agent`)
  assert.equal("restartPending" in idle, false, "an agent with no queued restart says nothing about one")
  assert.equal("restartDeferred" in idle, false)

  await seedWorker(running.ctx.agentHome)
  running.ctx.selfEdit.scheduleRestart()
  await sleep(RESTART_DELAY_MS + 250)

  const deferred = await getJson<Record<string, any>>(`${running.url}/api/agent`)
  assert.equal(deferred.restartPending, true, "a running worker must be readable as a queued restart")
  assert.deepEqual(deferred.restartDeferred, { count: 1, max: MAX_RESTART_DEFERRALS })
  assert.deepEqual(Object.keys(deferred.jobs).sort(), ["max", "running"], "the jobs summary keeps its own two fields")

  await rm(jobPaths(running.ctx.agentHome, WORKER_ID).dir, { recursive: true, force: true })
  running.ctx.selfEdit.scheduleRestart()
  await sleep(RESTART_DELAY_MS + 250)

  const fired = await getJson<Record<string, unknown>>(`${running.url}/api/agent`)
  assert.equal("restartPending" in fired, false, "a restart that already fired is not pending")
  assert.equal("restartDeferred" in fired, false)
})

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const noteOf = new Function(
  `${sliceFrom("function numberOf(value) {", "const pad2")}\n${sliceFrom('const IDLE_RESTART_WAIT = { pending: false, note: "" }', "async function applyProposal")}\nreturn { restartWaitOf }`,
)() as { restartWaitOf: (input: unknown) => { pending: boolean; note: string } }

test("the console says what a deferred restart is waiting for instead of only spinning", () => {
  assert.deepEqual(noteOf.restartWaitOf(undefined), { pending: false, note: "" }, "a missing body keeps the old note")
  assert.deepEqual(noteOf.restartWaitOf({ restartPending: false }), { pending: false, note: "" })
  assert.deepEqual(
    noteOf.restartWaitOf({ restartPending: true }),
    { pending: true, note: "" },
    "a restart that has not been deferred yet keeps the plain restarting note",
  )
  const deferred = noteOf.restartWaitOf({
    restartPending: true,
    restartDeferred: { count: 47, max: MAX_RESTART_DEFERRALS },
  })
  assert.equal(deferred.pending, true, "the console must keep watching until the restart really happens")
  assert.match(deferred.note, /47\/60/, "the console shows how many times the restart already waited")
  assert.match(deferred.note, /任务/, "the note says what it is waiting for, not only a number")
  assert.match(deferred.note, /重启/, "the note still reads as a restart")
})
