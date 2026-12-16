import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, beforeEach, test } from "node:test"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { stripPromptTail } from "../../src/memory/prompt-tail.ts"
import { PANEL_FOCUS_ACCEPT } from "../../src/memory/focus.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { seedDoingFocus } from "../support/db-seed.ts"
import { FAKE_DRAINED, type FakeLlm, startFakeLlm } from "../support/fake-llm.ts"
import { rmTree } from "../support/scratch.ts"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

function request(port: number, method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers:
          payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

const AGENT = "tester"

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64")

const FAKE_PI_SOURCE = `#!/bin/sh
printf 'args: %s\\n' "$*"
sleep 0.3
printf 'found 42 files\\n'
printf 'done\\n'
exit 0
`

interface Fixture {
  running: RunningServer
  fake: FakeLlm
  root: string
  workspace: string

  piBin: string

  binDir: string
}

let fixture: Fixture

interface StartOptions {
  baseUrl: string
  agent?: string
  root?: string
  workspace?: string
  piBin?: string
}

async function startCtrl(opts: StartOptions): Promise<RunningServer> {
  const running = await startServer({
    root: opts.root,
    agent: opts.agent ?? AGENT,
    workspace: opts.workspace,
    port: 0,
    host: "127.0.0.1",

    piBin: opts.piBin,
    piProvider: "any-endpoint",
    maxWorkers: 3,
    scheduler: { enabled: false },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "test-key",
      PI_DURABLE_BASE_URL: opts.baseUrl,
      PI_DURABLE_MODEL: "fake-model",
    },
  })
  seedDoingFocus(running.ctx.agentHome, "只读：count the .ts files under src")
  return running
}

async function makeFakePi(): Promise<{ piBin: string; binDir: string }> {
  const binDir = await mkdtemp(path.join(tmpdir(), "ctrl-e2e-bin-"))
  const piBin = path.join(binDir, "pi")
  await writeFile(piBin, FAKE_PI_SOURCE, { mode: 0o755 })
  return { piBin, binDir }
}

async function startFixture(baseUrl: string): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-e2e-work-"))
  const { piBin, binDir } = await makeFakePi()
  const running = await startCtrl({ baseUrl, root, workspace, piBin })
  return { running, fake: undefined as unknown as FakeLlm, root, workspace, piBin, binDir }
}

before(async () => {
  const fake = await startFakeLlm()
  const started = await startFixture(fake.url)
  fixture = { ...started, fake }
})

after(async () => {
  await fixture.running.close()
  await fixture.fake.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.binDir)
})

beforeEach(() => {
  fixture.fake.reset()
})

afterEach(() => {
  assert.deepEqual(
    fixture.fake.drains.map((drain) => drain.messages.at(-1)),
    [],
    FAKE_DRAINED,
  )
})

function api(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return request(fixture.running.port, method, requestPath, body)
}

function uploadImage(bytes: Buffer, contentType: string): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: fixture.running.port,
        method: "POST",
        path: "/api/agent/images",
        headers: { "content-type": contentType, "content-length": bytes.byteLength },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    req.write(bytes)
    req.end()
  })
}

interface Stream {
  events: SessionEvent[]
  total: number
  since: number
  turn: { running: boolean; error?: string; aborted?: boolean; startedAt?: string }
}

async function eventsStream(query = ""): Promise<Stream> {
  const reply = await api("GET", `/api/agent/events${query}`)
  assert.equal(reply.status, 200, reply.text)
  return reply.json as Stream
}

