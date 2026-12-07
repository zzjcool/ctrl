import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { addMemory } from "../../src/memory/memories.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { startFakeLlm } from "../e2e/fake-llm.ts"

interface Reply {
  status: number
  text: string
  json: any
}

function request(port: number, method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers:
          payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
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

const AGENT = "compaction"

let running: RunningServer

let fake: Awaited<ReturnType<typeof startFakeLlm>>

let root = ""

let workspace = ""

function seed(texts: string[]): void {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    for (const text of texts) addMemory(db, { text })
  } finally {
    db.close()
  }
}

function compact(body?: unknown): Promise<Reply> {
  return request(running.port, "POST", "/api/compaction", body)
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-compaction-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-compaction-work-"))
  fake = await startFakeLlm()
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    maxSteps: 2,
    dream: false,
    scheduler: { enabled: false },
    selfEdit: { repoRoot: workspace, verifyCommands: ["true"] },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "compaction-contract-key",
      PI_DURABLE_BASE_URL: fake.url,
      PI_DURABLE_MODEL: "fake-model",
    },
  })
})

after(async () => {
  await running.close()
  await fake.close()
  await rm(root, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
})

test("a forced pass answers with its run summary and lands on the usage and observe surfaces", async () => {
  seed(["deploy runs npm run deploy from /srv/app on port 8080", "the cache TTL is 300 seconds in src/cache/ttl.ts"])
  fake.push({ content: "nothing worth changing" })
  const reply = await compact({ force: true })
  assert.equal(reply.status, 200, reply.text)
  assert.match(String(reply.json.runId), /^run-/u)
  assert.equal(reply.json.stopped, "no-progress")
  assert.equal(reply.json.batch.length, 2)
  assert.equal(reply.json.pending.length, 2)
  assert.equal(reply.json.status.failures, 0)
  assert.equal(reply.json.status.needsAttention, false)
  assert.equal(reply.json.status.last.runId, reply.json.runId)
  assert.equal(reply.json.status.raw, 2)

  const usage = await request(running.port, "GET", "/api/usage?byKind=1")
  assert.equal(usage.status, 200, usage.text)
  assert.equal(usage.json.byKind.compaction.calls, 1, "one row per round: the shared client does not record a second time")
  assert.ok(usage.json.byKind.compaction.promptTokens >= 1)

  const observed = await request(running.port, "GET", "/api/observe?fresh=1")
  assert.equal(observed.status, 200, observed.text)
  const status = observed.json.memory.compaction
  assert.deepEqual(Object.keys(status).sort(), ["claim", "failures", "last", "needsAttention", "raw", "retryAfter", "running"])
  assert.equal(status.last.runId, reply.json.runId)
  assert.equal(status.last.stopped, "no-progress")
  assert.equal(status.running, false)
  assert.equal(observed.json.memory.raw, 2, "the panel still reports the raw backlog")
  const kinds = (observed.json.cost.byKind as Array<{ kind: string; calls: number }>).map((entry) => entry.kind)
  assert.ok(kinds.includes("compaction"), "the cost panel shows the compaction kind next to the others")
})

test("without force the endpoint refuses while the agent is active, and names force", async () => {
  const reply = await compact({})
  assert.equal(reply.status, 409, reply.text)
  assert.match(String(reply.json.error), /force runs it now/u)
})

test("a second pass while one is in flight is refused with 409", async () => {
  fake.reset()
  fake.push({ content: "nothing worth changing", delayMs: 400 })
  const first = compact({ force: true })
  await new Promise((resolve) => setTimeout(resolve, 80))
  const second = await compact({ force: true })
  assert.equal(second.status, 409, second.text)
  assert.match(String(second.json.error), /already in flight/u)
  const settled = await first
  assert.equal(settled.status, 200, settled.text)
})

test("a pass that the model breaks answers 502 with a readable reason", async () => {
  fake.reset()
  const reply = await compact({ force: true })
  assert.equal(reply.status, 502, reply.text)
  assert.match(String(reply.json.error), /^compaction failed: /u)
})

test("the endpoint holds its method and body contract", async () => {
  const wrongMethod = await request(running.port, "GET", "/api/compaction")
  assert.equal(wrongMethod.status, 405, wrongMethod.text)
  const wrongBody = await compact({ force: "yes" })
  assert.equal(wrongBody.status, 400, wrongBody.text)
  assert.match(String(wrongBody.json.error), /force must be true or false/u)
  const observed = await request(running.port, "GET", "/api/observe")
  assert.ok(observed.json.memory.compaction.failures >= 1, "the failed pass left its failure count on the panel")
  assert.equal(observed.json.memory.compaction.needsAttention, false, "one failure is not yet needs_attention")
})
