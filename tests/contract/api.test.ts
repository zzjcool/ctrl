import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { closeStore, createSession, resolvePaths, type SessionEvent } from "../../src/engine/durable.ts"
import { MODEL_CHOICES } from "../../src/engine/llm.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal } from "../../src/memory/proposals.ts"
import type { ProposalStatus, ProposalTests } from "../../src/memory/proposals.ts"
import { git } from "../../src/selfedit/git.ts"
import { jobPaths, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import { agentEvents } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

interface FakeToolCall {
  name: string
  arguments: Record<string, unknown>
}

interface FakeReply {
  content?: string
  reasoning?: string
  toolCalls?: FakeToolCall[]
  delayMs?: number
  stream?: boolean
}

interface FakeRequestBody {
  messages: Array<{ role: string; content: string }>
  tools?: Array<{ type: string; function: { name: string } }>
  stream?: boolean
}

interface FakeLlm {
  url: string
  bodies: FakeRequestBody[]
  push(reply: FakeReply): void
  reset(): void
  close(): Promise<void>
}

async function startFakeLlm(): Promise<FakeLlm> {
  const queue: FakeReply[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const bodies: FakeRequestBody[] = []
  let requests = 0

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      try {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as FakeRequestBody)
      } catch {
      }
      const reply = queue.shift() ?? { content: "(no further script)" }
      const toolCalls = reply.toolCalls?.map((call, index) => ({
        id: `call-${requests}-${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }))
      const sendStream = () => {
        if (response.destroyed || response.writableEnded) return
        const content = reply.content ?? ""
        const pieces = content.match(/[^ ]+ */g) ?? []
        const reasoning = reply.reasoning ?? ""
        const thoughts = reasoning.match(/[^ ]+ */g) ?? []
        const frame = (delta: Record<string, unknown>, finish?: string) =>
          `data: ${JSON.stringify({
            id: `chatcmpl-${requests}`,
            object: "chat.completion.chunk",
            model: "fake-model",
            choices: [
              { index: 0, delta, ...(finish === undefined ? {} : { finish_reason: finish }) },
            ],
          })}\n\n`
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        response.write(frame({ role: "assistant", content: "" }))
        let index = 0
        let thought = 0
        const step = () => {
          if (response.destroyed || response.writableEnded) return
          if (thought < thoughts.length) {
            response.write(frame({ reasoning_content: thoughts[thought] }))
            thought += 1
            const timer = setTimeout(() => {
              timers.delete(timer)
              step()
            }, 70)
            timers.add(timer)
            return
          }
          if (index < pieces.length) {
            response.write(frame({ content: pieces[index] }))
            index += 1
            const timer = setTimeout(() => {
              timers.delete(timer)
              step()
            }, 120)
            timers.add(timer)
            return
          }
          response.write(frame({}, toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop"))
          response.write(
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
          )
          response.write("data: [DONE]\n\n")
          response.end()
        }
        step()
      }
      const sendReply = () => {
        if (response.destroyed || response.writableEnded) return
        const payload = {
          id: `chatcmpl-${requests}`,
          object: "chat.completion",
          created: 1_700_000_000,
          model: "fake-model",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: reply.content ?? "",
                ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              },
              finish_reason: toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(payload))
      }
      if (reply.stream === true) {
        sendStream()
      } else if (reply.delayMs && reply.delayMs > 0) {
        const timer = setTimeout(() => {
          timers.delete(timer)
          sendReply()
        }, reply.delayMs)
        timers.add(timer)
      } else {
        sendReply()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    push: (reply) => {
      queue.push(reply)
    },
    reset: () => {
      queue.length = 0
      bodies.length = 0
    },
    close: async () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

interface Reply {
  status: number
  text: string
  json: any
}

function request(
  port: number,
  method: string,
  requestPath: string,
  body?: unknown,
  contentType = "application/json",
): Promise<Reply> {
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
            : { "content-type": contentType, "content-length": Buffer.byteLength(payload) },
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
          resolve({ status: response.statusCode ?? 0, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

const AGENT = "contract"

const FAKE_PI_SOURCE = `#!/bin/sh
printf 'contract worker reporting in\\n'
exit 0
`

interface Fixture {
  running: RunningServer
  fake: FakeLlm
  root: string
  workspace: string
  binDir: string
  piBin: string
  repo: string
  restarts: number[]
}

let fixture: Fixture

async function startCtrl(opts: {
  baseUrl: string
  root: string
  workspace: string
  piBin: string
  repo: string
  restarts: number[]
}): Promise<RunningServer> {
  return await startServer({
    root: opts.root,
    agent: AGENT,
    workspace: opts.workspace,
    port: 0,
    host: "127.0.0.1",
    maxSteps: 6,
    dream: false,
    piBin: opts.piBin,
    piProvider: "any-endpoint",
    maxWorkers: 3,
    scheduler: { debounceMs: 60_000 },
    selfEdit: {
      repoRoot: opts.repo,
      verifyCommands: ["true"],
      restart: () => {
        opts.restarts.push(Date.now())
      },
    },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "{{SECRET_contract_key}}",
      PI_DURABLE_BASE_URL: opts.baseUrl,
      PI_DURABLE_MODEL: "fake-model",
    },
  })
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), "ctrl-contract-repo-"))
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "contract@example.com"])
  await mustGit(repo, ["config", "user.name", "contract"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# contract\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function seedProposal(opts: {
  id: string
  branch: string
  tests?: ProposalTests
  status?: ProposalStatus
  createdAt?: string
  jobId?: string
}): Promise<void> {
  const db = openMemoryDb(memoryDbPath(fixture.running.ctx.agentHome))
  try {
    createProposal(db, {
      id: opts.id,
      branch: opts.branch,
      base: "main",
      task: `contract ${opts.id}`,
      status: opts.status ?? "open",
      createdAt: opts.createdAt ?? new Date().toISOString(),
      ...(opts.tests !== undefined ? { tests: opts.tests } : {}),
      ...(opts.jobId !== undefined ? { jobId: opts.jobId } : {}),
    })
  } finally {
    db.close()
  }
}

function localDay(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, "0")
  const day = String(at.getDate()).padStart(2, "0")
  return `${at.getFullYear()}-${month}-${day}`
}

async function seedUsage(promptTokens: number, completionTokens: number): Promise<void> {
  const db = openMemoryDb(memoryDbPath(fixture.running.ctx.agentHome))
  try {
    db.prepare(
      "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
    ).run("contract-seed", new Date().toISOString(), "dream", "fake-model", promptTokens, completionTokens, 5)
  } finally {
    db.close()
  }
}

before(async () => {
  const fake = await startFakeLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-contract-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-contract-work-"))
  const binDir = await mkdtemp(path.join(tmpdir(), "ctrl-contract-bin-"))
  const piBin = path.join(binDir, "pi")
  await writeFile(piBin, FAKE_PI_SOURCE, { mode: 0o755 })
  const repo = await makeRepo()
  const restarts: number[] = []
  const running = await startCtrl({ baseUrl: fake.url, root, workspace, piBin, repo, restarts })
  fixture = { running, fake, root, workspace, binDir, piBin, repo, restarts }
})

after(async () => {
  await fixture.running.close()
  await fixture.fake.close()
  await rm(fixture.root, { recursive: true, force: true })
  await rm(fixture.workspace, { recursive: true, force: true })
  await rm(fixture.binDir, { recursive: true, force: true })
  await rm(fixture.repo, { recursive: true, force: true })
})

const api = (method: string, requestPath: string, body?: unknown): Promise<Reply> =>
  request(fixture.running.port, method, requestPath, body)

const apiAs = (method: string, requestPath: string, body: unknown, contentType: string): Promise<Reply> =>
  request(fixture.running.port, method, requestPath, body, contentType)

const SETTING_KINDS = ["int", "enum", "string"]

const SETTING_GROUPS = ["core", "tuning", "advanced"]

const SETTING_BLOCKS = ["model", "memory", "jobs", "automation", "appearance"]

const SETTING_TIERS = ["basic", "advanced"]

const SETTING_REQUIRED_KEYS = ["key", "group", "block", "tier", "kind", "value", "fallback", "label", "notes"]

const SETTING_OPTIONAL_KEYS = ["overridden", "min", "max", "options", "unit", "restartRequired", "valueUnknown"]

const SETTING_ALLOWED_KEYS = [...SETTING_REQUIRED_KEYS, ...SETTING_OPTIONAL_KEYS]

interface Stream {
  events: SessionEvent[]
  total: number
  since: number
  read: string
  turn: { running: boolean; error?: string; aborted?: boolean; startedAt?: string; partial?: string }
}

async function eventsStream(query = ""): Promise<Stream> {
  const reply = await api("GET", `/api/agent/events${query}`)
  assert.equal(reply.status, 200, reply.text)
  return reply.json as Stream
}

const QUIET_SAMPLES = 2

const QUIET_GAP_MS = 60

const QUIET_WINDOW_BUDGET_MS = 45_000

async function jobsList(): Promise<Array<Record<string, any>>> {
  const reply = await api("GET", "/api/jobs")
  assert.equal(reply.status, 200, reply.text)
  return reply.json.jobs as Array<Record<string, any>>
}

function wakeQueueDepth(): number {
  return fixture.running.ctx.wake.queued()
}

function runningJobs(jobs: Array<Record<string, any>>): string[] {
  return jobs.filter((job) => job.state === "running").map((job) => String(job.id))
}

function undeliveredWakes(jobs: Array<Record<string, any>>): string[] {
  const home = fixture.running.ctx.agentHome
  const pending: string[] = []
  for (const job of jobs) {
    if (job.state === "running" || job.state === "queued") continue
    const id = String(job.id)
    const meta = readJobMeta(home, id)
    if (meta === undefined || meta.pid <= 0) continue
    if (typeof meta.notifiedAt === "string" && meta.notifiedAt !== "") continue
    pending.push(id)
  }
  return pending
}

async function quiesce(timeoutMs = QUIET_WINDOW_BUDGET_MS): Promise<Stream> {
  const deadline = Date.now() + timeoutMs
  let quiet = 0
  for (;;) {
    const snapshot = await eventsStream("?tail=1")
    const jobs = await jobsList()
    const running = runningJobs(jobs)
    const queued = wakeQueueDepth()
    const undelivered = undeliveredWakes(jobs)
    const still = !snapshot.turn.running && queued === 0 && running.length === 0 && undelivered.length === 0
    quiet = still ? quiet + 1 : 0
    if (quiet >= QUIET_SAMPLES) return snapshot
    if (Date.now() > deadline) {
      throw new Error(
        `the agent never went quiet: turn.running=${snapshot.turn.running} wakeQueued=${queued} runningJobs=${running.join(",")} undeliveredWakes=${undelivered.join(",")}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, QUIET_GAP_MS))
  }
}

async function settle(timeoutMs = QUIET_WINDOW_BUDGET_MS): Promise<Stream> {
  return await quiesce(timeoutMs)
}

async function send(text: string): Promise<Reply> {
  return await api("POST", "/api/agent/messages", { text })
}

async function eventCount(): Promise<number> {
  return (await eventsStream("?tail=1")).total
}

async function settledJobs(timeoutMs = 15_000): Promise<Array<Record<string, any>>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const jobs = await jobsList()
    if (jobs.length > 0 && jobs.every((job) => job.state !== "running")) {
      await quiesce()
      return jobs
    }
    if (Date.now() > deadline) throw new Error(`jobs never settled: ${JSON.stringify(jobs)}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const ALLOWED_EVENT_TYPES = [
  "assistant_message",
  "assistant_pending",
  "compaction",
  "error",
  "memory_recall",
  "memory_write",
  "session_created",
  "tool_call",
  "tool_result",
  "user_message",
]

test("GET /api/agent is exactly agent, session, resumePoint, turn, memory, context, selfEdit, proposals, jobs, scheduler and heartbeat", async () => {
  const reply = await api("GET", "/api/agent")
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(Object.keys(reply.json).sort(), [
    "agent",
    "context",
    "heartbeat",
    "jobs",
    "memory",
    "proposals",
    "resumePoint",
    "scheduler",
    "selfEdit",
    "session",
    "turn",
  ])
  assert.equal(reply.json.agent, AGENT)
  assert.deepEqual(Object.keys(reply.json.session).sort(), [
    "createdAt",
    "cwd",
    "eventCount",
    "lastSeq",
    "model",
    "sessionId",
    "updatedAt",
    "uptimeSeconds",
  ])
  assert.equal(reply.json.session.sessionId, "main")
  assert.equal(reply.json.session.cwd, fixture.workspace)
  assert.equal(reply.json.session.eventCount, 1)
  assert.equal(reply.json.session.lastSeq, 0)
  assert.equal(typeof reply.json.session.uptimeSeconds, "number")
  assert.ok(Number.isInteger(reply.json.session.uptimeSeconds), "uptimeSeconds is an integer")
  assert.ok(reply.json.session.uptimeSeconds >= 0, "uptimeSeconds is never negative")
  assert.deepEqual(reply.json.resumePoint, { kind: "clean" })
  assert.deepEqual(reply.json.turn, { running: false })
  assert.deepEqual(Object.keys(reply.json.memory).sort(), ["focusOpen", "memories"])
  assert.deepEqual(reply.json.memory, { memories: 0, focusOpen: 0 })
  assert.deepEqual(reply.json.selfEdit, { busy: false, jobId: null, branch: null, proposalId: null })
  assert.deepEqual(reply.json.proposals, { open: 0 })
  assert.deepEqual(Object.keys(reply.json.jobs).sort(), ["max", "running"])
  assert.equal(reply.json.jobs.running, 0)
  assert.equal(reply.json.jobs.max, 3, "the fixture caps workers at 3")
  assert.deepEqual(Object.keys(reply.json.context).sort(), ["chars", "windowStart"])
  assert.equal(reply.json.context.windowStart, 0)
  assert.equal(reply.json.context.chars, 0)
})

test("GET /api/agent reports the scheduler budget and says why it paused", async () => {
  const reply = await api("GET", "/api/agent")
  assert.equal(reply.status, 200, reply.text)
  const scheduler = reply.json.scheduler
  assert.deepEqual(Object.keys(scheduler).sort(), [
    "budget",
    "countersSince",
    "lastSkipAt",
    "lastSkipReason",
    "lastTickAt",
    "paused",
    "pump",
    "reason",
    "skipped",
    "suppressed",
    "ticksBySource",
    "todayBillableTokens",
    "todayTokens",
  ])
  assert.equal(typeof scheduler.paused, "boolean")
  assert.equal(scheduler.paused, false, "a fresh fixture has no scheduler usage at all")
  assert.equal(scheduler.reason, null, "an unpaused scheduler must report a null reason")
  assert.equal(typeof scheduler.todayTokens, "number")
  assert.equal(scheduler.todayTokens, 0)
  assert.equal(typeof scheduler.todayBillableTokens, "number")
  assert.equal(scheduler.todayBillableTokens, 0)
  assert.equal(typeof scheduler.budget, "number")
  assert.equal(scheduler.budget, 1_000_000, "the scheduler reads its own default, not the heartbeat budget")
  assert.deepEqual(Object.keys(scheduler.pump).sort(), [
    "backoffFailures",
    "claimed",
    "enabled",
    "lastPumpAt",
    "lastReason",
    "lastReasonAt",
    "pumpable",
    "pumped",
    "ready",
    "wakeCap",
    "wakeFallbacks",
    "wakesToday",
    "workersStarted",
  ])
  assert.equal(scheduler.pump.enabled, true, "the server wires the worker slots into the pump")
  assert.equal(scheduler.pump.ready, 0, "a fixture without focus has nothing to pump")
  assert.equal(scheduler.pump.pumpable, 0)
  assert.equal(scheduler.pump.pumped, 0)
  assert.deepEqual(scheduler.pump.claimed, [])
  assert.equal(scheduler.pump.lastPumpAt, null)
  assert.equal(scheduler.pump.lastReason, "no-ready", "the pump reports why it stayed quiet")
  assert.equal(
    scheduler.pump.workersStarted,
    0,
    "the pump counts the workers it starts instead of carrying a token budget",
  )
  assert.equal(scheduler.pump.backoffFailures, 2, "two failed pushes back a focus off for the day")
  assert.equal(scheduler.pump.wakeCap, 12, "the pump keeps a hard daily wake cap next to the slot check")
  assert.deepEqual(scheduler.pump.wakeFallbacks, {}, "a fresh fixture has not fallen back to a wake yet")
  assert.equal(scheduler.pump.wakesToday, 0)
  assert.equal(typeof scheduler.countersSince, "number", "countersSince says when the skipped counters started counting")
  assert.ok(Number.isFinite(scheduler.countersSince), `countersSince must be a real stamp: ${String(scheduler.countersSince)}`)
  assert.ok(
    scheduler.countersSince <= Date.now(),
    `countersSince cannot be in the future: ${String(scheduler.countersSince)}`,
  )
  assert.deepEqual(Object.keys(scheduler.skipped).sort(), [
    "cooldown",
    "jobRunning",
    "other",
    "overBudget",
    "turnRunning",
  ])
  for (const [reason, count] of Object.entries(scheduler.skipped as Record<string, unknown>)) {
    assert.equal(typeof count, "number", `skipped.${reason} must be a number`)
    assert.ok(Number.isInteger(count) && (count as number) >= 0, `skipped.${reason} is a counter`)
  }
  assert.deepEqual(Object.keys(scheduler.ticksBySource).sort(), ["focus", "job", "proposal", "ticker", "turn"])
  for (const [source, count] of Object.entries(scheduler.ticksBySource as Record<string, unknown>)) {
    assert.equal(typeof count, "number", `ticksBySource.${source} must be a number`)
    assert.ok(Number.isInteger(count) && (count as number) >= 0, `ticksBySource.${source} is a counter`)
  }
  assert.equal(typeof scheduler.suppressed, "number")
  assert.ok(Number.isInteger(scheduler.suppressed) && scheduler.suppressed >= 0, "suppressed counts lines")
  assert.ok(
    scheduler.lastSkipReason === null ||
      ["turnRunning", "jobRunning", "overBudget", "cooldown", "other"].includes(scheduler.lastSkipReason),
    `unexpected lastSkipReason: ${String(scheduler.lastSkipReason)}`,
  )
  assert.ok(
    scheduler.lastSkipAt === null || typeof scheduler.lastSkipAt === "number",
    "lastSkipAt is a stamp or null",
  )
  assert.ok(
    scheduler.lastTickAt === null || typeof scheduler.lastTickAt === "number",
    "lastTickAt is a stamp or null, and unlike the heartbeat's lastTickAt it moves on every tick entry, not on every dispatch",
  )
})

test("focus and memories answer with an empty shape instead of 404", async () => {
  const focus = await api("GET", "/api/focus")
  assert.equal(focus.status, 200, focus.text)
  assert.deepEqual(focus.json, { items: [] })

  const memories = await api("GET", "/api/memories")
  assert.equal(memories.status, 200, memories.text)
  assert.deepEqual(memories.json, { memories: [], count: 0 })
})

test("the dreaming routes are gone", async () => {
  for (const [method, path] of [
    ["GET", "/api/dreams"],
    ["POST", "/api/dream"],
  ] as const) {
    const reply = await api(method, path)
    assert.equal(reply.status, 404, `${method} ${path} must not answer any more`)
    assert.deepEqual(reply.json, { error: "not found" })
  }
})

test("memories can be filtered by kind, and only by a kind that exists", async () => {
  const lessons = await api("GET", "/api/memories?kind=lesson")
  assert.equal(lessons.status, 200, lessons.text)
  assert.deepEqual(lessons.json, { memories: [], count: 0 })
  assert.deepEqual(Object.keys(lessons.json).sort(), ["count", "memories"])

  const unfiltered = await api("GET", "/api/memories")
  assert.equal(unfiltered.status, 200, unfiltered.text)
  assert.deepEqual(unfiltered.json, { memories: [], count: 0 })

  const bogus = await api("GET", "/api/memories?kind=nonsense")
  assert.equal(bogus.status, 400, bogus.text)
  assert.match(bogus.text, /kind must be/)
})

test("GET /api/usage answers a zeroed window on a fresh ledger", async () => {
  const reply = await api("GET", "/api/usage?days=3")
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(Object.keys(reply.json).sort(), ["days", "today", "total"])
  assert.deepEqual(reply.json.today, { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0 })
  assert.deepEqual(reply.json.total, { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0 })
  assert.equal(reply.json.days.length, 3)
  for (const day of reply.json.days as Array<Record<string, any>>) {
    assert.deepEqual(Object.keys(day).sort(), [
      "cachedTokens",
      "calls",
      "completionTokens",
      "date",
      "promptTokens",
    ])
    assert.equal(day.calls, 0)
    assert.equal(day.promptTokens, 0)
    assert.equal(day.completionTokens, 0)
    assert.equal(day.cachedTokens, 0)
  }
  assert.equal(reply.json.days.at(-1).date, localDay(new Date()))

  const week = await api("GET", "/api/usage")
  assert.equal(week.status, 200, week.text)
  assert.equal(week.json.days.length, 7)
})

test("GET /api/usage only adds the byKind split when the query asks for it", async () => {
  const plain = await api("GET", "/api/usage?days=2")
  assert.equal(plain.status, 200, plain.text)
  assert.deepEqual(Object.keys(plain.json).sort(), ["days", "today", "total"])

  const split = await api("GET", "/api/usage?days=2&byKind=1")
  assert.equal(split.status, 200, split.text)
  assert.deepEqual(Object.keys(split.json).sort(), ["byKind", "days", "today", "total"])
  const { compaction, ...lanes } = split.json.byKind as Record<string, Record<string, number>>
  assert.equal(compaction === undefined || compaction.calls >= 0, true, "a compaction pass may bill its own lane")
  assert.deepEqual(lanes, { worker: { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0 } })
  assert.deepEqual(split.json.today, plain.json.today)
  assert.deepEqual(split.json.total, plain.json.total)
  assert.deepEqual(split.json.days, plain.json.days)
})

test("GET /api/usage only accepts days between 1 and 90", async () => {
  for (const bad of ["abc", "0", "91", "-3", "1.5", "7days"]) {
    const reply = await api("GET", `/api/usage?days=${bad}`)
    assert.equal(reply.status, 400, `${bad}: ${reply.text}`)
    assert.match(reply.json.error, /days must be an integer/)
  }
  assert.equal((await api("POST", "/api/usage")).status, 405)
})

test("machines and sessions are always 404", async () => {
  assert.equal((await api("GET", "/api/machines")).status, 404)
  assert.equal((await api("GET", "/api/machines/box")).status, 404)
  assert.equal((await api("POST", "/api/machines", {})).status, 404)
  assert.equal((await api("DELETE", "/api/machines/box")).status, 404)
  assert.equal((await api("GET", "/api/sessions")).status, 404)
  assert.equal((await api("POST", "/api/sessions", { cwd: fixture.workspace })).status, 404)
  assert.equal((await api("GET", "/api/sessions/main")).status, 404)
  assert.equal((await api("GET", "/api/sessions/main/events?since=0")).status, 404)
  assert.equal((await api("POST", "/api/sessions/main/messages", { text: "hi" })).status, 404)
  assert.equal((await api("DELETE", "/api/sessions/main")).status, 404)
  assert.equal((await api("GET", "/api/agents")).status, 404)
})

test("a message is accepted once with 202, refused with 409 while a turn runs and refused with 400 when empty", async () => {
  fixture.fake.reset()
  fixture.fake.push({ content: "still thinking", delayMs: 400 })

  const accepted = await send("first")
  assert.equal(accepted.status, 202, accepted.text)
  assert.equal(accepted.json.accepted, true)
  assert.equal(accepted.json.turn.running, true)
  assert.equal(typeof accepted.json.turn.startedAt, "string")

  const busy = await send("second")
  assert.equal(busy.status, 409, busy.text)
  assert.match(busy.json.error, /already running/)

  await settle()

  assert.equal((await send("   ")).status, 400)
  assert.equal((await api("POST", "/api/agent/messages", {})).status, 400)
  assert.equal((await api("POST", "/api/agent/messages", { text: 42 })).status, 400)
  assert.equal((await api("GET", "/api/agent/messages")).status, 405)
})

test("a streaming turn exposes turn.thinking while it runs and files it on the answer", async () => {
  fixture.fake.reset()
  const reasoning = "recall the rule then answer"
  const answer = "final answer"
  fixture.fake.push({ stream: true, reasoning, content: answer })
  const accepted = await send("think first")
  assert.equal(accepted.status, 202, accepted.text)

  const thoughts: string[] = []
  const parts: string[] = []
  const deadline = Date.now() + 10_000
  for (;;) {
    const reply = await api("GET", "/api/agent")
    assert.equal(reply.status, 200, reply.text)
    const turn = reply.json.turn as { running: boolean; partial?: string; thinking?: string }
    if (!turn.running) break
    assert.ok(turn.thinking === undefined || typeof turn.thinking === "string")
    if (typeof turn.thinking === "string") {
      assert.ok(reasoning.startsWith(turn.thinking), `thinking must be a prefix: ${turn.thinking}`)
      if (thoughts.at(-1) !== turn.thinking) thoughts.push(turn.thinking)
    }
    if (typeof turn.partial === "string") {
      assert.ok(answer.startsWith(turn.partial), `partial must be a prefix of the answer: ${turn.partial}`)
      assert.equal(turn.partial.includes(reasoning.slice(0, 8)), false, "thinking never shows up as the answer")
      if (parts.at(-1) !== turn.partial) parts.push(turn.partial)
    }
    if (Date.now() > deadline) throw new Error("the thinking turn never finished")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }

  assert.ok(thoughts.length >= 1, `expected at least one thinking sample, got ${JSON.stringify(thoughts)}`)
  assert.ok((thoughts[0] ?? "").length > 0, "the first thinking sample already carries text")
  assert.ok(parts.length >= 1, "the answer still streams into partial")

  const detail = await api("GET", "/api/agent")
  assert.equal(detail.json.turn.running, false)
  assert.equal(detail.json.turn.thinking, undefined, "a settled turn has no thinking key")
  assert.equal(detail.json.turn.partial, undefined, "a settled turn has no partial key")

  const whole = await eventsStream("?since=0")
  const owners = whole.events.filter((event) => Object.hasOwn(event.data as Record<string, unknown>, "thinking"))
  assert.deepEqual(owners.map((event) => event.type), ["assistant_message"], "only the answer owns its reasoning")
  for (const owner of owners) {
    assert.equal((owner.data as Record<string, unknown>).thinking, reasoning, "the message keeps the whole reasoning it was written from")
  }
  for (const event of whole.events) {
    const data = event.data as Record<string, unknown>
    for (const [key, value] of Object.entries(data)) {
      if (key === "thinking") continue
      assert.equal(JSON.stringify(value).includes(reasoning), false, `the reasoning leaked into ${key}`)
    }
  }
  const answers = whole.events.filter((event) => event.type === "assistant_message")
  assert.equal(answers.at(-1)?.data.text, answer)
})

test("a streaming turn grows turn.partial and drops the key once the answer lands", async () => {
  fixture.fake.reset()
  const answer = "streaming grows the partial bubble word by word"
  fixture.fake.push({ stream: true, content: answer })
  const accepted = await send("stream this answer")
  assert.equal(accepted.status, 202, accepted.text)
  assert.equal(accepted.json.turn.partial, undefined, "a turn without text yet omits partial")

  const seen: string[] = []
  const deadline = Date.now() + 10_000
  for (;;) {
    const reply = await api("GET", "/api/agent")
    assert.equal(reply.status, 200, reply.text)
    const turn = reply.json.turn as { running: boolean; partial?: string }
    if (!turn.running) break
    assert.ok(turn.partial === undefined || typeof turn.partial === "string", "partial is a string or absent")
    if (typeof turn.partial === "string") {
      assert.ok(answer.startsWith(turn.partial), `partial must be a prefix of the answer: ${turn.partial}`)
      if (seen[seen.length - 1] !== turn.partial) seen.push(turn.partial)
    }
    if (Date.now() > deadline) throw new Error("the streaming turn never finished")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }

  assert.ok(seen.length >= 2, `expected at least two growing samples, got ${JSON.stringify(seen)}`)
  assert.ok((seen[0] ?? "").length > 0, "the first sample already carries text")
  assert.ok(
    (seen[seen.length - 1] ?? "").length > (seen[0] ?? "").length,
    `partial must grow: ${JSON.stringify(seen)}`,
  )

  const detail = await api("GET", "/api/agent")
  assert.equal(detail.json.turn.running, false)
  assert.equal(detail.json.turn.partial, undefined, "a settled turn has no partial key")

  const whole = await eventsStream("?since=0")
  const answers = whole.events.filter((event) => event.type === "assistant_message")
  assert.equal(answers.at(-1)?.data.text, answer)
  assert.equal(fixture.fake.bodies.at(-1)?.stream, true, "the turn asks the gateway to stream")
})

test("aborting a streaming turn stops it at once and drops the partial", async () => {
  fixture.fake.reset()
  fixture.fake.push({ stream: true, content: "this answer will be cut in the middle of a sentence by the operator" })
  assert.equal((await send("stream then abort")).status, 202)

  const deadline = Date.now() + 10_000
  for (;;) {
    const reply = await api("GET", "/api/agent")
    const turn = reply.json.turn as { running: boolean; partial?: string }
    if (!turn.running) break
    if (typeof turn.partial === "string" && turn.partial.length > 0) break
    assert.ok(Date.now() < deadline, "the streaming turn never produced a partial")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }

  const aborted = await api("POST", "/api/agent/abort")
  assert.equal(aborted.status, 200, aborted.text)
  assert.equal(aborted.json.aborted, true)

  const settled = await settle(4000)
  assert.equal(settled.turn.aborted, true)
  assert.equal(settled.turn.error, undefined, "an abort is not an error")
  assert.equal(settled.turn.partial, undefined, "the partial dies with the turn")
})

test("the model is offered twenty-one tools with dev mode off and twenty-four once it is on", async () => {
  const shared = [
    "delegate",
    "focus_set",
    "focus_list",
    "ask_user",
    "job_status",
    "job_stop",
    "job_continue",
    "job_diff",
    "job_cleanup",
    "memory_pin",
    "memory_rollback",
    "remember",
    "search_context",
    "recall",
    "view_image",
    "read",
    "grep",
    "find",
    "ls",
    "codemode",
    "tool_help",
  ]

  const off = await api("POST", "/api/dev-mode", { devMode: false })
  assert.equal(off.status, 200, off.text)
  fixture.fake.reset()
  fixture.fake.push({ content: "no tool needed" })
  assert.equal((await send("which tools do you have?")).status, 202)
  await settle()

  const offBody = fixture.fake.bodies.at(-1)
  assert.ok(offBody, "the fake model saw a request")
  const offNames = (offBody.tools ?? []).map((tool) => tool.function.name)
  assert.equal(offNames.length, 21)
  assert.deepEqual(offNames.slice().sort(), shared.slice().sort())

  const on = await api("POST", "/api/dev-mode", { devMode: true })
  assert.equal(on.status, 200, on.text)
  fixture.fake.reset()
  fixture.fake.push({ content: "no tool needed" })
  assert.equal((await send("which tools do you have?")).status, 202)
  await settle()

  const body = fixture.fake.bodies.at(-1)
  assert.ok(body, "the fake model saw the second request")
  const names = (body.tools ?? []).map((tool) => tool.function.name)
  assert.equal(names.length, 24)
  assert.deepEqual(names.slice().sort(), [...shared, "apply_proposal", "reverify_proposal", "self_edit"].sort())

  const reset = await api("POST", "/api/dev-mode", { devMode: false })
  assert.equal(reset.status, 200, reset.text)
})

test("a delegated turn logs only the durable pi event types", async () => {
  fixture.fake.reset()
  fixture.fake.push({ toolCalls: [{ name: "delegate", arguments: { task: "只读 say hello" } }] })
  fixture.fake.push({ content: "the worker said hello" })
  assert.equal((await send("delegate the greeting")).status, 202)
  await settle()

  const whole = await eventsStream("?since=0")
  assert.ok(whole.total < 200, "the whole log has to fit on one page here")
  assert.equal(whole.events[0]?.type, "session_created")
  const types = new Set(whole.events.map((event) => event.type))
  for (const type of types) {
    assert.ok(ALLOWED_EVENT_TYPES.includes(type), `unexpected event type ${type}`)
  }
  assert.ok(types.has("user_message"))
  assert.ok(types.has("assistant_message"))
  assert.ok(types.has("tool_call"))
  assert.ok(types.has("tool_result"))
  whole.events.forEach((event, index) => assert.equal(event.seq, index))
})

test("GET /api/jobs reports exactly the documented job keys with a null code and a null queuedMs when unset", async () => {
  const jobs = await settledJobs()
  assert.equal(jobs.length, 1)
  const job = jobs[0] as Record<string, any>
  const allowedKeys = ["id", "state", "task", "startedAt", "elapsedMs", "queuedMs", "code", "output", "focusId"]
  for (const key of Object.keys(job)) assert.ok(allowedKeys.includes(key), `unexpected job key ${key}`)
  assert.deepEqual(Object.keys(job).sort(), [
    "code",
    "elapsedMs",
    "focusId",
    "id",
    "output",
    "queuedMs",
    "startedAt",
    "state",
    "task",
  ])
  assert.equal(typeof job.focusId, "string", "a job dispatched from the chat names the ticket it opened")
  assert.equal(job.state, "exited")
  assert.equal(job.code, 0)
  assert.equal(job.task, "只读 say hello")
  assert.equal(typeof job.startedAt, "string")
  assert.equal(typeof job.elapsedMs, "number")
  assert.match(String(job.output), /contract worker reporting in/)
  assert.equal((await api("POST", "/api/jobs", {})).status, 405)
})

test("a delegated job carries its focus onto /api/focus and /api/jobs reports the same focus id", async () => {
  const created = await api("POST", "/api/focus", { text: "把 job 挂到 focus 上", title: "把 job 挂到 focus 上", accept: "面板能看到这个 job" })
  assert.equal(created.status, 200, created.text)
  const focusId = created.json.item.id as string
  assert.deepEqual(created.json.item.jobs, [])
  assert.deepEqual(created.json.item.proposals, [])
  assert.equal(created.json.item.parent, null, "a first focus is a chain head")
  assert.deepEqual(created.json.item.children, [], "nobody follows it up yet")
  assert.deepEqual(Object.keys(created.json.item).sort(), [
    "accept",
    "attempts",
    "backedOff",
    "blockedBy",
    "children",
    "dispatchedToday",
    "id",
    "jobs",
    "parent",
    "proposals",
    "ready",
    "seq",
    "source",
    "state",
    "text",
    "title",
    "updatedAt",
    "whyNotDispatchable",
  ])
  assert.equal(created.json.item.attempts, 0, "a fresh focus has spent no automatic attempt today")
  assert.equal(created.json.item.dispatchedToday, 0, "a fresh focus has started no worker today")
  assert.equal(created.json.item.backedOff, false)
  assert.equal(created.json.item.whyNotDispatchable, null, "a ready focus with a free slot is dispatchable")

  await quiesce()
  fixture.fake.push({ toolCalls: [{ name: "delegate", arguments: { task: "只读 link me", focus: focusId } }] })
  const reply = await send("delegate with a focus")
  assert.equal(reply.status, 202, reply.text)
  await settle()

  const jobs = await settledJobs()
  const job = jobs.find((entry) => entry.task === "只读 link me")
  assert.ok(job, `the linked job must exist: ${JSON.stringify(jobs)}`)
  assert.equal(job.focusId, focusId, "/api/jobs names the ticket the job works on")
  assert.deepEqual(Object.keys(job).sort(), [
    "code",
    "elapsedMs",
    "focusId",
    "id",
    "output",
    "queuedMs",
    "startedAt",
    "state",
    "task",
  ])

  const panel = await api("GET", "/api/focus")
  assert.equal(panel.status, 200, panel.text)
  const item = (panel.json.items as Array<Record<string, any>>).find((entry) => entry.id === focusId)
  assert.ok(item !== undefined, `focus ${focusId} must stay on the panel`)
  assert.deepEqual((item.jobs as Array<Record<string, any>>).map((entry) => entry.id), [job.id])
  assert.deepEqual(Object.keys((item.jobs as Array<Record<string, any>>)[0] as Record<string, any>).sort(), [
    "elapsedMs",
    "id",
    "startedAt",
    "state",
    "task",
  ])
  assert.deepEqual(item.proposals, [])
})

test("a job with no renderable output still answers with every job key and an empty output", async () => {
  const home = fixture.running.ctx.agentHome
  const noLogTask = "a job that never wrote a log"
  const blankLogTask = "a job whose log holds only whitespace"
  const noLog = "20260101T000000Z-nolog1"
  const blankLog = "20260101T000000Z-blank1"
  for (const [id, task] of [
    [noLog, noLogTask],
    [blankLog, blankLogTask],
  ] as const) {
    writeJobMeta(home, {
      id,
      task,
      cwd: fixture.workspace,
      model: "",
      thinking: "low",
      pid: 0,
      startedAt: "2026-01-01T00:00:00.000Z",
      exitedAt: "2026-01-01T00:00:01.000Z",
      code: 0,
    })
  }
  await writeFile(path.join(jobPaths(home, blankLog).dir, "out.log"), "\n   \n\t\n")
  try {
    const reply = await api("GET", "/api/jobs")
    assert.equal(reply.status, 200, reply.text)
    const jobs = reply.json.jobs as Array<Record<string, any>>
    for (const [id, task] of [
      [noLog, noLogTask],
      [blankLog, blankLogTask],
    ] as const) {
      const job = jobs.find((entry) => entry.id === id)
      assert.ok(job !== undefined, `${id} must be listed: ${JSON.stringify(jobs)}`)
      assert.equal(job.state, "exited")
      assert.equal(job.code, 0)
      assert.equal(job.task, task)
      assert.deepEqual(Object.keys(job).sort(), [
        "code",
        "elapsedMs",
        "focusId",
        "id",
        "output",
        "queuedMs",
        "startedAt",
        "state",
        "task",
      ])
      assert.equal(job.focusId, null, "a job with no ticket answers null, never a missing key")
      assert.equal(job.output, "")
    }
  } finally {
    await rm(jobPaths(home, noLog).dir, { recursive: true, force: true })
    await rm(jobPaths(home, blankLog).dir, { recursive: true, force: true })
  }
})

test("event paging caps at 200, since returns the first seq and before outranks tail", async () => {
  let guard = 0
  while ((await eventCount()) < 210) {
    guard += 1
    assert.ok(guard <= 300, "the log never grew past 210 events")
    fixture.fake.push({ content: `filler ${guard}` })
    const reply = await send(`filler ${guard}`)
    assert.equal(reply.status, 202, reply.text)
    await settle()
  }

  const firstPage = await eventsStream("?since=0")
  assert.equal(firstPage.events.length, 200)
  assert.equal(firstPage.since, 0)
  assert.equal(firstPage.events[0]?.seq, 0)

  const capped = await eventsStream("?tail=100000")
  const total = capped.total
  assert.ok(total >= 210, `expected a long log, got ${total}`)
  assert.equal(capped.events.length, 200)
  assert.equal(capped.since, total - 200)
  assert.deepEqual(
    capped.events.map((event) => event.seq),
    Array.from({ length: 200 }, (_, index) => total - 200 + index),
  )

  const fromSeq = await eventsStream("?since=150")
  assert.equal(fromSeq.total, total)
  assert.equal(fromSeq.since, 150)
  assert.equal(fromSeq.events[0]?.seq, 150)

  const shortTail = await eventsStream("?tail=3")
  assert.deepEqual(shortTail.events.map((event) => event.seq), [total - 3, total - 2, total - 1])

  const beforeWins = await eventsStream("?before=50&tail=3&since=1000")
  assert.deepEqual(beforeWins.events.map((event) => event.seq), [47, 48, 49])
  assert.equal(beforeWins.since, 47)
  assert.equal(beforeWins.total, total)

  const empty = await eventsStream("?before=0")
  assert.deepEqual(empty.events, [])
  assert.equal(empty.since, 0)
})

test("GET /api/events/stats reports the read counters and refuses a write, so the polls that run no sql stay visible", async () => {
  const reply = await api("GET", "/api/events/stats")
  assert.equal(reply.status, 200, reply.text)
  const body = reply.json as {
    eventsReads: Record<string, any>
    sessionCache: boolean
  }
  assert.deepEqual(Object.keys(body).sort(), ["eventsReads", "sessionCache"])
  assert.deepEqual(Object.keys(body.eventsReads).sort(), ["full", "hit", "incr", "incremental", "uptimeMs", "window"])
  assert.equal(body.eventsReads.incremental, true)
  assert.equal(body.sessionCache, true)
  assert.equal(typeof body.eventsReads.uptimeMs, "number")
  for (const bucket of ["full", "hit", "incr", "window"]) {
    assert.deepEqual(Object.keys(body.eventsReads[bucket]).sort(), ["ms", "reads", "rows", "sqlMs"], bucket)
    assert.equal(typeof body.eventsReads[bucket].reads, "number", bucket)
  }
  assert.equal(body.eventsReads.hit.ms, 0, "a hit does no sql, so it costs no sql time")

  const home = await mkdtemp(path.join(tmpdir(), "ctrl-contract-stats-"))
  try {
    const log = createSession({ sessionId: LOG_ID, home, cwd: home, model: "fake-model" })
    for (let index = 0; index < 12; index += 1) log.appendUserMessage(`contract poll ${index}`)
    const poll = (query: string) => agentEvents(home, new URL(`http://127.0.0.1/api/agent/events${query}`))

    const cold = poll("?since=0")
    assert.equal(
      cold.read === "full" || cold.read === "window",
      true,
      `a store nobody has read yet is replayed once, got ${String(cold.read)}`,
    )
    assert.equal(cold.page.events.length > 0, true, "the cold poll answers with the rows it read")
    const base = cold.page.total

    const first = poll("?since=1")
    const second = poll("?since=1")
    for (const [label, settled] of [["first", first], ["second", second]] as const) {
      assert.equal(
        settled.read === "hit" || settled.read === "incr",
        true,
        `the ${label} poll after the cold one is answered from the snapshot or caught up incrementally, never by a whole-table read, got ${String(settled.read)}`,
      )
      assert.equal(settled.page.total, base)
    }

    log.appendUserMessage("contract poll appended")
    const grown = poll("?since=1")
    assert.equal(
      grown.read === "hit" || grown.read === "incr",
      true,
      `a poll that missed a single appended row catches up on that row instead of replaying the whole table, got ${String(grown.read)}`,
    )
    assert.equal(grown.page.total, base + 1)

    const tailPoll = poll("?tail=1")
    assert.equal(tailPoll.read, "hit", `a poll of an unchanged log runs no sql at all, got ${String(tailPoll.read)}`)
    assert.equal(tailPoll.page.total, base + 1)
  } finally {
    closeStore(resolvePaths(home))
    await rm(home, { recursive: true, force: true })
  }

  const wrote = await api("POST", "/api/events/stats", {})
  assert.equal(wrote.status, 405)
  assert.deepEqual(wrote.json, { error: "method POST not allowed" })
})