async function settle(timeoutMs = 8000): Promise<Stream> {
  const deadline = Date.now() + timeoutMs
  let quietSince = 0
  let lastTotal = -1
  for (;;) {
    const snapshot = await eventsStream("?since=0")
    if (snapshot.turn.running) {
      quietSince = 0
    } else if (snapshot.total !== lastTotal || quietSince === 0) {
      lastTotal = snapshot.total
      quietSince = Date.now()
    } else if (Date.now() - quietSince > 150) {
      return snapshot
    }
    if (Date.now() > deadline) throw new Error("turn did not finish in time")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function mark(): Promise<number> {
  const snapshot = await eventsStream("?since=0")
  return snapshot.events.at(-1)?.seq ?? 0
}

function eventsAfter(snapshot: Stream, from: number): SessionEvent[] {
  return snapshot.events.filter((event) => event.seq > from)
}

function ownTurn(events: SessionEvent[]): SessionEvent[] {
  const wake = events.findIndex(
    (event) => event.type === "user_message" && String(event.data.text).startsWith("[ctrl]"),
  )
  return wake < 0 ? events : events.slice(0, wake)
}

async function send(text: string): Promise<Reply> {
  return await api("POST", "/api/agent/messages", { text })
}

test("one agent, named on disk, with one log and no machine", async () => {
  const health = await api("GET", "/api/health")
  assert.equal(health.status, 200)
  assert.deepEqual(health.json, { status: "ok", agent: AGENT }, "no machine and no kind: ctrl has no hands")
  assert.equal(
    health.text,
    JSON.stringify({ status: "ok", agent: AGENT }),
    "a healthy heartbeat leaves the known-good health body byte for byte alone",
  )

  const detail = await api("GET", "/api/agent")
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.agent, AGENT, "the agent is a name, not a title")
  assert.equal(detail.json.session.sessionId, "main", "the log id is always main")
  assert.equal(detail.json.session.model, "fake-model")
  assert.equal(detail.json.session.cwd, fixture.workspace, "the workspace comes from the sidecar")
  assert.equal(detail.json.session.eventCount, 1, "a fresh agent has exactly session_created")
  assert.deepEqual(detail.json.resumePoint, { kind: "clean" })
  assert.equal(detail.json.turn.running, false)
  assert.deepEqual(
    detail.json.heartbeat,
    {
      blocked: false,
      lastError: null,
      lastCheckAt: null,
      lastDispatchAt: null,
      lastTickAt: null,
      lastSettleAt: null,
      lastSkipReason: null,
    },
    "a heartbeat that never beat says so instead of going missing",
  )
  assert.equal(detail.json.machine, undefined, "there is no machine to report")
  assert.equal(detail.json.session.machine, undefined)

  const home = path.join(fixture.root, "agents", AGENT)
  const agentFile = JSON.parse(await readFile(path.join(home, "agent.json"), "utf8"))
  assert.equal(agentFile.name, AGENT)
  assert.equal(agentFile.model, "fake-model")
  assert.equal(typeof agentFile.createdAt, "string")
  assert.ok((await stat(path.join(home, "sessions", "main", "events.jsonl"))).isFile())
  const sidecar = JSON.parse(await readFile(path.join(home, "sessions", "main", "ctrl.json"), "utf8"))
  assert.deepEqual(Object.keys(sidecar).sort(), ["createdAt", "cwd"], "v3 remembers a directory, not a machine")
  assert.equal(sidecar.cwd, fixture.workspace)

  assert.deepEqual((await api("GET", "/api/jobs")).json, { jobs: [], focusActors: [] })
  assert.equal((await api("GET", "/api/machines")).status, 404)

  assert.equal((await api("GET", "/api/agents")).status, 200)
})

async function waitForJob(id: string, timeoutMs = 10_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const reply = await api("GET", "/api/jobs")
    assert.equal(reply.status, 200, reply.text)
    const job = (reply.json.jobs as Record<string, any>[]).find((candidate) => candidate.id === id)
    if (job !== undefined && job.state !== "running" && job.code !== null) return job
    if (Date.now() > deadline) throw new Error(`job ${id} never finished: ${JSON.stringify(job)}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

let delegatedJob = ""

test("a worker started for a focus is listed, and a turn reads it with job_status", async () => {
  const started = fixture.running.ctx.jobs.delegate(
    { task: "只读：count the .ts files under src", cwd: fixture.workspace, focusId: "foc-seeded-doing" }, fixture.workspace,
  )
  assert.equal(started.ok, true, started.output)
  const id = started.id as string
  delegatedJob = id
  await waitForJob(id)
  await settle()

  const startSeq = await mark()
  fixture.fake.reset()
  fixture.fake.push({ toolCalls: [{ name: "job_status", arguments: { id, lines: 10 } }] })
  fixture.fake.push({ content: "the worker is counting them" })

  const created = await send("how many .ts files are there?")
  assert.equal(created.status, 202, created.text)
  assert.equal(created.json.accepted, true)
  assert.equal(typeof created.json.seq, "number", "the receipt names the seq the message landed on")
  assert.equal(created.json.deduped, false)

  const snapshot = await settle()
  const events = ownTurn(eventsAfter(snapshot, startSeq))

  const types = events.map((event) => event.type)
  assert.ok(types.includes("user_message"))
  assert.ok(types.includes("tool_call"))
  assert.ok(types.includes("tool_result"))
  assert.equal(types.filter((type) => type === "assistant_message").length, 2)

  const calls = events.filter((event) => event.type === "tool_call") as Extract<SessionEvent, { type: "tool_call" }>[]
  const results = events.filter((event) => event.type === "tool_result") as Extract<SessionEvent, { type: "tool_result" }>[]
  assert.deepEqual(calls.map((event) => event.data.name), ["job_status"])
  assert.deepEqual(results.map((event) => event.data.ok), [true])
  assert.equal(results[0]?.data.callId, calls[0]?.data.callId)

  assert.match(results[0]?.data.output ?? "", /state: exited {2}exit: 0/)

  const listed = await api("GET", "/api/jobs")
  assert.equal(listed.status, 200, listed.text)
  const spawned = (listed.json.jobs as Record<string, any>[]).find((candidate) => candidate.id === id)
  assert.ok(spawned, `the id the turn was handed is a job the panel lists: ${delegatedJob}`)

  const final = events.filter((event) => event.type === "assistant_message").at(-1) as
    | Extract<SessionEvent, { type: "assistant_message" }>
    | undefined
  assert.equal(final?.data.text, "the worker is counting them")

  const jobDir = path.join(fixture.root, "agents", AGENT, "jobs", id)
  const meta = JSON.parse(await readFile(path.join(jobDir, "meta.json"), "utf8"))
  assert.equal(meta.id, id)
  assert.equal(meta.task, "只读：count the .ts files under src")
  assert.equal(meta.cwd, fixture.workspace, "the worker runs in the agent's workspace")
  assert.equal(meta.model, "", "a worker takes the model from the user's own pi, not from ctrl")
  assert.equal(typeof meta.pid, "number")
  assert.ok((await stat(path.join(jobDir, "pi"))).isDirectory())
  assert.ok((await stat(path.join(jobDir, "out.log"))).isFile())

  assert.deepEqual(await readdir(fixture.workspace), [])

  events.forEach((event, index) => {
    if (index === 0) return
    assert.equal(event.seq, (events[index - 1] as SessionEvent).seq + 1, "the log is contiguous")
  })
  assert.ok(snapshot.total >= events.length)

  const pivot = (events[2] as SessionEvent).seq
  const tail = await eventsStream(`?since=${pivot}`)
  assert.ok(tail.total >= events.length)
  assert.equal(tail.since, pivot)
  assert.equal(tail.events[0]?.seq, pivot)
})

test("job_status reports what the worker did, and /api/jobs agrees", async () => {
  const job = await waitForJob(delegatedJob)
  assert.equal(job.state, "exited")
  assert.equal(job.code, 0)
  assert.equal(job.task, "只读：count the .ts files under src")
  assert.equal(typeof job.startedAt, "string")
  assert.ok(job.elapsedMs >= 250, `the worker's runtime is measured (got ${job.elapsedMs})`)

  assert.deepEqual(Object.keys(job).sort(), [
    "branch",
    "code",
    "elapsedMs",
    "focusId",
    "id", "lastLine",
    "model",
    "output",
    "queuedMs",
    "role",
    "startedAt",
    "state",
    "task",
    "tokens",
  ])
  assert.equal(typeof job.focusId, "string", "a dispatch from the chat names the ticket it rides")
  const panel = await api("GET", "/api/focus?all=1")
  assert.equal(panel.status, 200, panel.text)
  const ticket = (panel.json.items as Array<Record<string, any>>).find((entry) => entry.id === job.focusId)
  assert.ok(ticket !== undefined, `the ticket the job rides is on the panel: ${job.focusId}`)
  assert.equal(ticket.source, "agent", "the dispatch rides the ticket that was already on the panel")
  assert.equal(panel.json.items.length, 1, "one dispatch, one ticket: the board carries nothing else")
  assert.deepEqual((ticket.jobs as Array<Record<string, any>>).map((entry) => entry.id), [delegatedJob])
  assert.match(String(job.output), /found 42 files/, "the summary carries the tail of the worker's log")

  const log = await readFile(path.join(fixture.root, "agents", AGENT, "jobs", delegatedJob, "out.log"), "utf8")
  assert.match(log, /args: --provider any-endpoint --mode rpc --session-dir/)

  const startSeq = await mark()
  fixture.fake.reset()
  fixture.fake.push({ toolCalls: [{ name: "job_status", arguments: { id: delegatedJob, lines: 10 } }] })
  fixture.fake.push({ content: "the worker found 42 files" })

  assert.equal((await send("what did the worker say?")).status, 202)
  const snapshot = await settle()
  const turn = ownTurn(eventsAfter(snapshot, startSeq))
  const calls = turn.filter((event) => event.type === "tool_call") as Extract<SessionEvent, { type: "tool_call" }>[]

  assert.deepEqual(calls.map((event) => event.data.name), ["job_status"])
  const results = turn.filter((event) => event.type === "tool_result") as Extract<SessionEvent, { type: "tool_result" }>[]
  const output = results.at(-1)?.data.output ?? ""
  assert.ok(output.includes(`job ${delegatedJob}`), output)
  assert.match(output, /state: exited {2}exit: 0/)
  assert.match(output, /found 42 files/)
  assert.match(output, /done/)
})

test("tail and before page through one log without losing it", async () => {
  const whole = await eventsStream("?since=0")
  const total = whole.total
  assert.ok(total > 3, `expected some history, got ${total}`)

  const lastTwo = await eventsStream("?tail=2")
  assert.deepEqual(lastTwo.events.map((event) => event.seq), [total - 2, total - 1])
  assert.equal(lastTwo.since, total - 2)

  const earlier = await eventsStream(`?before=${lastTwo.since}&tail=2`)
  assert.deepEqual(earlier.events.map((event) => event.seq), [Math.max(0, total - 4), Math.max(0, total - 3)])
  assert.equal(earlier.total, total)

  const collected: number[] = []
  let before: number | undefined = total
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await eventsStream(`?before=${before}&tail=2`)
    collected.unshift(...page.events.map((event) => event.seq))
    if (page.since === 0) break
    before = page.since
  }
  assert.deepEqual(collected, whole.events.map((event) => event.seq))
})

