import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, beforeEach, test } from "node:test"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { memoryCatalogueLine } from "../../src/memory/recall.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { FAKE_DRAINED, type FakeLlm, startFakeLlm } from "../support/fake-llm.ts"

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
        headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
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

const AGENT = "memory-loop"

const MEMORY_TEXT = "灰发部署只在夜间窗口，白天不切流量（src/deploy/rollout.ts 的 canary 300 秒）"

let running: RunningServer

let fake: FakeLlm

let root = ""

let workspace = ""

interface Stream {
  events: SessionEvent[]
  total: number
  since: number
  turn: { running: boolean }
}

function withDb<T>(read: (db: ReturnType<typeof openMemoryDb>) => T): T {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function api(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return request(running.port, method, requestPath, body)
}

async function snapshot(): Promise<Stream> {
  const reply = await api("GET", "/api/agent/events?since=0")
  assert.equal(reply.status, 200, reply.text)
  return reply.json as Stream
}

async function settle(timeoutMs = 10_000): Promise<Stream> {
  const deadline = Date.now() + timeoutMs
  let quietSince = 0
  let lastTotal = -1
  for (;;) {
    const view = await snapshot()
    if (view.turn.running) {
      quietSince = 0
    } else if (view.total !== lastTotal || quietSince === 0) {
      lastTotal = view.total
      quietSince = Date.now()
    } else if (Date.now() - quietSince > 150) {
      return view
    }
    if (Date.now() > deadline) throw new Error("the turn did not finish in time")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function toolResults(events: SessionEvent[], name: string): string[] {
  const out: string[] = []
  for (const event of events) {
    if (event.type !== "tool_result") continue
    const data = event.data as Record<string, unknown>
    if (String(data.name ?? "") !== name) continue
    out.push(String(data.output ?? ""))
  }
  return out
}

async function turn(text: string): Promise<SessionEvent[]> {
  const before = (await snapshot()).events.length
  const reply = await api("POST", "/api/agent/messages", { text })
  assert.equal(reply.status, 202, reply.text)
  const settled = await settle()
  return settled.events.slice(before)
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-memory-loop-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-memory-loop-work-"))
  fake = await startFakeLlm()
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    maxSteps: 6,
    dream: false,
    scheduler: { enabled: false },
    selfEdit: { repoRoot: workspace, verifyCommands: ["true"] },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "memory-loop-key",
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

beforeEach(() => {
  fake.reset()
})

afterEach(() => {
  assert.deepEqual(
    fake.drains.map((drain) => drain.messages.at(-1)),
    [],
    FAKE_DRAINED,
  )
})

test("remember writes raw, a compaction folds it live, recall reads it back and the prompt tail names it", async () => {
  fake.push({ toolCalls: [{ name: "remember", arguments: { kind: "fact", text: MEMORY_TEXT } }] })
  fake.push({ content: "记下了。" })
  const written = await turn("记住：灰发部署只在夜间窗口")
  const writes = written.filter((event) => event.type === "memory_write")
  assert.equal(writes.length, 1, "the remember tool appends one memory_write event")

  const rawRows = withDb((db) => db.prepare("SELECT id, state, text FROM memories").all() as Array<Record<string, unknown>>)
  assert.equal(rawRows.length, 1)
  const memoryId = String(rawRows[0]?.id ?? "")
  assert.equal(rawRows[0]?.state, "raw", "a remember tool call lands in raw, never live")
  const listed = await api("GET", "/api/memories?all=1")
  assert.equal(listed.status, 200, listed.text)
  const listedRow = listed.json.memories.find((row: any) => row.id === memoryId)
  assert.equal(listedRow.state, "raw")

  const beforePanel = await api("GET", "/api/observe?fresh=1")
  assert.equal(beforePanel.json.memory.raw, 1)
  assert.equal(beforePanel.json.memory.metrics.raw.count, 1, "the metric backlog matches the real raw rows")
  assert.equal(beforePanel.json.memory.metrics.live.count, 0)
  assert.equal(beforePanel.json.memory.metrics.runs.count, 0, "nothing compacted yet")

  fake.push({ toolCalls: [{ name: "memory_keep", arguments: { ids: [memoryId] } }] })
  fake.push({ content: "nothing else worth changing" })
  const compacted = await api("POST", "/api/compaction", { force: true })
  assert.equal(compacted.status, 200, compacted.text)
  assert.equal(compacted.json.opsAccepted, 1)
  assert.equal(compacted.json.pending.length, 0)
  const folded = withDb((db) => db.prepare("SELECT state FROM memories WHERE id = ?").get(memoryId)?.state)
  assert.equal(folded, "live", "the keep op really moved the row")
  const run = withDb((db) => db.prepare("SELECT stopped, ops_accepted, hallucinated FROM compaction_runs ORDER BY rowid DESC LIMIT 1").get() as Record<string, unknown>)
  assert.equal(run.stopped, "batch-empty", "the only raw row was folded, so the batch ran dry")
  assert.equal(Number(run.ops_accepted), 1)
  assert.equal(Number(run.hallucinated), 0)
  const ops = withDb((db) => db.prepare("SELECT op, actor, accepted FROM memory_ops").all() as Array<Record<string, unknown>>)
  assert.equal(ops.length, 1)
  assert.equal(ops[0]?.op, "keep")
  assert.equal(ops[0]?.actor, "compactor")
  assert.equal(Number(ops[0]?.accepted), 1)

  const afterPanel = await api("GET", "/api/observe?fresh=1")
  assert.equal(afterPanel.json.memory.raw, 0)
  assert.equal(afterPanel.json.memory.metrics.raw.count, 0, "the backlog is empty because the row is live now")
  assert.equal(afterPanel.json.memory.metrics.live.count, 1)
  assert.equal(afterPanel.json.memory.metrics.live.chars, MEMORY_TEXT.length)
  assert.equal(afterPanel.json.memory.metrics.ratio.value, 1, "every active character is folded now")
  assert.equal(afterPanel.json.memory.metrics.runs.count, 1)
  assert.equal(afterPanel.json.memory.metrics.runs.totals.opsAccepted, 1)
  assert.equal(afterPanel.json.memory.metrics.rollbacks.total, 0)
  const usage = await api("GET", "/api/usage?byKind=1")
  assert.equal(usage.json.byKind.compaction.calls >= 1, true, "the compaction round is billed to the compaction kind")

  fake.push({ toolCalls: [{ name: "recall", arguments: { mode: "grep", pattern: "灰发 部署" } }] })
  fake.push({ content: "看到了。" })
  const recalled = await turn("灰发部署的事还记得吗")
  const hits = toolResults(recalled, "recall")
  assert.equal(hits.length, 1, "the recall tool answered")
  assert.match(hits[0] ?? "", new RegExp(memoryId, "u"), "the folded row is what grep finds")
  assert.match(hits[0] ?? "", /live/u, "and it reports the folded state")

  const catalogue = withDb((db) => memoryCatalogueLine(db))
  assert.match(catalogue, /fact 1/u)
  assert.match(catalogue, /未整理 0/u)
  fake.push({ content: "好的。" })
  await turn("随便说一句")
  const injected = JSON.stringify(fake.bodies.at(-1) ?? {})
  assert.match(injected, /记忆库：/u, "the prompt tail carries the memory catalogue line")
  assert.match(injected, /fact 1/u)
  assert.match(injected, /未整理 0/u)
})

test("a human rollback from the panel puts the row back in raw and the panel says so", async () => {
  const created = await api("POST", "/api/memories", { text: "the cache TTL is 300 seconds", kind: "fact" })
  assert.equal(created.status, 201, created.text)
  const memoryId = String(created.json.memory.id ?? "")
  withDb((db) => {
    const applied = applyCompactionOp(db, { op: "keep", ids: [memoryId] }, { actor: "compactor", now: new Date() })
    assert.equal(applied.ok, true)
  })
  const history = await api("GET", `/api/memories/${memoryId}/ops`)
  assert.equal(history.status, 200, history.text)
  const keep = history.json.ops.find((op: any) => op.op === "keep")
  assert.ok(keep !== undefined, "the keep op is in the row's history")
  const rolled = await api("POST", `/api/memory-ops/${keep.id}/rollback`)
  assert.equal(rolled.status, 200, rolled.text)
  assert.equal(rolled.json.rollback.replayed, 1)
  const state = withDb((db) => db.prepare("SELECT state FROM memories WHERE id = ?").get(memoryId)?.state)
  assert.equal(state, "raw", "the human rollback undoes the compaction")
  const audit = withDb((db) => db.prepare("SELECT actor FROM memory_ops WHERE op = 'rollback'").all() as Array<Record<string, unknown>>)
  assert.equal(audit.length, 1)
  assert.equal(audit[0]?.actor, "human")
  const panel = await api("GET", "/api/observe?fresh=1")
  assert.equal(panel.json.memory.metrics.raw.count, 1, "the rolled back row is the only raw one")
  assert.equal(panel.json.memory.metrics.rollbacks.human, 1)
  assert.equal(panel.json.memory.raw, 1, "the panel's own raw count follows the rollback")
  assert.equal(panel.json.memory.metrics.raw.chars, "the cache TTL is 300 seconds".length)
})