test("GET /api/settings keeps the full setting shape, the fixed kinds and the fixed groups", async () => {
  const reply = await api("GET", "/api/settings")
  assert.equal(reply.status, 200, reply.text)
  const settings = reply.json.settings as Array<Record<string, any>>
  assert.equal(Array.isArray(settings), true, reply.text)
  assert.equal(settings.length > 0, true)
  assert.equal(new Set(settings.map((entry) => entry.key)).size, settings.length, "setting keys must stay unique")
  for (const entry of settings) {
    const key = String(entry.key)
    for (const required of SETTING_REQUIRED_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(entry, required), true, `${key} must carry ${required}`)
    }
    for (const present of Object.keys(entry)) {
      assert.equal(SETTING_ALLOWED_KEYS.includes(present), true, `${key} grew an unexpected key ${present}`)
    }
    assert.equal(SETTING_KINDS.includes(entry.kind), true, `${key} has an unknown kind ${String(entry.kind)}`)
    assert.equal(SETTING_GROUPS.includes(entry.group), true, `${key} has an unknown group ${String(entry.group)}`)
    assert.equal(SETTING_BLOCKS.includes(entry.block), true, `${key} has an unknown block ${String(entry.block)}`)
    assert.equal(SETTING_TIERS.includes(entry.tier), true, `${key} has an unknown tier ${String(entry.tier)}`)
    assert.equal(typeof entry.label, "string")
    assert.equal(entry.label.length > 0, true, `${key} needs a label`)
    assert.equal(typeof entry.notes, "string")
    assert.equal(entry.notes.length > 0, true, `${key} needs notes`)
    assert.equal(typeof entry.overridden, "boolean", `${key} must say whether it is overridden`)
    if ("valueUnknown" in entry) assert.equal(typeof entry.valueUnknown, "boolean", `${key} valueUnknown must be a boolean`)
    if ("restartRequired" in entry) {
      assert.equal(typeof entry.restartRequired, "boolean", `${key} restartRequired must be a boolean`)
    }
    if (entry.kind === "int") {
      assert.equal(typeof entry.value, "number", `${key} is an int with a non number value`)
      assert.equal(typeof entry.fallback, "number", `${key} is an int with a non number fallback`)
      assert.equal(entry.options, undefined, `${key} is an int and must not offer options`)
      assert.equal(entry.valueUnknown, undefined, `${key} is an int and can never be unknown`)
      continue
    }
    assert.equal(typeof entry.fallback, "string", `${key} fallback must be a string`)
    assert.equal(typeof entry.value, "string", `${key} value must be a string`)
    if (entry.kind === "enum") {
      assert.equal(Array.isArray(entry.options), true, `${key} is an enum without options`)
      assert.equal(entry.options.length > 0, true, `${key} is an enum with an empty option list`)
      assert.equal(entry.options.every((option: unknown) => typeof option === "string"), true, `${key} options must be names`)
      assert.equal(entry.options.includes(entry.fallback), true, `${key} fallback must be one of its options`)
    }
  }
  const byKey = new Map(settings.map((entry) => [String(entry.key), entry]))
  for (const key of ["turnModel", "dreamModel", "schedulerModel"]) {
    const model = byKey.get(key) as Record<string, any>
    assert.equal(model.kind, "enum")
    assert.equal(model.group, "core")
    assert.equal(model.fallback, "inherit")
    assert.equal(model.options[0], "inherit", `${key} must keep inherit first`)
    for (const choice of MODEL_CHOICES) {
      assert.equal(model.options.includes(choice), true, `${key} must offer the code default ${choice}`)
    }
  }
  assert.equal(byKey.get("maxSearchChars")?.kind, "int")
  assert.equal(byKey.get("maxSearchChars")?.group, "tuning")
  assert.equal(byKey.get("maxSearchChars")?.block, "memory")
  assert.equal(byKey.get("maxSearchChars")?.tier, "basic")
  assert.equal(byKey.get("schedulerTickMs")?.block, "automation")
  assert.equal(byKey.get("schedulerTickMs")?.tier, "advanced")
  assert.equal(byKey.get("turnModel")?.block, "model")
  assert.equal(byKey.get("turnModel")?.tier, "basic")
  assert.equal(byKey.get("maxWorkers")?.block, "jobs")
  assert.equal(byKey.get("maxWorkers")?.tier, "basic")
  assert.equal(byKey.get("jobsListLimit")?.block, "jobs")
  assert.equal(byKey.get("jobsListLimit")?.tier, "advanced")
  assert.deepEqual(settings.filter((entry) => entry.block === "appearance").map((entry) => `${String(entry.key)}:${String(entry.tier)}`), ["theme:basic", "palette:basic"], "外观 is one press away: both its rows ship basic")
  const schedulerBudget = byKey.get("schedulerTokenBudget") as Record<string, any>
  assert.equal(schedulerBudget.kind, "int")
  assert.equal(schedulerBudget.group, "core")
  assert.equal(schedulerBudget.min, 0)
  assert.equal(schedulerBudget.fallback, 1_000_000)
  assert.equal(schedulerBudget.value, 1_000_000)
  assert.equal(schedulerBudget.overridden, false)
  assert.match(schedulerBudget.notes, /不限制/)
  assert.match(schedulerBudget.notes, /缓存/)
  assert.equal((await api("PUT", "/api/settings")).status, 405)
})