test("a second message while one turn is running is queued instead of refused", async () => {
  fixture.fake.reset()
  fixture.fake.push({ content: "slow answer", delayMs: 400 })
  fixture.fake.push({ content: "the answer to both" })

  const first = await send("slow")
  assert.equal(first.status, 202)

  const second = await send("me too")
  assert.equal(second.status, 202, second.text)
  assert.ok(second.json.seq > first.json.seq, "the queued message is written behind the running one")

  const snapshot = await settle()
  assert.equal(snapshot.turn.running, false)
  assert.equal(snapshot.turn.error, undefined, "a queued message is not an error")

  const texts = (snapshot.events.filter((event) => event.type === "user_message") as Extract<SessionEvent, { type: "user_message" }>[])
    .map((event) => event.data.text)
    .filter((text) => !text.startsWith("[ctrl]"))
  assert.deepEqual(texts.slice(-2), ["slow", "me too"], "both messages keep exactly one log row and both are consumed")
})

test("abort stops the turn and says so in the log", async () => {
  fixture.fake.reset()

  fixture.fake.push({ content: "never arrives", delayMs: 10_000 })

  const started = await send("hang")
  assert.equal(started.status, 202)

  const begun = Date.now()
  const aborted = await api("POST", "/api/agent/abort")
  assert.equal(aborted.status, 200)
  assert.equal(aborted.json.aborted, true)

  const snapshot = await settle(4000)
  assert.ok(Date.now() - begun < 4000, "abort must not wait for the model")
  assert.equal(snapshot.turn.aborted, true)
  assert.equal(snapshot.turn.error, undefined, "an abort is not an error")

  const errors = (snapshot.events.filter((event) => event.type === "error") as Extract<
    SessionEvent,
    { type: "error" }
  >[]).map((event) => event.data)
  const note = errors.find((data) => data.message === "turn aborted by the user")
  assert.ok(note, `expected an abort note, got ${JSON.stringify(errors)}`)
  assert.equal(note.fatal, false)

  const again = await api("POST", "/api/agent/abort")
  assert.equal(again.status, 200)
  assert.equal(again.json.aborted, false)

  fixture.fake.reset()
  fixture.fake.push({ content: "back in business" })
  const resumed = await send("again")
  assert.equal(resumed.status, 202)
  const after = await settle()
  assert.equal(after.turn.aborted, undefined)
  assert.equal(after.turn.error, undefined)
})

test("an aborted turn does not leave a fatal error behind", async () => {
  fixture.fake.reset()

  fixture.fake.push({ content: "never arrives", delayMs: 10_000 })
  assert.equal((await send("hang again")).status, 202)

  const before = await mark()
  assert.equal((await api("POST", "/api/agent/abort")).json.aborted, true)
  const snapshot = await settle(4000)

  const fresh = eventsAfter(snapshot, before)
  const fatal = fresh.filter((event) => event.type === "error" && event.data.fatal === true)
  assert.deepEqual(
    fatal,
    [],
    `a stopped turn must not look like a failure: ${JSON.stringify(fresh.filter((event) => event.type === "error"))}`,
  )
  assert.equal(snapshot.turn.error, undefined, "the snapshot carries no error for an abort")
})

