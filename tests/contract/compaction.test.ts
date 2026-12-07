import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { request as httpRequest, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import type { IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { agentHome, ensureAgent } from "../../src/server/agents.ts"
import { handleCompactionRoute } from "../../src/server/compaction-routes.ts"
import { HttpError } from "../../src/server/http.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { startFakeLlm } from "../support/fake-llm.ts"

interface Reply {
  status: number
  text: string
  json: any
  headers: Record<string, string | string[] | undefined>
}

function request(port: number, method: string, requestPath: string, body?: string): Promise<Reply> {
  const payload = body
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
          resolve({ status: response.statusCode ?? 0, text, json, headers: response.headers })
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
  return request(running.port, "POST", "/api/compaction", body === undefined ? undefined : JSON.stringify(body))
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
  assert.equal(reply.json.status.running, false, "the claim is released before the answer is built")
  assert.equal(reply.json.status.claim, null)
  assert.equal(Object.hasOwn(reply.json.status, "raw"), false, "the status carries no second raw count")

  const usage = await request(running.port, "GET", "/api/usage?byKind=1")
  assert.equal(usage.status, 200, usage.text)
  assert.equal(usage.json.byKind.compaction.calls, 1, "one row per round: the shared client does not record a second time")
  assert.ok(usage.json.byKind.compaction.promptTokens >= 1)

  const observed = await request(running.port, "GET", "/api/observe?fresh=1")
  assert.equal(observed.status, 200, observed.text)
  const status = observed.json.memory.compaction
  assert.deepEqual(Object.keys(status).sort(), ["claim", "failures", "last", "needsAttention", "pendingProposals", "retryAfter", "running"])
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

test("a claim another process holds is refused with 409 and names the pid", async () => {
  fake.reset()
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_claim', ?)").run(
      JSON.stringify({ token: "claim-other-process", pid: 5150, startedAt: new Date().toISOString() }),
    )
  } finally {
    db.close()
  }
  const reply = await compact({ force: true })
  assert.equal(reply.status, 409, reply.text)
  assert.match(String(reply.json.error), /another compaction is running: pid 5150/u)
  const cleaned = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    cleaned.prepare("DELETE FROM meta WHERE key = 'compaction_claim'").run()
  } finally {
    cleaned.close()
  }
})

test("a locked memory database answers 503 instead of pretending somebody else is compacting", async () => {
  fake.reset()
  const held = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  const server = running.ctx.memory.handle()
  try {
    server?.exec("PRAGMA busy_timeout = 0")
    held.exec("BEGIN IMMEDIATE")
    const reply = await compact({ force: true })
    assert.equal(reply.status, 503, reply.text)
    assert.match(String(reply.json.error), /memory database is busy/u)
  } finally {
    held.exec("ROLLBACK")
    server?.exec("PRAGMA busy_timeout = 4000")
    held.close()
  }
  const observed = await request(running.port, "GET", "/api/observe")
  assert.equal(observed.status, 200, "the server keeps serving after the lock let go")
})

test("an unavailable memory database answers 503 instead of claiming a run", async () => {
  const response = {} as ServerResponse
  const request = Readable.from([JSON.stringify({ force: true })]) as unknown as IncomingMessage
  const ctx = { memory: { handle: () => undefined } } as unknown as AppContext
  await assert.rejects(
    () => handleCompactionRoute(request, response, ctx, "POST"),
    (error: unknown) => error instanceof HttpError && error.status === 503,
  )
})

test("the endpoint holds its method, its allow header and its body contract", async () => {
  const wrongMethod = await request(running.port, "GET", "/api/compaction")
  assert.equal(wrongMethod.status, 405, wrongMethod.text)
  assert.equal(wrongMethod.headers.allow, "POST")
  const wrongBody = await compact({ force: "yes" })
  assert.equal(wrongBody.status, 400, wrongBody.text)
  assert.match(String(wrongBody.json.error), /force must be true or false/u)
  const broken = await request(running.port, "POST", "/api/compaction", "{not json")
  assert.equal(broken.status, 400, broken.text)
  assert.match(String(broken.json.error), /invalid JSON request body/u)
  const notAnObject = await request(running.port, "POST", "/api/compaction", JSON.stringify("force"))
  assert.equal(notAnObject.status, 400, notAnObject.text)
  assert.match(String(notAnObject.json.error), /request body must be a JSON object/u)
  const observed = await request(running.port, "GET", "/api/observe")
  assert.ok(observed.json.memory.compaction.failures >= 1, "the failed pass left its failure count on the panel")
  assert.equal(observed.json.memory.compaction.needsAttention, false, "one failure is not yet needs_attention")
})