test("a config.json model list reaches the dropdown without hiding the builtin models", async () => {
  const previousRoot = process.env.CTRL_ROOT
  const modelsRoot = await mkdtemp(path.join(tmpdir(), "ctrl-contract-models-"))
  const configPath = path.join(modelsRoot, "config.json")
  process.env.CTRL_ROOT = modelsRoot
  try {
    await writeFile(configPath, JSON.stringify({ models: ["contract/only"] }), "utf8")
    const reply = await api("GET", "/api/settings")
    assert.equal(reply.status, 200, reply.text)
    const options = (reply.json.settings as Array<Record<string, any>>).find((entry) => entry.key === "turnModel")
      ?.options as string[]
    assert.equal(options.includes("contract/only"), true, "the config list must be offered")
    for (const choice of MODEL_CHOICES) {
      assert.equal(options.includes(choice), true, `${choice} is the code default and must stay selectable`)
    }
  } finally {
    if (previousRoot === undefined) delete process.env.CTRL_ROOT
    else process.env.CTRL_ROOT = previousRoot
    await rm(modelsRoot, { recursive: true, force: true })
  }
})

test("the settings endpoint refuses an unknown key with 400 and a non json body with 415", async () => {
  const unknown = await api("POST", "/api/settings", { values: { notASetting: 1 } })
  assert.equal(unknown.status, 400, unknown.text)
  assert.equal(typeof unknown.json.error, "string")

  const plain = await apiAs("POST", "/api/settings", { values: { maxSearchChars: 3_000 } }, "text/plain")
  assert.equal(plain.status, 415, plain.text)
  assert.deepEqual(plain.json, { error: "content-type must be application/json" })

  const after = await api("GET", "/api/settings")
  const untouched = (after.json.settings as Array<Record<string, any>>).find((entry) => entry.key === "maxSearchChars")
  assert.equal(untouched?.overridden, false, "a refused write must not land")
})