test("/api/search finds older turns through the SQLite mirror", async () => {

  fixture.fake.reset()
  fixture.fake.push({ content: "统计完了，一共 12 个文件" })
  assert.equal((await send("帮我统计 .ts 文件的数量")).status, 202)
  await settle()

  const english = await api("GET", "/api/search?q=counting")
  assert.equal(english.status, 200, english.text)
  assert.equal(english.json.query, "counting")
  assert.equal(english.json.count, english.json.hits.length, "count is the number of hits")
  assert.ok(english.json.count >= 1, `expected a hit, got ${english.text}`)

  const hit = english.json.hits[0]
  assert.deepEqual(Object.keys(hit).sort(), ["body", "score", "seq", "ts", "type"])
  assert.equal(typeof hit.seq, "number")
  assert.match(hit.ts, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(hit.type, "assistant_message")
  assert.match(hit.body, /counting/, "the snippet carries the match")
  assert.ok(hit.score <= 0, "bm25 orders by score ascending")

  const trigram = await api("GET", `/api/search?q=${encodeURIComponent("统计完了")}`)
  assert.equal(trigram.status, 200, trigram.text)
  assert.ok(trigram.json.count >= 1, trigram.text)

  const substring = await api("GET", `/api/search?q=${encodeURIComponent("文件")}`)
  assert.equal(substring.status, 200, substring.text)
  assert.ok(substring.json.count >= 1, substring.text)
  for (const found of substring.json.hits as Array<{ body: string }>) {
    assert.ok(found.body.includes("文件"), "a snippet always contains what was searched for")
  }

  const punctuation = await api("GET", `/api/search?q=${encodeURIComponent("hw-")}`)
  assert.equal(punctuation.status, 200, punctuation.text)
  assert.equal(punctuation.json.count, 0, "nothing in this narrative mentions hw-")

  const page = await api("GET", `/api/search?q=${encodeURIComponent("统计完了")}&limit=1`)
  assert.equal(page.status, 200, page.text)
  assert.equal(page.json.hits.length, 1)
  const older = await api(
    "GET",
    `/api/search?q=${encodeURIComponent("统计完了")}&limit=1&before=${page.json.hits[0].seq}`,
  )
  assert.equal(older.status, 200, older.text)
  assert.ok((older.json.hits as Array<{ seq: number }>).every((row) => row.seq < page.json.hits[0].seq))

  assert.ok((await stat(path.join(fixture.root, "agents", AGENT, "memory.db"))).isFile())

  assert.equal((await api("GET", "/api/search?q=")).status, 400)
  assert.equal((await api("GET", "/api/search?q=%20%20")).status, 400)
  assert.equal((await api("POST", "/api/search?q=x")).status, 405)
})

const PANEL_FOCUS_KEYS = [
  "accept", "asking", "attempts", "backedOff", "blockedBy", "children", "dispatchedToday", "id", "jobs",
  "originSeqs", "parent", "proposals", "ready", "seq", "source", "state", "text", "title",
  "unread", "updatedAt", "whyNotDispatchable",
].sort()

test("focus and memories are the panel's two surfaces (MEMORY.md §10.1)", async () => {

  const created = await api("POST", "/api/focus", { text: "实现 M4 面板", title: "实现 M4 面板", accept: "三块数据都从 /api 能读到" })
  assert.equal(created.status, 200, created.text)
  const focusId = created.json.item.id as string
  assert.deepEqual(Object.keys(created.json.item).sort(), PANEL_FOCUS_KEYS)
  assert.equal(created.json.item.attempts, 0, "a fresh focus has spent no automatic attempt today")
  assert.equal(created.json.item.dispatchedToday, 0)
  assert.equal(created.json.item.backedOff, false)
  assert.deepEqual(created.json.item.jobs, [])
  assert.deepEqual(created.json.item.proposals, [])
  assert.equal(created.json.item.ready, true)
  assert.deepEqual(created.json.item.blockedBy, [])
  assert.equal(created.json.item.state, "open")
  assert.equal(created.json.item.seq, null)
  assert.equal(created.json.item.accept, "三块数据都从 /api 能读到")
  assert.equal(created.json.item.evidence, undefined, "no evidence yet")
  assert.equal(created.json.item.why, undefined, "nothing is blocked")
  assert.equal(created.json.item.reason, undefined, "nothing was dropped")

  const moved = await api("POST", "/api/focus", { id: focusId, state: "doing", evidence: ["npm test"] })
  assert.equal(moved.status, 200, moved.text)
  assert.equal(moved.json.item.state, "doing")
  assert.equal(moved.json.item.text, "实现 M4 面板")
  assert.deepEqual(moved.json.item.evidence, ["npm test"])
  assert.equal(moved.json.item.accept, "三块数据都从 /api 能读到")
  assert.deepEqual(Object.keys(moved.json.item).sort(), PANEL_FOCUS_KEYS.filter((key) => key !== "evidence").concat(["evidence"]).sort())
  assert.equal(moved.json.item.why, undefined, "moving to doing does not invent a why")
  assert.equal(moved.json.item.reason, undefined, "moving to doing does not invent a reason")

  const blockedFocus = await api("POST", "/api/focus", {
    text: "面板阻塞项", title: "面板阻塞项",
    state: "blocked",
    why: "等接口联调",
    blocked_by: [{ kind: "user", note: "等接口联调" }],
  })
  assert.equal(blockedFocus.status, 200, blockedFocus.text)
  assert.equal(blockedFocus.json.item.why, "等接口联调")
  assert.equal(blockedFocus.json.item.ready, false)
  assert.deepEqual(blockedFocus.json.item.blockedBy, [
    { kind: "user", id: "等接口联调", met: false, detail: "等接口联调" },
  ])
  assert.equal(blockedFocus.json.item.accept, undefined)
  assert.equal(blockedFocus.json.item.evidence, undefined)

  const droppedFocus = await api("POST", "/api/focus", { text: "面板放弃项", title: "面板放弃项", state: "dropped", reason: "第一版不做图表" })
  assert.equal(droppedFocus.status, 200, droppedFocus.text)
  assert.equal(droppedFocus.json.item.reason, "第一版不做图表")
  assert.equal(droppedFocus.json.item.why, undefined)

  const listed = await api("GET", "/api/focus")
  assert.equal(listed.status, 200, listed.text)
  const panelRows = listed.json.items as Array<Record<string, any>>
  const panelRow = panelRows.find((item) => item.id === focusId)
  assert.equal(panelRow?.state, "doing", "the item is in the panel")
  assert.equal(panelRow?.text, "实现 M4 面板")
  assert.deepEqual(panelRow?.evidence, ["npm test"])
  assert.equal(panelRow?.accept, "三块数据都从 /api 能读到")
  assert.equal(panelRows.some((item) => item.id === blockedFocus.json.item.id), true, "a blocked item is on the same panel")
  assert.equal(panelRows.some((item) => item.id === droppedFocus.json.item.id), false, "a dropped item leaves the panel, like a done one")

  assert.equal((await api("POST", "/api/focus", {})).status, 400, "text or id is required")
  assert.equal((await api("POST", "/api/focus", { text: "x", state: "nonsense" })).status, 400)
  const noAccept = await api("POST", "/api/focus", { text: "没有验收的项", title: "没有验收的项" })
  assert.equal(noAccept.status, 200, noAccept.text)
  assert.equal(noAccept.json.item.accept, PANEL_FOCUS_ACCEPT, "the panel names how an untyped-accept item lands")
  assert.equal(noAccept.json.item.text, "没有验收的项")
  assert.equal(noAccept.json.item.state, "open")
  const withoutAccept = await api("POST", "/api/focus", { text: "没有验收的项", title: "没有验收的项", accept: "" })
  assert.equal(withoutAccept.status, 400, "an empty accept is still a client mistake")
  assert.equal(withoutAccept.json.code, "missing-field")

  const memory = await api("POST", "/api/memories", {
    text: "面板用 focus 和 memories 两块数据",
    kind: "decision",
    tags: ["m4"],
    importance: 0.7,
  })
  assert.equal(memory.status, 201, memory.text)
  const memoryId = memory.json.memory.id as string
  assert.equal(memory.json.memory.kind, "decision")
  assert.deepEqual(memory.json.memory.tags, ["m4"])
  assert.equal(memory.json.memory.importance, 0.7)

  const found = await api("GET", `/api/memories?query=${encodeURIComponent("面板")}`)
  assert.equal(found.status, 200, found.text)
  assert.equal(found.json.count, found.json.memories.length)
  assert.ok((found.json.memories as Array<Record<string, any>>).some((row) => row.id === memoryId))

  const duplicate = await api("POST", "/api/memories", { text: "  面板用 focus 和 memories 两块数据。 " })
  assert.equal(duplicate.status, 201, duplicate.text)
  assert.equal(duplicate.json.memory.id, memoryId, "same memory, same id")

  assert.equal((await api("POST", "/api/memories", { text: "  " })).status, 400)
  assert.equal((await api("POST", "/api/memories", { text: "x", kind: "nonsense" })).status, 400)

  assert.equal(memory.json.memory.state, "raw", "a new memory starts unprocessed")
  assert.equal(memory.json.memory.pinned, false)

  const rawOnly = await api("GET", "/api/memories?state=raw")
  assert.equal(rawOnly.status, 200, rawOnly.text)
  assert.ok((rawOnly.json.memories as Array<Record<string, any>>).some((row) => row.id === memoryId))
  const liveOnly = await api("GET", "/api/memories?state=live")
  assert.equal(liveOnly.status, 200, liveOnly.text)
  assert.equal(liveOnly.json.count, 0, "nothing is live yet")

  const pinned = await api("PATCH", `/api/memories/${memoryId}`, { pinned: true })
  assert.equal(pinned.status, 200, pinned.text)
  assert.equal(pinned.json.memory.pinned, true)
  assert.equal(pinned.json.memory.id, memoryId)
  const pinnedRead = await api("GET", "/api/memories?state=raw")
  const pinnedRow = (pinnedRead.json.memories as Array<Record<string, any>>).find((row) => row.id === memoryId)
  assert.equal(pinnedRow?.pinned, true, "the pin survives the round trip")
  assert.equal((await api("PATCH", `/api/memories/${memoryId}`, { pinned: "yes" })).status, 400)
  assert.equal((await api("PATCH", "/api/memories/nope", { pinned: true })).status, 404)
  assert.equal((await api("PUT", `/api/memories/${memoryId}`, { pinned: true })).status, 405)

  const detail = await api("GET", "/api/agent")
  assert.equal(detail.status, 200, detail.text)
  assert.equal(typeof detail.json.memory.memories, "number")
  assert.ok(detail.json.memory.memories >= 1, JSON.stringify(detail.json.memory))
  assert.ok(detail.json.memory.focusOpen >= 2)
  assert.deepEqual(Object.keys(detail.json.memory).sort(), ["focusOpen", "memories"], "the memory block names its keys")
  assert.equal(detail.json.context.windowStart, 0, "nothing has been compacted yet")
  assert.ok(detail.json.context.chars > 0, "the log costs characters")

  const closed = await api("DELETE", `/api/focus/${focusId}`)
  assert.equal(closed.status, 200, closed.text)
  assert.equal(closed.json.item.state, "done")
  assert.ok(!(await api("GET", "/api/focus")).json.items.some((item: { id: string }) => item.id === focusId))
  assert.equal((await api("GET", "/api/focus?all=1")).json.items.some((item: { id: string }) => item.id === focusId), true)
  assert.equal((await api("DELETE", "/api/focus/nope")).status, 404)

  const deleted = await api("DELETE", `/api/memories/${memoryId}`)
  assert.equal(deleted.status, 200, deleted.text)
  assert.deepEqual(
    deleted.json,
    { deleted: memoryId, removed: false, state: "deleted" },
    "a hand delete leaves a tombstone instead of dropping the row, and the reply says what it did",
  )
  assert.ok(!(await api("GET", "/api/memories")).json.memories.some((row: { id: string }) => row.id === memoryId))
  const tombstones = (await api("GET", "/api/memories?state=deleted")).json.memories as Array<Record<string, any>>
  assert.equal(tombstones.some((row) => row.id === memoryId), true, "the row is a tombstone the panel offers to roll back")
  const purged = await api("DELETE", `/api/memories/${memoryId}/purge`)
  assert.equal(purged.status, 200, purged.text)
  assert.deepEqual(purged.json, { purged: memoryId, removed: true }, "purging a tombstone is the one physical delete left")
  assert.equal(
    (await api("GET", "/api/memories?all=1&state=deleted")).json.memories.some((row: { id: string }) => row.id === memoryId),
    false,
    "after the purge the tombstone is gone for good",
  )
  assert.equal((await api("DELETE", `/api/memories/${memoryId}`)).status, 404, "a delete on a purged row finds nothing")
  assert.equal((await api("DELETE", `/api/memories/nope/purge`)).status, 404, "a purge of an unknown row finds nothing")
  assert.equal((await api("GET", "/api/memories?state=nonsense")).status, 400)
  assert.equal((await api("DELETE", "/api/memories/nope")).status, 404)

  assert.equal((await api("DELETE", "/api/memories")).status, 405)
  assert.equal((await api("GET", "/api/dreams")).status, 404)
  assert.equal((await api("POST", "/api/dream")).status, 404)
  assert.equal((await api("GET", "/api/focus/x/y")).status, 404)
})

test("a turn injects no memory block any more, while remember still writes a raw row", async () => {

  const startSeq = await mark()
  fixture.fake.reset()
  fixture.fake.push({ content: "记住了" })
  assert.equal((await send("记住：控制台端口是 7333")).status, 202)
  const plain = await settle()
  assert.equal(
    ownTurn(eventsAfter(plain, startSeq)).some((event) => event.type === "memory_recall"),
    false,
    "no per-turn recall block is produced",
  )
  const first = fixture.fake.bodies.at(-1)
  assert.ok(first, "the fake model saw the request")
  const system = first.messages.find((message) => message.role === "system")?.content ?? ""
  assert.doesNotMatch(system, /Recalled memory:/)
  const userTexts = first.messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
  assert.doesNotMatch(userTexts.join("\n"), /Recalled memory:/)

  fixture.fake.reset()
  fixture.fake.push({
    content: "",
    toolCalls: [{ name: "remember", arguments: { kind: "fact", text: "控制台端口是 7333" } }],
  })
  fixture.fake.push({ content: "写下了" })
  assert.equal((await send("把端口记下来")).status, 202)
  const written = await settle()
  const writes = ownTurn(eventsAfter(written, startSeq)).filter((event) => event.type === "memory_write")
  assert.equal(writes.length, 1, "the remember tool still appends one memory_write event")
  const stored = await api("GET", "/api/memories?state=raw")
  assert.ok(
    (stored.json.memories as Array<Record<string, any>>).some((row) => row.text.includes("7333")),
    stored.text,
  )
})

function toolResults(snapshot: Stream, from: number, name: string): Extract<SessionEvent, { type: "tool_result" }>[] {
  return ownTurn(eventsAfter(snapshot, from)).filter(
    (event): event is Extract<SessionEvent, { type: "tool_result" }> => event.type === "tool_result" && event.data.name === name,
  )
}

test("the model can call recall, and the library answers as a tool result", async () => {
  const startSeq = await mark()
  fixture.fake.reset()
  fixture.fake.push({ toolCalls: [{ name: "recall", arguments: { mode: "ls" } }] })
  fixture.fake.push({ content: "看过了" })
  assert.equal((await send("记忆库里都有什么")).status, 202)
  const listed = await settle()
  const listedResult = toolResults(listed, startSeq, "recall").at(-1)
  assert.ok(listedResult !== undefined, "the recall tool must produce a tool_result event")
  assert.equal(listedResult.data.ok, true)
  const listedOutput = String(listedResult.data.output)
  assert.match(listedOutput, /^counts: all \d+ · raw \d+/)
  assert.equal(listedOutput.includes("recall is unavailable"), false, "the tool reaches the real library")

  const body = fixture.fake.bodies.at(-1) as { messages: Array<{ role: string; content: unknown }> } | undefined
  const messages = body?.messages ?? []
  const textOfContent = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content))
  assert.ok(
    messages.filter((message) => message.role === "tool").some((message) => textOfContent(message.content) === listedOutput),
    "the answer arrives as a tool message, word for word",
  )
  assert.equal(
    messages.filter((message) => message.role === "user").some((message) => textOfContent(message.content).includes("counts:")),
    false,
    "the answer is never pasted into the user prompt",
  )
})

