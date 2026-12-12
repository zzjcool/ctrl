import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { readJob, readJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { WAKE_PREFIX } from "../../src/server/wake.ts"
import { rmTree } from "../support/scratch.ts"

interface ScriptedReply {
  text?: string
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>

  delayMs?: number

  hold?: Promise<void>
}

interface ScriptedLlm {
  client: LlmClient

  calls: LlmCompleteRequest[]

  remaining(): number
}

function scriptedLlm(script: ScriptedReply[]): ScriptedLlm {
  const queue = [...script]
  const calls: LlmCompleteRequest[] = []
  return {
    calls,
    remaining: () => queue.length,
    client: {
      model: "fake-model",
      async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
        calls.push(request)
        const reply = queue.shift() ?? { text: "(no further script)" }
        if (reply.hold !== undefined) {
          await reply.hold
        } else if (reply.delayMs !== undefined && reply.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, reply.delayMs))
        }
        return {
          text: reply.text ?? "",
          toolCalls: (reply.toolCalls ?? []).map((call, index) => ({
            callId: `call-${calls.length}-${index}`,
            name: call.name,
            args: call.args,
          })),
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: reply.toolCalls === undefined ? "stop" : "tool_calls",
        }
      },
    },
  }
}

interface Fixture {
  running: RunningServer
  llm: ScriptedLlm
  root: string
  workspace: string
  binDir: string
  releaseWorker(): Promise<void>
}

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function fakePiSource(releasePath: string): string {
  return `#!/bin/sh
printf 'args: %s\\n' "$*"
while [ ! -e '${releasePath}' ]; do sleep 0.05; done
printf 'the worker did the thing\\n'
exit 0
`
}

async function startCtrl(opts: { script: ScriptedReply[] }): Promise<Fixture> {
  const root = await scratchDir("ctrl-wake-root-")
  const workspace = await scratchDir("ctrl-wake-work-")
  const binDir = await scratchDir("ctrl-wake-bin-")
  const piBin = path.join(binDir, "pi")
  const releasePath = path.join(binDir, "release")
  await writeFile(piBin, fakePiSource(releasePath), { mode: 0o755 })

  const llm = scriptedLlm(opts.script)
  const running = await startServer({
    root,
    agent: "waker",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    maxWorkers: 3,
    piBin,
    piProvider: "any-endpoint",

    dream: false,
    createLlm: () => llm.client,
  })
  return { running, llm, root, workspace, binDir, releaseWorker: async () => await writeFile(releasePath, "go") }
}

let fixtures: Fixture[] = []

async function makeFixture(opts: { script: ScriptedReply[] }): Promise<Fixture> {
  const fixture = await startCtrl(opts)
  fixtures.push(fixture)
  return fixture
}

async function makeFixtureWithDoingFocus(opts: { script: ScriptedReply[] }): Promise<Fixture> {
  const fixture = await makeFixture(opts)
  const db = openMemoryDb(memoryDbPath(fixture.running.ctx.agentHome))
  try {
    upsertFocus(db, { id: "foc-wake", text: "count the files", title: "count the files", state: "doing" })
  } finally {
    db.close()
  }
  return fixture
}

before(() => {
  fixtures = []
})

after(async () => {
  for (const fixture of fixtures) await fixture.running.close()
  for (const dir of scratch) await rmTree(dir)
})

interface Stream {
  events: SessionEvent[]
  total: number
  since: number
  turn: { running: boolean; error?: string; aborted?: boolean }
}

interface Notice {
  focusId: string
  kind: string
  title: string
  summary: string
  jobId?: string
  proposalId?: string
  evidence?: string[]
}

async function api(fixture: Fixture, method: string, requestPath: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${fixture.running.url}${requestPath}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json }
}

async function events(fixture: Fixture): Promise<Stream> {
  const reply = await api(fixture, "GET", "/api/agent/events?since=0")
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json as Stream
}