test("GET /api/proposals answers an empty shape and unknown ids 404", async () => {
  const empty = await api("GET", "/api/proposals")
  assert.equal(empty.status, 200, empty.text)
  assert.deepEqual(empty.json, { proposals: [] })

  assert.equal((await api("GET", "/api/proposals/nope")).status, 404)
  assert.equal((await api("POST", "/api/proposals/nope/apply")).status, 404)
  assert.equal((await api("POST", "/api/proposals/nope/discard")).status, 404)
  assert.equal((await api("POST", "/api/proposals")).status, 405)
})

test("GET /api/proposals lists newest first with the fixed proposal shape", async () => {
  await seedProposal({
    id: "older",
    branch: "self/older",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: { typecheck: { ok: true } },
  })
  await seedProposal({
    id: "newer",
    branch: "self/newer",
    createdAt: "2026-02-01T00:00:00.000Z",
    tests: { typecheck: { ok: true } },
  })

  const reply = await api("GET", "/api/proposals")
  assert.equal(reply.status, 200, reply.text)
  const proposals = reply.json.proposals as Array<Record<string, any>>
  assert.deepEqual(proposals.map((proposal) => proposal.id), ["newer", "older"])
  const first = proposals[0] as Record<string, any>
  assert.deepEqual(Object.keys(first).sort(), ["base", "branch", "createdAt", "id", "status", "task", "tests"])
  assert.equal(first.status, "open")
  assert.equal(first.base, "main")
  assert.equal(first.branch, "self/newer")
  assert.deepEqual(first.tests, { typecheck: { ok: true } })
})