test("a remembered row comes back through recall grep, never pasted into the prompt", async () => {
  const startSeq = await mark()
  fixture.fake.reset()
  fixture.fake.push({
    toolCalls: [{ name: "remember", arguments: { kind: "lesson", text: "灰发部署只在夜间窗口，白天不切流量" } }],
  })
  fixture.fake.push({
    toolCalls: [{ name: "recall", arguments: { mode: "grep", pattern: "灰发 部署" } }],
  })
  fixture.fake.push({ content: "记住了，也翻到了" })
  assert.equal((await send("把灰发的事记下来，然后回忆一遍")).status, 202)
  const grepped = await settle()
  const greppedResult = toolResults(grepped, startSeq, "recall").at(-1)
  assert.ok(greppedResult !== undefined, "the second recall call must reach the real tool")
  assert.equal(greppedResult.data.ok, true)
  const greppedOutput = String(greppedResult.data.output)
  const stored = await api("GET", "/api/memories?state=raw")
  const row = (stored.json.memories as Array<{ id: string; text: string }>).find((entry) => entry.text.includes("灰发部署"))
  assert.ok(row !== undefined, stored.text)
  assert.match(greppedOutput, /^mode like · states raw\+live · rows 1 for /)
  assert.ok(greppedOutput.includes(row.id), greppedOutput)

  const body = fixture.fake.bodies.at(-1) as { messages: Array<{ role: string; content: unknown }> } | undefined
  const messages = body?.messages ?? []
  const textOfContent = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content))
  assert.ok(
    messages.filter((message) => message.role === "tool").map((message) => textOfContent(message.content)).includes(greppedOutput),
    "the answer rides back as a tool message, word for word",
  )
  assert.equal(
    messages.filter((message) => message.role === "user").some((message) => textOfContent(message.content).includes(row.id)),
    false,
    "the answer is never pasted into the user prompt",
  )

  const readStart = await mark()
  fixture.fake.reset()
  fixture.fake.push({ toolCalls: [{ name: "recall", arguments: { mode: "read", ids: [row.id] } }] })
  fixture.fake.push({ content: "连出处一起看了" })
  assert.equal((await send("把那条记忆和它的出处一起读出来")).status, 202)
  const readBack = await settle()
  const readResult = toolResults(readBack, readStart, "recall").at(-1)
  assert.ok(readResult !== undefined, "the read call must reach the real tool")
  assert.match(String(readResult.data.output), /source seq \d+\.\.\d+/u, String(readResult.data.output))
})