async function settle(fixture: Fixture, timeoutMs = 10_000): Promise<Stream> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const snapshot = await events(fixture)
    if (!snapshot.turn.running) return snapshot
    if (Date.now() > deadline) throw new Error("the turn never settled")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(value).slice(0, 400)})`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function notices(snapshot: Stream): Notice[] {
  return snapshot.events
    .filter((event): event is Extract<SessionEvent, { type: "focus_notice" }> => event.type === "focus_notice")
    .map((event) => event.data as Notice)
}

function userTexts(snapshot: Stream): string[] {
  return snapshot.events
    .filter((event): event is Extract<SessionEvent, { type: "user_message" }> => event.type === "user_message")
    .map((event) => event.data.text)
}

function wakeLines(snapshot: Stream): string[] {
  return userTexts(snapshot).filter((text) => text.startsWith(WAKE_PREFIX))
}

function jobIdOf(snapshot: Stream): string {
  const results = snapshot.events.filter((event) => event.type === "tool_result") as Extract<
    SessionEvent,
    { type: "tool_result" }
  >[]
  const output = results.find((event) => event.data.name === "delegate")?.data.output ?? ""
  const match = /job (\d{8}T\d{6}Z-[a-z0-9]{6})/.exec(output)
  assert.ok(match, `the delegate result carries no job id: ${output}`)
  return match[1] as string
}

async function jobState(fixture: Fixture, id: string): Promise<string> {
  const reply = await api(fixture, "GET", "/api/jobs")
  assert.equal(reply.status, 200)
  const job = (reply.json.jobs as Array<Record<string, unknown>>).find((candidate) => candidate.id === id)
  assert.ok(job, `job ${id} is not in /api/jobs`)
  return String(job.state)
}

test("a finished worker writes one focus notice and never wakes the agent into a turn", async () => {
  const fixture = await makeFixtureWithDoingFocus({
    script: [
      { toolCalls: [{ name: "delegate", args: { task: "只读 count slowly" } }] },
      { text: "the worker is counting" },
    ],
  })

  const sent = await api(fixture, "POST", "/api/agent/messages", { text: "count the files, slowly" })
  assert.equal(sent.status, 202, JSON.stringify(sent.json))

  const afterTurn = await settle(fixture)
  const id = jobIdOf(afterTurn)
  assert.equal(await jobState(fixture, id), "running", "the worker must still be running when the turn ends")
  assert.deepEqual(notices(afterTurn), [], "a running worker has nothing to report yet")
  assert.equal(fixture.llm.calls.length, 2, "the delegate and its answer used the script")

  await fixture.releaseWorker()

  const announced = await waitFor(
    () => events(fixture),
    (snapshot) => notices(snapshot).length > 0,
    "no focus notice was written for the finished worker",
  )
  const written = notices(announced)
  assert.equal(written.length, 1, "exactly one notice reaches the log")
  const notice = written[0]
  assert.ok(notice !== undefined)
  assert.equal(notice.jobId, id, "the notice names the job that finished")
  assert.equal(notice.focusId, "foc-wake", "the notice lands on the focus the delegate was attributed to")
  assert.equal(notice.kind, "done")
  assert.equal(notice.title, "count the files")
  assert.equal(typeof notice.summary, "string")
  assert.ok(notice.summary !== "", "the notice carries a summary")
  assert.ok((notice.evidence ?? []).some((line) => line.startsWith("exit exited")), "the notice carries the exit line")

  assert.deepEqual(wakeLines(announced), [], "no [ctrl] wake user message is written any more")
  assert.equal(announced.turn.running, false)

  await new Promise((resolve) => setTimeout(resolve, 400))
  const quiet = await events(fixture)
  assert.equal(quiet.turn.running, false, "the notice never starts a turn")
  assert.equal(fixture.llm.calls.length, 2, "the model was never asked to speak about the notice")
  assert.equal(fixture.llm.remaining(), 0, "the script was consumed by exactly two model calls")
  assert.equal(notices(quiet).length, 1, "and nothing else was appended for that job")

  const conversation = await api(fixture, "GET", "/api/agent/events?since=0&view=conversation")
  assert.equal(conversation.status, 200, JSON.stringify(conversation.json))
  const view = conversation.json as Stream
  assert.deepEqual(wakeLines(view), [], "job lifecycle never appears in the conversation view")
  assert.ok(
    !view.events.some((event) => event.type === "user_message" && (event.data as { kind?: unknown }).kind === "job"),
    "no tagged job message reaches the session view",
  )
  assert.deepEqual(userTexts(view), ["count the files, slowly"], "the human's line is the only user message")
  assert.equal(view.total, quiet.total, "the conversation view hides entries, it does not delete the log")
  assert.equal(await jobState(fixture, id), "exited", "the job is still readable from /api/jobs")

  const meta = readJobMeta(fixture.running.ctx.agentHome, id)
  assert.equal(typeof meta?.notifiedAt, "string", "the job is marked so a restart does not repeat the notice")

  const onDisk = readJob(fixture.running.ctx.agentHome, id)
  assert.ok(onDisk, "the job is on disk")
  const before = quiet.total
  fixture.running.ctx.jobs.onExit?.(onDisk as JobView)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const after = await events(fixture)
  assert.equal(after.total, before, "a duplicate exit event appends nothing")
  assert.equal(notices(after).length, 1, "the job was announced exactly once")
})

test("a worker that finishes while a turn is open is announced without waiting for the slot", async () => {
  let releaseTurn: () => void = () => undefined
  const turnHeld = new Promise<void>((resolve) => {
    releaseTurn = resolve
  })
  const fixture = await makeFixtureWithDoingFocus({
    script: [
      { toolCalls: [{ name: "delegate", args: { task: "只读 count quickly" } }] },
      { text: "the worker is on it", hold: turnHeld },
    ],
  })

  assert.equal((await api(fixture, "POST", "/api/agent/messages", { text: "count the files" })).status, 202)
  const delegated = await waitFor(
    () => events(fixture),
    (snapshot) => snapshot.events.some((event) => event.type === "tool_result" && event.data.name === "delegate"),
    "the delegate never returned a job id",
  )
  const id = jobIdOf(delegated)

  await fixture.releaseWorker()
  await waitFor(
    () => jobState(fixture, id),
    (state) => state === "exited",
    "the worker did not exit while the turn was still open",
    5_000,
  )

  const during = await waitFor(
    () => events(fixture),
    (snapshot) => notices(snapshot).length > 0,
    "the notice waited for the turn instead of standing on its own",
    5_000,
  )
  assert.equal(during.turn.running, true, "the held turn is still open when the notice lands")
  assert.equal(notices(during).length, 1)
  assert.equal(notices(during)[0]?.jobId, id)
  assert.equal(fixture.llm.calls.length, 2, "no model call is spent on the notice")
  assert.deepEqual(userTexts(during), ["count the files"], "exactly one user_message so far")

  releaseTurn()
  const afterSettle = await settle(fixture)
  assert.equal(afterSettle.turn.running, false)
  assert.equal(fixture.llm.calls.length, 2, "the settled turn does not trigger a wake turn")
  assert.equal(notices(afterSettle).length, 1, "the notice is written once, either side of the settle")
  assert.equal(typeof readJobMeta(fixture.running.ctx.agentHome, id)?.notifiedAt, "string")
})

test("the waker marks a job only once its notice really reached the log", () => {
  const source = readFileSync(new URL("../../src/server/wake.ts", import.meta.url), "utf8")
  const notify = source.slice(source.indexOf("notify(job) {"), source.indexOf("suppress(jobId) {"))
  assert.match(notify, /if \(!deliverJobNotice\(ctx, job\)\) return/, "delivery must be attempted before marking")
  assert.ok(
    notify.indexOf("markNotified(ctx.agentHome, job.id)") > notify.indexOf("deliverJobNotice(ctx, job)"),
    "marking before a failed write loses the notice forever",
  )
  assert.doesNotMatch(notify, /turns\.start/, "a notice needs no main-conversation turn")
  assert.doesNotMatch(source, /\n\s*queued\(\)/, "the queue is gone")
  assert.doesNotMatch(source, /\n\s*drain\(\) \{/, "the drain is gone")
  assert.match(source, /export function pendingWakeJobs/, "a restart must be able to find notices that never landed")
})

test("the restart sweep runs after the waker exists", () => {
  const source = readFileSync(new URL("../../src/server/server.ts", import.meta.url), "utf8")
  const wakerAt = source.indexOf("ctx.wake = createWaker(ctx)")
  const sweepAt = source.indexOf("pendingWakeJobs(ensured.home)")
  assert.ok(wakerAt > 0 && sweepAt > 0)
  assert.ok(sweepAt > wakerAt, "notifying before the waker is built crashes the boot")
})

test("the idle retry tick only resumes pending turns and never touches the waker", () => {
  const source = readFileSync(new URL("../../src/server/server.ts", import.meta.url), "utf8")
  const start = source.indexOf("const retryPendingTurn = ")
  const end = source.indexOf("runner.onExit = ")
  assert.ok(start > 0 && end > start)
  const retry = source.slice(start, end)
  assert.match(retry, /takeRetryableTurn\(ensured\.home\)/, "the retry tick resumes a turn that never finished")
  assert.match(retry, /ctx\.turns\.start\(/, "and only through the turn registry")
  assert.doesNotMatch(retry, /ctx\.wake/, "a focused notice needs no turn, so the retry tick has nothing to drain")
})

test("the boot sweep re-notifies the jobs it still owes and audits the ones it already marked", () => {
  const source = readFileSync(new URL("../../src/server/server.ts", import.meta.url), "utf8")
  const start = source.indexOf("ctx.wake = createWaker(ctx)")
  const end = source.indexOf("ctx.heartbeat = createHeartbeat(")
  assert.ok(start > 0 && end > start)
  const sweep = source.slice(start, end)
  assert.match(sweep, /for \(const job of pendingWakeJobs\(ensured\.home\)\)/, "every finished job without a notice is retried at boot")
  assert.match(sweep, /ctx\.wake\.notify\(job\)/)
  assert.match(sweep, /wakesMissingFromLog\(/, "a notice recorded but never logged has to be visible at boot")
  assert.doesNotMatch(sweep, /queued\(\)/, "there is no queue left to report")
})