test("applying a proposal with red tests answers 409 and keeps it open", async () => {
  await seedProposal({
    id: "red",
    branch: "self/red",
    tests: { typecheck: { ok: false, output: "boom" } },
  })

  const reply = await api("POST", "/api/proposals/red/apply")
  assert.equal(reply.status, 409, reply.text)
  assert.match(reply.json.error, /typecheck/)

  const detail = await api("GET", "/api/proposals/red")
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.proposal.status, "open")
  assert.equal(detail.json.diff, "")
})

test("applying a green proposal merges its branch and schedules a restart", async () => {
  const branch = "self/green"
  await mustGit(fixture.repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(fixture.repo, "green.txt"), "green\n", "utf8")
  await mustGit(fixture.repo, ["add", "-A"])
  await mustGit(fixture.repo, ["commit", "-q", "-m", "green"])
  await mustGit(fixture.repo, ["checkout", "-q", "main"])
  await seedProposal({
    id: "green",
    branch,
    tests: { typecheck: { ok: true }, unit: { ok: true } },
  })

  const restarts = fixture.restarts.length
  const preApply = await api("GET", "/api/proposals/green")
  assert.equal(preApply.status, 200, preApply.text)
  assert.match(preApply.json.diff, /\+green/)

  const reply = await api("POST", "/api/proposals/green/apply")
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(reply.json, { applied: true, restarting: true })
  assert.equal((await readFile(path.join(fixture.repo, "green.txt"), "utf8")).trim(), "green")

  const detail = await api("GET", "/api/proposals/green")
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.proposal.status, "applied")
  assert.equal(detail.json.diff, "")

  const deadline = Date.now() + 3_000
  while (fixture.restarts.length === restarts && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(fixture.restarts.length, restarts + 1)
})