function systemTextOf(body: { messages: Array<{ role: string; content: unknown }> } | undefined): string {
  const system = body?.messages.find((message) => message.role === "system")
  return typeof system?.content === "string" ? system.content : ""
}

function lastUserTextOf(body: { messages: Array<{ role: string; content: unknown }> } | undefined): string {
  const users = (body?.messages ?? []).filter((message) => message.role === "user")
  const content = users.at(-1)?.content
  if (typeof content === "string") return content
  const parts = Array.isArray(content) ? content : []
  return parts.map((part) => String((part as { text?: string }).text ?? "")).join("")
}

test("the focus rides on the current turn while the system prompt holds its bytes", async () => {
  fixture.fake.reset()
  fixture.fake.push({ content: "第一轮收到" })
  assert.equal((await send("第一轮：现在手上的事是什么")).status, 202)
  await settle()
  const first = fixture.fake.bodies.at(-1)
  const firstSystem = systemTextOf(first)
  assert.ok(firstSystem !== "", "the fake model saw a system prompt")
  assert.doesNotMatch(firstSystem, /以下是你当前的 focus 列表/, "the focus must stay out of the cached prefix")
  assert.doesNotMatch(firstSystem, /# Focus/)

  const created = await api("POST", "/api/focus", { text: "让 system prompt 字节稳定", title: "让 system prompt 字节稳定", accept: "两轮 system 完全相同" })
  assert.equal(created.status, 200, created.text)
  const focusId = created.json.item.id as string

  fixture.fake.push({ content: "第二轮收到" })
  assert.equal((await send("第二轮：focus 变了吗")).status, 202)
  await settle()
  const second = fixture.fake.bodies.at(-1)
  assert.equal(systemTextOf(second), firstSystem, "the system prompt must not move when the focus does")
  const current = lastUserTextOf(second)
  assert.match(current, /第二轮：focus 变了吗/)
  assert.ok(current.includes(focusId), `the new focus must close the current turn: ${current}`)
  assert.ok(current.indexOf("第二轮：focus 变了吗") < current.indexOf(focusId), "the question comes first")
  const earlier = (second?.messages ?? []).filter((message) => message.role === "user").slice(0, -1).map((message) => String(message.content)).join("\n")
  assert.equal(earlier.includes(focusId), false, "the older turns replay without the newer focus")
  assert.deepEqual((second?.messages ?? []).slice(0, first?.messages.length ?? 0), first?.messages ?? [], "frozen turn prefix stays byte-identical")

  await writeFile(
    path.join(fixture.root, "agents", AGENT, "profile.md"),
    "# Profile\n- 用户改口说英文了\n",
    "utf8",
  )
  fixture.fake.push({ content: "第三轮收到" })
  assert.equal((await send("第三轮：档案重写了吗")).status, 202)
  await settle()
  const third = fixture.fake.bodies.at(-1)
  assert.equal(systemTextOf(third), firstSystem, "a rewritten profile must not move the cached prefix")
  const afterRewrite = lastUserTextOf(third)
  assert.match(afterRewrite, /用户改口说英文了/, "the rewritten profile rides on the current turn")
  assert.ok(afterRewrite.indexOf("第三轮：档案重写了吗") < afterRewrite.indexOf("用户改口说英文了"))
})

test("restarting ctrl finds the same log, memory, workspace and jobs", async () => {
  const beforeRestart = await eventsStream("?since=0")
  const lastSeq = beforeRestart.events.at(-1)?.seq
  assert.equal(typeof lastSeq, "number")

  await fixture.running.close()
  fixture.running = await startCtrl({
    baseUrl: fixture.fake.url,
    root: fixture.root,
    workspace: fixture.workspace,
    piBin: fixture.piBin,
  })

  const restarted = await settle()
  const detail = await api("GET", "/api/agent")
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.agent, AGENT)
  assert.ok(
    detail.json.session.eventCount >= beforeRestart.total,
    "the log survived, and the boot sweep may have appended a wake that never landed",
  )
  assert.equal(detail.json.session.model, "fake-model", "the model is the one the log recorded")
  assert.equal(detail.json.session.cwd, fixture.workspace, "the workspace is remembered in ctrl.json")
  assert.deepEqual(detail.json.resumePoint, { kind: "clean" })
  assert.equal(detail.json.turn.running, false, "a restart is not a running turn")

  const jobs = await api("GET", "/api/jobs")
  assert.equal(jobs.status, 200, jobs.text)
  const job = (jobs.json.jobs as Record<string, any>[]).find((candidate) => candidate.id === delegatedJob)
  assert.ok(job, "the job directory survived the restart")
  assert.equal(job.state, "exited")
  assert.equal(job.code, 0)

  fixture.fake.reset()
  fixture.fake.push({ content: "still here" })
  assert.equal((await send("are you there?")).status, 202)
  const snapshot = await settle()
  assert.ok(snapshot.total > beforeRestart.total)
  const last = snapshot.events.at(-1) as Extract<SessionEvent, { type: "assistant_message" }> | undefined
  assert.equal(last?.type, "assistant_message")
  assert.equal(last?.data.text, "still here")
  snapshot.events.forEach((event, index) => assert.equal(event.seq, index))

  const memories = await api("GET", "/api/memories")
  assert.equal(memories.status, 200, memories.text)

  const search = await api("GET", "/api/search?q=counting")
  assert.equal(search.status, 200, search.text)
  assert.ok(search.json.count >= 1, "the mirror outlives the process")
  const stillHere = await api("GET", `/api/search?q=${encodeURIComponent("still here")}`)
  assert.equal(stillHere.status, 200, stillHere.text)
  assert.ok(stillHere.json.count >= 1, "the turn after the restart is indexed too")
})