async function waitFor(what: string, ready: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await ready()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`timed out waiting for ${what}`)
}

function withDb<T>(home: string, read: (db: ReturnType<typeof openMemoryDb>) => T): T {
  const db = openMemoryDb(memoryDbPath(home))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

test("the background loop compacts a backlog with no caller at all, and then holds its cooldown", async () => {
  const autoRoot = await mkdtemp(path.join(tmpdir(), "ctrl-compaction-auto-root-"))
  const autoWork = await mkdtemp(path.join(tmpdir(), "ctrl-compaction-auto-work-"))
  const autoFake = await startFakeLlm()
  ensureAgent({ root: autoRoot, name: "auto", cwd: autoWork, model: "fake-model" })
  const home = agentHome(autoRoot, "auto")
  const stale = new Date(Date.now() - 4 * 3_600_000).toISOString()
  withDb(home, (db) => {
    for (const text of ["deploy runs npm run deploy from /srv/app on port 8080", "the cache TTL is 300 seconds"]) {
      addMemory(db, { text })
    }
    db.prepare("UPDATE memories SET created_at = ? WHERE state = 'raw'").run(stale)
  })
  autoFake.push({ content: "nothing worth changing" })
  const auto = await startServer({
    root: autoRoot,
    agent: "auto",
    workspace: autoWork,
    port: 0,
    host: "127.0.0.1",
    maxSteps: 2,
    dream: true,
    dreamIdleMs: 1,
    dreamIntervalMs: 50,
    scheduler: { enabled: false },
    selfEdit: { repoRoot: autoWork, verifyCommands: ["true"] },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "compaction-auto-key",
      PI_DURABLE_BASE_URL: autoFake.url,
      PI_DURABLE_MODEL: "fake-model",
    },
  })
  try {
    await waitFor("the background tick to finish its run", () =>
      withDb(home, (db) => {
        const row = db.prepare("SELECT stopped FROM compaction_runs").all() as Array<Record<string, unknown>>
        return row.length === 1 && String(row[0]?.stopped) !== "running"
      }),
    )
    const run = withDb(home, (db) => db.prepare("SELECT id, stopped, rounds FROM compaction_runs").get())
    assert.equal(run?.stopped, "no-progress")
    assert.equal(Number(run?.rounds), 1)
    const usage = withDb(home, (db) =>
      db.prepare("SELECT kind, prompt_tokens FROM usage WHERE kind = 'compaction'").all() as Array<Record<string, unknown>>,
    )
    assert.equal(usage.length, 1, "the background pass records its usage once, not once per client wrapper")
    assert.equal(Number(usage[0]?.prompt_tokens), 1)

    await waitFor("the claim to be released", async () => {
      const seen = await request(auto.port, "GET", "/api/observe?fresh=1")
      return seen.json.memory.compaction.last !== null && seen.json.memory.compaction.running === false
    })
    const observed = await request(auto.port, "GET", "/api/observe?fresh=1")
    assert.equal(observed.json.memory.compaction.last.runId, run?.id)
    assert.equal(observed.json.memory.compaction.claim, null)
    await new Promise((resolve) => setTimeout(resolve, 400))
    const rows = withDb(home, (db) => Number(db.prepare("SELECT count(*) AS n FROM compaction_runs").get()?.n ?? 0))
    assert.equal(rows, 1, "the cooldown keeps the next ten ticks from starting a second pass")
  } finally {
    await auto.close()
    await autoFake.close()
    await rm(autoRoot, { recursive: true, force: true })
    await rm(autoWork, { recursive: true, force: true })
  }
})