test("discarding a proposal deletes its branch and marks it discarded", async () => {
  const branch = "self/red"
  await mustGit(fixture.repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(fixture.repo, "red.txt"), "red\n", "utf8")
  await mustGit(fixture.repo, ["add", "-A"])
  await mustGit(fixture.repo, ["commit", "-q", "-m", "red"])
  await mustGit(fixture.repo, ["checkout", "-q", "main"])

  const reply = await api("POST", "/api/proposals/red/discard")
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.discarded, true)
  assert.equal(reply.json.proposal.status, "discarded")

  const gone = await git(fixture.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
  assert.equal(gone.ok, false)

  const listed = await api("GET", "/api/proposals")
  const red = (listed.json.proposals as Array<Record<string, any>>).find((proposal) => proposal.id === "red")
  assert.equal(red?.status, "discarded")

  assert.equal((await api("POST", "/api/proposals/green/discard")).status, 409)
})

test("a failed proposal keeps the old detail keys, gains a job id and cannot be applied", async () => {
  await seedProposal({
    id: "failed-one",
    branch: "self/failed-one",
    status: "failed",
    jobId: "20261121T155859Z-failedone",
    tests: { typecheck: { ok: true } },
    createdAt: "2026-03-01T00:00:00.000Z",
  })

  const listed = await api("GET", "/api/proposals")
  assert.equal(listed.status, 200, listed.text)
  const failed = (listed.json.proposals as Array<Record<string, any>>).find((proposal) => proposal.id === "failed-one")
  assert.ok(failed, JSON.stringify(listed.json))
  assert.equal(failed.status, "failed")
  assert.equal(failed.jobId, "20261121T155859Z-failedone")

  const detail = await api("GET", "/api/proposals/failed-one")
  assert.equal(detail.status, 200, detail.text)
  const proposal = detail.json.proposal as Record<string, any>
  for (const key of ["id", "branch", "base", "task", "status", "createdAt", "tests", "jobId"]) {
    assert.ok(key in proposal, `GET /api/proposals/<id> dropped ${key}`)
  }
  assert.equal(proposal.id, "failed-one")
  assert.equal(proposal.branch, "self/failed-one")
  assert.equal(proposal.base, "main")
  assert.equal(proposal.task, "contract failed-one")
  assert.equal(proposal.status, "failed")
  assert.deepEqual(proposal.tests, { typecheck: { ok: true } })
  assert.equal(typeof detail.json.diff, "string")

  const applied = await api("POST", "/api/proposals/failed-one/apply")
  assert.equal(applied.status, 409, applied.text)
  assert.equal(applied.json.error, "proposal failed-one failed verification — it cannot be applied")

  const discarded = await api("POST", "/api/proposals/failed-one/discard")
  assert.equal(discarded.status, 200, discarded.text)
  assert.equal(discarded.json.proposal.status, "discarded")
})