test("a worker that outlives its turn leaves one focus notice, not a wake turn (B)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-e2e-wake-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-e2e-wake-work-"))
  const binDir = await mkdtemp(path.join(tmpdir(), "ctrl-e2e-wake-bin-"))
  const piBin = path.join(binDir, "pi")
  await writeFile(piBin, "#!/bin/sh\nsleep 1.2\nprintf 'late result\\n'\nprintf 'FOCUS_OUTCOME: done — late result\\n'\nexit 0\n", { mode: 0o755 })
  const isolated = await startCtrl({ baseUrl: fixture.fake.url, root, workspace, piBin })
  const stream = async (query = "?since=0"): Promise<Stream> => {
    const reply = await request(isolated.port, "GET", `/api/agent/events${query}`)
    assert.equal(reply.status, 200, reply.text)
    return reply.json as Stream
  }
  const noticesIn = (snapshot: Stream): Extract<SessionEvent, { type: "focus_notice" }>[] =>
    snapshot.events.filter((event): event is Extract<SessionEvent, { type: "focus_notice" }> => event.type === "focus_notice")
  const until = async (done: (snapshot: Stream) => boolean, label: string): Promise<Stream> => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const snapshot = await stream()
      if (done(snapshot)) return snapshot
      if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(snapshot.events.map((event) => event.type))}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  try {
    fixture.fake.reset()
    const started = isolated.ctx.jobs.delegate({ task: "只读：count slowly", cwd: workspace, focusId: "foc-seeded-doing" }, workspace)
    assert.equal(started.ok, true, started.output)
    fixture.fake.push({ content: "the worker is counting" })
    const sent = await request(isolated.port, "POST", "/api/agent/messages", { text: "count the files, slowly" })
    assert.equal(sent.status, 202, sent.text)
    const snapshot = await until((current) => noticesIn(current).length > 0 && !current.turn.running, "no focus_notice row")
    const notices = noticesIn(snapshot)
    assert.equal(notices.length, 1, "one worker exit writes exactly one notice")
    const notice = notices[0] as Extract<SessionEvent, { type: "focus_notice" }>
    const jobId = String(notice.data.jobId)
    assert.match(jobId, /^\d{8}T\d{6}Z-[a-z0-9]{6}$/u, "the notice carries the job id")
    assert.equal(notice.data.kind, "review", "a clean exit is announced as review until its accept checks pass")
    const jobRows = snapshot.events.filter((event) => event.type === "user_message" && String(event.data.text).includes(jobId))
    assert.deepEqual(jobRows, [], "the exit writes no job-tagged user message, so nothing was woken")
    assert.equal(fixture.fake.bodies.length, 1, "the exit asked the model for no extra reply")
    const conversation = await stream("?view=conversation")
    assert.equal(
      conversation.events.some((event) => event.type === "user_message" && String(event.data.text).includes(jobId)),
      false,
      "the conversation view carries no job-tagged user message",
    )
    assert.ok(conversation.events.some((event) => event.type === "focus_notice" && event.seq === notice.seq), "the notice is what the human reads next")
    const cards = await request(isolated.port, "GET", "/api/agent/events?view=cards")
    assert.equal(cards.status, 200, cards.text)
    const card = (cards.json.cards as Array<Record<string, any>>).find((entry) => entry.kind === "focus_notice")
    assert.equal(card?.seq, notice.seq, "the cards view projects the notice row")
    assert.equal(card?.jobId, jobId)
    const jobs = await request(isolated.port, "GET", "/api/jobs")
    const job = (jobs.json.jobs as Record<string, any>[]).find((candidate) => candidate.id === jobId)
    assert.equal(job?.state, "exited", "the notice is about a worker that really finished")
    assert.equal(notice.data.focusId, job?.focusId, "the notice names the ticket the job rode")
    assert.match(String(job?.output ?? ""), /late result/)
    fixture.fake.reset()
    fixture.fake.push({ content: "worker 的结果已经在上下文里了" })
    const asked = await request(isolated.port, "POST", "/api/agent/messages", { text: "worker 说完什么了？" })
    assert.equal(asked.status, 202, asked.text)
    await until(
      (current) => !current.turn.running && current.events.some((event) => event.type === "assistant_message" && event.data.text === "worker 的结果已经在上下文里了"),
      "the follow-up question never got its answer",
    )
    const context = (fixture.fake.bodies.at(-1)?.messages ?? []).map((message) => String(message.content)).join("\n")
    assert.ok(context.includes(`job ${jobId}`), "the next question is answered with the notice already in the transcript")
  } finally {
    await isolated.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(binDir)
  }
})