test("the usage ledger counts every model call and buckets it by local day", async () => {
  await seedUsage(1000, 2000)

  const reply = await api("GET", "/api/usage?days=2")
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.days.length, 2)
  assert.ok(reply.json.total.calls >= 2, `expected the turns and the seed, got ${reply.json.total.calls}`)
  assert.ok(reply.json.total.promptTokens >= 1000)
  assert.ok(reply.json.total.completionTokens >= 2000)
  assert.deepEqual(
    reply.json.today,
    {
      calls: reply.json.total.calls,
      promptTokens: reply.json.total.promptTokens,
      completionTokens: reply.json.total.completionTokens,
      cachedTokens: reply.json.total.cachedTokens,
      ms: reply.json.today.ms,
    },
    "every call in a two day window landed today",
  )
  const summed = (reply.json.days as Array<Record<string, any>>).reduce((sum, day) => sum + day.calls, 0)
  assert.equal(summed, reply.json.total.calls)
  assert.ok(reply.json.days.at(-1).promptTokens >= 1000)
})

test("the scheduler budget follows the live override and bills only the uncached tokens", async () => {
  const written = await api("POST", "/api/settings", { values: { schedulerTokenBudget: 1000 } })
  assert.equal(written.status, 200, written.text)

  const loose = await api("GET", "/api/agent")
  const before = loose.json.scheduler
  assert.equal(before.budget, 1000, "the budget must be the live setting override")
  assert.equal(before.paused, false)
  assert.equal(before.reason, null)

  const db = openMemoryDb(memoryDbPath(fixture.running.ctx.agentHome))
  try {
    db.prepare(
      "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok, cached_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)",
    ).run("contract-scheduler-budget", new Date().toISOString(), "scheduler", "fake-model", 5_000, 100, 5, 4_000)
  } finally {
    db.close()
  }

  const reply = await api("GET", "/api/agent")
  assert.equal(reply.status, 200, reply.text)
  const scheduler = reply.json.scheduler
  assert.equal(scheduler.paused, true)
  assert.equal(scheduler.reason, "daily token budget is spent")
  assert.equal(scheduler.budget, 1000)
  assert.equal(scheduler.todayTokens - before.todayTokens, 5_100, "the shown total includes the cached prompt")
  assert.equal(
    scheduler.todayBillableTokens - before.todayBillableTokens,
    1_100,
    "the pause bills prompt minus cache plus completion",
  )
  assert.notEqual(scheduler.todayTokens, scheduler.todayBillableTokens)

  const cleared = await api("DELETE", "/api/settings")
  assert.equal(cleared.status <= 299, true, cleared.text)
  const restored = await api("GET", "/api/agent")
  assert.equal(restored.json.scheduler.budget, 1_000_000, "clearing the override falls back to the code default")
  assert.equal(restored.json.scheduler.paused, false, "the measured spend is well under the default budget")
})

test("GET /api/agent counts every held tick under its reason", async () => {
  const scheduler = fixture.running.ctx.scheduler
  assert.ok(scheduler !== undefined, "the fixture runs with the scheduler on")
  fixture.fake.reset()
  fixture.fake.push({ content: "still holding", delayMs: 3_000 })
  const accepted = await send("hold the dispatcher")
  assert.equal(accepted.status, 202, accepted.text)
  try {
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    const before = scheduler.activity().skipped.turnRunning
    for (let i = 0; i < 5; i += 1) assert.equal(scheduler.tick(), false, "a running turn still blocks")
    const delta = scheduler.activity().skipped.turnRunning - before
    assert.equal(delta, 5, "five held ticks are five counted skips even though they log once")

    const reply = await api("GET", "/api/agent")
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.json.scheduler.skipped.turnRunning, before + 5)
    assert.equal(reply.json.scheduler.lastSkipReason, "turnRunning")
    assert.equal(typeof reply.json.scheduler.lastSkipAt, "number")
    assert.equal(
      typeof reply.json.scheduler.lastTickAt,
      "number",
      "a scheduler held by a running turn still stamps its tick clock, which is not the dispatch clock",
    )
  } finally {
    await settle()
  }
})