test("a model failure is logged once, by the engine, not twice", async () => {

  const dead = await startFakeLlm()
  const deadUrl = dead.url
  await dead.close()

  const isolated = await startFixture(deadUrl)
  try {
    const started = await request(isolated.running.port, "POST", "/api/agent/messages", { text: "hello?" })
    assert.equal(started.status, 202)

    let snapshot: Stream | undefined
    const deadline = Date.now() + 15_000
    for (;;) {
      const reply = await request(isolated.running.port, "GET", "/api/agent/events?since=0")
      assert.equal(reply.status, 200, reply.text)
      snapshot = reply.json as Stream
      if (!snapshot.turn.running) break
      if (Date.now() > deadline) throw new Error("the failing turn never settled")
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    const errors = (snapshot?.events ?? []).filter((event) => event.type === "error") as Extract<
      SessionEvent,
      { type: "error" }
    >[]
    assert.equal(errors.length, 1, `the engine logs the failure exactly once, got ${errors.length}`)
    assert.equal(errors[0]?.data.fatal, true)
    assert.match(errors[0]?.data.message ?? "", /LLM request failed/)

    assert.equal(snapshot?.turn.error, undefined)
  } finally {
    await isolated.running.close()
    await rmTree(isolated.root)
    await rmTree(isolated.workspace)
  }
})

test("the sessions API is gone, and the roster that replaced it names agent homes, not sessions", async () => {

  assert.equal((await api("GET", "/api/sessions")).status, 404)
  assert.equal((await api("POST", "/api/sessions", { cwd: fixture.workspace })).status, 404)
  assert.equal((await api("GET", "/api/sessions/main")).status, 404)
  assert.equal((await api("GET", "/api/sessions/main/events?since=0")).status, 404)
  assert.equal((await api("POST", "/api/sessions/main/messages", { text: "hi" })).status, 404)
  assert.equal((await api("GET", "/api/agents")).status, 200)

  assert.equal((await api("GET", "/api/agent/events/extra")).status, 404)
  assert.equal((await api("GET", "/api/agent/nope")).status, 404)
  assert.equal((await api("GET", "/api/agent/../sessions")).status, 404)
})

test("a request body over the limit is refused before it is parsed", async () => {
  const reply = await api("POST", "/api/agent/messages", { text: "x".repeat(1_100_000) })
  assert.equal(reply.status, 413, reply.text)
})

test("an empty message is refused, and there is no machine to describe", async () => {
  const empty = await api("POST", "/api/agent/messages", { text: "   " })
  assert.equal(empty.status, 400, empty.text)

  assert.equal((await api("GET", "/api/machines")).status, 404)

  assert.equal((await api("POST", "/api/jobs", {})).status, 405)
})

test("the page is served, and only from the public directory", async () => {
  const index = await api("GET", "/")

  assert.ok(index.status === 200 || index.status === 404, `unexpected ${index.status}`)
  if (index.status === 200) assert.match(String(index.headers["content-type"]), /text\/html/)

  const script = await api("GET", "/app.js")
  assert.ok(script.status === 200 || script.status === 404)
  if (script.status === 200) assert.match(String(script.headers["content-type"]), /javascript/)

  assert.equal((await api("GET", "/no-such-file.js")).status, 404)

  const escape = await api("GET", "/%2e%2e/package.json")
  assert.ok(escape.status === 403 || escape.status === 404, `traversal must not be served (got ${escape.status})`)
  assert.ok(!escape.text.includes("\"name\": \"pi-ctrl\""))

  assert.equal((await api("GET", "/api/nope")).status, 404)
})

test("a screenshot travels as a marker in the log and as content parts on the wire", async () => {
  const uploaded = await uploadImage(PNG_1X1, "image/png")
  assert.equal(uploaded.status, 200, uploaded.text)
  const file = String(uploaded.json.path)
  assert.ok(file.startsWith(path.join(fixture.root, "agents", AGENT, "media")))

  fixture.fake.reset()
  fixture.fake.push({ content: "这是一张 1x1 的白色 PNG" })

  const sent = await send(`这是什么图？[image:${file}]`)
  assert.equal(sent.status, 202, sent.text)
  const snapshot = await settle()

  const userMessages = snapshot.events.filter(
    (event): event is Extract<SessionEvent, { type: "user_message" }> => event.type === "user_message",
  )
  assert.equal(userMessages.at(-1)?.data.text, `这是什么图？[image:${file}]`, "the log stays text")

  const body = fixture.fake.bodies.at(-1) as { messages: Array<{ role: string; content: unknown }> } | undefined
  const marked = body?.messages.find((message) => message.role === "user" && Array.isArray(message.content))
  assert.ok(marked, "the model must receive parts, not the raw marker")
  const parts = marked.content as Array<{ type?: string; text?: string; image_url?: { url?: string } }>
  assert.equal(parts.length, 2, JSON.stringify(parts))
  const prose = String(parts[0]?.text ?? "")
  assert.ok(prose.startsWith("这是什么图？"), prose)
  assert.equal(
    stripPromptTail(prose),
    "这是什么图？",
    "the question rides with at most the profile and focus tails: no marker, no mangled text",
  )
  assert.doesNotMatch(prose, /\[image:/, "the raw marker must not reach the model")
  assert.equal(parts[1]?.type, "image_url")
  assert.equal(parts[1]?.image_url?.url, `data:image/png;base64,${PNG_1X1.toString("base64")}`)

  const replies = snapshot.events.filter(
    (event): event is Extract<SessionEvent, { type: "assistant_message" }> => event.type === "assistant_message",
  )
  assert.equal(replies.at(-1)?.data.text, "这是一张 1x1 的白色 PNG")

  const preview = await api("GET", `/media/${encodeURIComponent(path.basename(file))}`)
  assert.equal(preview.status, 200, preview.text)
  assert.equal(preview.headers["content-type"], "image/png")
})

test("view_image attaches a file to the log, and refuses a path outside its reach", async () => {
  const uploaded = await uploadImage(PNG_1X1, "image/png")
  assert.equal(uploaded.status, 200, uploaded.text)
  const file = String(uploaded.json.path)

  fixture.fake.reset()
  fixture.fake.push({ toolCalls: [{ name: "view_image", arguments: { path: file } }] })
  fixture.fake.push({ content: "看到了：一张 1x1 的图" })

  const sent = await send("把那张图看一遍")
  assert.equal(sent.status, 202, sent.text)
  const snapshot = await settle()

  const results = snapshot.events.filter(
    (event): event is Extract<SessionEvent, { type: "tool_result" }> => event.type === "tool_result",
  )
  const result = results.at(-1)
  assert.equal(result?.data.name, "view_image")
  assert.equal(result?.data.ok, true)
  assert.equal(result?.data.output, `attached ${file} — you will see it on the next step`)

  const attached = snapshot.events.filter((event) => event.type === "user_message" && (event.data as { kind?: unknown }).kind === "view_image")
  assert.equal(attached.length, 1, "the tool appends exactly one view_image note")
  const note = String((attached[0]?.data as { text?: unknown } | undefined)?.text ?? "")
  assert.ok(note.endsWith(`[image:${file}]`) && /not sent by the user/.test(note), "the note keeps the marker and names the agent")
  assert.ok((attached[0]?.seq ?? 0) > (result?.seq ?? 0), "the attachment lands after the tool result")
  const body = fixture.fake.bodies.at(-1) as { messages: Array<{ role: string; content: unknown }> } | undefined
  const parts = (body?.messages ?? []).filter((message) => message.role === "user" && Array.isArray(message.content))
  assert.deepEqual(parts.at(-1)?.content, [
    { type: "text", text: `[view_image] You (the assistant) called view_image yourself — this picture was not sent by the user:` },
    { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1X1.toString("base64")}` } },
  ])

  fixture.fake.reset()
  fixture.fake.push({ toolCalls: [{ name: "view_image", arguments: { path: "/etc/passwd" } }] })
  fixture.fake.push({ content: "那张看不了" })
  const refused = await send("看看 /etc/passwd")
  assert.equal(refused.status, 202, refused.text)
  const second = await settle()
  const refusedResults = second.events.filter(
    (event): event is Extract<SessionEvent, { type: "tool_result" }> => event.type === "tool_result",
  )
  assert.equal(refusedResults.at(-1)?.data.ok, false)
  assert.match(JSON.stringify(refusedResults.at(-1)?.data.output), /must live under/)
  assert.equal(
    second.events.filter((event) => event.type === "user_message" && event.data.text === "[image:/etc/passwd]").length,
    0,
  )
})

test("a reply left in the fake queue never reaches the next test", async () => {
  fixture.fake.push({ content: "left over from the previous test" })
  assert.equal(fixture.fake.pending(), 1, "the leftover really is sitting in the queue the next test would read")
})

test("a fake reply pushed by one test cannot be eaten by another", async () => {
  fixture.fake.push({ content: "only this test may eat it" })
  assert.equal((await send("which reply is this?")).status, 202)
  const snapshot = await settle()
  const replies = snapshot.events.filter(
    (event): event is Extract<SessionEvent, { type: "assistant_message" }> => event.type === "assistant_message",
  )
  assert.equal(
    replies.at(-1)?.data.text,
    "only this test may eat it",
    "this turn answers with its own reply, never with the one the previous test left behind",
  )
  assert.equal(fixture.fake.pending(), 0, "exactly one reply was consumed")
})

test("the test server never schedules a turn on its own", async () => {
  const detail = await api("GET", "/api/agent")
  assert.equal(detail.status, 200, detail.text)
  assert.equal(
    detail.json.scheduler,
    undefined,
    "nothing inside the test server may start a turn behind a test's back",
  )

  const created = await api("POST", "/api/focus", { text: "测试进程里不该有自动调度", title: "测试进程里不该有自动调度", accept: "scheduler 不存在" })
  assert.equal(created.status, 200, created.text)
  assert.equal(fixture.fake.pending(), 0, "a focus change alone never calls the model")

  const closed = await api("DELETE", `/api/focus/${created.json.item.id}`)
  assert.equal(closed.status, 200, closed.text)
  assert.equal(fixture.fake.pending(), 0, "closing a focus item never calls the model either")
})
