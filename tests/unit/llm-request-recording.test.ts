import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { LlmHttpError } from "../../src/engine/llm-failures.ts"
import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmResponse } from "../../src/engine/types.ts"
import { runCompaction } from "../../src/memory/compaction.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { llmProviderLabel } from "../../src/memory/llm-requests.ts"
import { createRecordingLlm } from "../../src/memory/usage.ts"
import { DaemonWorkerHost } from "../../src/runtime/inprocess-worker.ts"
import type { WorkerRunSpec, WorkerSessionFactory, WorkerSessionLike } from "../../src/runtime/inprocess-worker.ts"
import { rmTreeSync } from "../support/scratch.ts"
import { closeFixture, failingLlm, newFixture, reply, scriptedLlm } from "./compaction-fixture.ts"
import { addMemory } from "../../src/memory/memories.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {

    }
  }
  for (const dir of dirs.splice(0)) rmTreeSync(dir)
})

function makeDb(): DatabaseSync {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-llm-rec-"))
  dirs.push(home)
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function requestRows(db: DatabaseSync): Array<Record<string, unknown>> {
  return db.prepare("SELECT * FROM llm_requests ORDER BY rowid ASC").all() as Array<Record<string, unknown>>
}

function answer(usage: Record<string, unknown>, text = "done"): LlmResponse {
  return { text, toolCalls: [], usage, finishReason: "stop" } as unknown as LlmResponse
}

function fakeClient(
  complete: (req: LlmCompleteRequest) => Promise<LlmResponse>,
  stream?: (req: LlmCompleteRequest, onDelta: LlmDelta) => Promise<LlmResponse>,
): LlmClient {
  return { model: "test-model", complete, ...(stream === undefined ? {} : { completeStream: stream }) }
}

test("the recording wrapper writes a successful main llm request row", async () => {
  const db = makeDb()
  const response = answer({ promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 40, thoughtTokens: 9 })
  const wrapped = createRecordingLlm(
    fakeClient(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return response
    }),
    { db, kind: "turn", focusId: "foc-main", jobId: "job-main", provider: "test-provider" },
  )
  const out = await wrapped.complete({ messages: [{ role: "user", content: "hi" }] })
  assert.equal(out, response)
  const rows = requestRows(db)
  assert.equal(rows.length, 1)
  const row = rows[0] as Record<string, unknown>
  assert.equal(row.kind, "turn")
  assert.equal(row.agent_kind, "main")
  assert.equal(row.focus_id, "foc-main")
  assert.equal(row.job_id, "job-main")
  assert.equal(row.model, "test-model")
  assert.equal(row.provider, "test-provider")
  assert.equal(row.input_tokens, 100)
  assert.equal(row.output_tokens, 20)
  assert.equal(row.cached_tokens, 40)
  assert.equal(row.cache_rate, 0.4)
  assert.equal(row.thought_tokens, 9)
  assert.equal(row.total_tokens, 120)
  assert.ok(Number(row.duration_ms) >= 5)
  assert.equal(row.ttft_ms, null)
  assert.equal(row.ok, 1)
  assert.equal(row.error, null)
  assert.equal(row.http_status, 200)
  assert.equal(row.retries, 0)
  const usage = db.prepare("SELECT kind, prompt_tokens, completion_tokens, cached_tokens FROM usage").all()
  assert.equal(usage.length, 1)
})

test("completeStream records ttft and cached tokens on the request row", async () => {
  const db = makeDb()
  const stream = async (_req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse> => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    onDelta("hello")
    await new Promise((resolve) => setTimeout(resolve, 5))
    return answer({ promptTokens: 50, completionTokens: 10, totalTokens: 60, cacheReadTokens: 25 })
  }
  const wrapped = createRecordingLlm(fakeClient(async () => answer({}), stream), { db, kind: "focus_actor" })
  const out = await wrapped.completeStream?.({ messages: [{ role: "user", content: "hi" }] }, () => undefined)
  assert.equal(out?.text, "done")
  const row = requestRows(db)[0] as Record<string, unknown>
  assert.equal(row.agent_kind, "focus")
  assert.equal(row.kind, "focus_actor")
  assert.equal(row.cached_tokens, 25)
  assert.equal(row.cache_rate, 0.5)
  assert.ok(typeof row.ttft_ms === "number" && (row.ttft_ms as number) >= 0)
  assert.equal(row.provider, llmProviderLabel())
})

test("a failed call records status retries and the mapped agent kind without changing usage", async () => {
  const db = makeDb()
  const cause = new LlmHttpError(429, "http://llm/v1/chat/completions", "rate limited")
  const boom = new Error("LLM request failed after 3 attempts: HTTP 429", { cause })
  const wrapped = createRecordingLlm(
    fakeClient(async () => {
      throw boom
    }),
    { db, kind: "dream", focusId: "foc-fail", jobId: "job-fail", provider: "fail-provider" },
  )
  await assert.rejects(
    wrapped.complete({ messages: [{ role: "user", content: "hi" }] }),
    (error: unknown) => error === boom,
  )
  const rows = requestRows(db)
  assert.equal(rows.length, 1)
  const row = rows[0] as Record<string, unknown>
  assert.equal(row.kind, "dream")
  assert.equal(row.agent_kind, "other")
  assert.equal(row.focus_id, "foc-fail")
  assert.equal(row.job_id, "job-fail")
  assert.equal(row.provider, "fail-provider")
  assert.equal(row.ok, 0)
  assert.match(String(row.error), /failed after 3 attempts/)
  assert.equal(row.http_status, 429)
  assert.equal(row.retries, 2)
  assert.equal(row.input_tokens, 0)
  assert.equal(row.total_tokens, 0)
  const usage = db.prepare("SELECT kind, ok, prompt_tokens FROM usage").all() as Array<Record<string, unknown>>
  assert.equal(usage.length, 1)
  assert.equal(usage[0]?.kind, "dream")
  assert.equal(usage[0]?.ok, 0)
  assert.equal(usage[0]?.prompt_tokens, 0)
})

test("a direct LlmHttpError failure records its status", async () => {
  const db = makeDb()
  const boom = new LlmHttpError(503, "http://llm/v1/chat/completions", "overloaded")
  const wrapped = createRecordingLlm(
    fakeClient(async () => {
      throw boom
    }),
    { db, kind: "scheduler" },
  )
  await assert.rejects(wrapped.complete({ messages: [{ role: "user", content: "hi" }] }), (error: unknown) => error === boom)
  const row = requestRows(db)[0] as Record<string, unknown>
  assert.equal(row.agent_kind, "main")
  assert.equal(row.ok, 0)
  assert.equal(row.http_status, 503)
  assert.equal(row.retries, 0)
  assert.match(String(row.error), /HTTP 503/)
})

test("compaction metered llm writes a compaction request row and keeps round usage", async () => {
  const fixture = newFixture("ctrl-llm-rec-compaction-")
  try {
    addMemory(fixture.db, { text: "deploy runs npm run deploy from /srv/app on port 8080", now: new Date("2026-01-01T00:00:00Z") })
    const scripted = scriptedLlm([reply("done")])
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home })
    const rows = requestRows(fixture.db)
    assert.equal(rows.length, 1)
    const row = rows[0] as Record<string, unknown>
    assert.equal(row.kind, "compaction")
    assert.equal(row.agent_kind, "compaction")
    assert.equal(row.focus_id, null)
    assert.equal(row.job_id, `compaction:${summary.runId}`)
    assert.equal(row.model, "fake-model")
    assert.equal(row.provider, llmProviderLabel())
    assert.equal(row.input_tokens, 7)
    assert.equal(row.output_tokens, 5)
    assert.equal(row.cached_tokens, 0)
    assert.equal(row.total_tokens, 12)
    assert.equal(row.ttft_ms, null)
    assert.equal(row.ok, 1)
    assert.equal(row.retries, 0)
    assert.ok(Number(row.duration_ms) >= 0)
    const usage = fixture.db
      .prepare("SELECT kind, prompt_tokens, completion_tokens, ok FROM usage WHERE kind = 'compaction'")
      .all() as Array<Record<string, unknown>>
    assert.equal(usage.length, 1)
    assert.equal(usage[0]?.prompt_tokens, 7)
    assert.equal(usage[0]?.completion_tokens, 5)
    assert.equal(usage[0]?.ok, 1)
  } finally {
    closeFixture(fixture)
  }
})

test("a failing compaction llm records a failed request row and rethrows", async () => {
  const fixture = newFixture("ctrl-llm-rec-compaction-fail-")
  try {
    addMemory(fixture.db, { text: "deploy runs npm run deploy from /srv/app on port 8080", now: new Date("2026-01-01T00:00:00Z") })
    const failing = failingLlm("the model timed out")
    const summary = await runCompaction({ db: fixture.db, llm: failing.llm, home: fixture.home, cwd: fixture.home })
    assert.equal(summary.stopped, "failed")
    const rows = requestRows(fixture.db)
    assert.equal(rows.length, 1)
    const row = rows[0] as Record<string, unknown>
    assert.equal(row.kind, "compaction")
    assert.equal(row.agent_kind, "compaction")
    assert.equal(row.ok, 0)
    assert.match(String(row.error), /the model timed out/)
    assert.equal(row.http_status, null)
    assert.equal(row.retries, 0)
    const usage = fixture.db
      .prepare("SELECT ok, prompt_tokens FROM usage WHERE kind = 'compaction'")
      .all() as Array<Record<string, unknown>>
    assert.equal(usage.length, 1)
    assert.equal(usage[0]?.ok, 0)
  } finally {
    closeFixture(fixture)
  }
})

interface WorkerRowEvent {
  event: Record<string, unknown>
  delayMs?: number
}

class FakeWorkerSession implements WorkerSessionLike {
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>()
  private readonly script: WorkerRowEvent[]

  constructor(script: WorkerRowEvent[]) {
    this.script = script
  }

  private emit(event: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener(event as unknown as AgentSessionEvent)
  }

  async prompt(): Promise<void> {
    for (const item of this.script) {
      if (item.delayMs !== undefined && item.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, item.delayMs))
      }
      this.emit(item.event)
    }
  }

  async steer(): Promise<void> {}

  async followUp(): Promise<void> {}

  async abort(): Promise<void> {}

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    this.listeners.clear()
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    if (check()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function readRequestRows(file: string): Array<Record<string, unknown>> {
  const db = openMemoryDb(file)
  try {
    return requestRows(db)
  } finally {
    db.close()
  }
}

function workerScript(): WorkerRowEvent[] {
  return [
    { event: { type: "turn_start" } },
    {
      delayMs: 5,
      event: {
        type: "compaction_end",
        reason: "threshold",
        aborted: true,
        model: "aborted-model",
        result: { usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0 } },
      },
    },
    {
      event: {
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        model: "compact-model",
        result: { usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 30, reasoning: 7 } },
      },
    },
    {
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          usage: { input: 20, output: 7, cacheRead: 4, cacheWrite: 6, reasoning: 3 },
          model: "fake-model",
          provider: "custom-provider",
        },
      },
    },
    {
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 },
          model: "fake-model",
          stopReason: "error",
          errorMessage: "upstream failed",
        },
      },
    },
    { event: { type: "turn_end" } },
  ]
}

test("in-process workers write worker and compaction request rows to the shared memory db", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-llm-rec-worker-"))
  const agentHome = path.join(root, "home")
  mkdirSync(agentHome, { recursive: true })
  const file = memoryDbPath(agentHome)
  const seed = openMemoryDb(file)
  seed.close()
  const jobId = "20260101T000000Z-worker1"
  const factory: WorkerSessionFactory = async () => new FakeWorkerSession(workerScript())
  let settled = false
  const host = new DaemonWorkerHost(factory, {} as never, () => {
    settled = true
  })
  try {
    const spec: WorkerRunSpec = {
      jobId,
      focusId: "foc-worker",
      cwd: root,
      task: "record requests",
      readOnly: false,
      sessionDir: path.join(agentHome, "session"),
      logPath: path.join(agentHome, "worker.log"),
      memoryDbPath: file,
    }
    const started = await host.start(spec)
    assert.equal(started.ok, true)
    await waitFor(() => settled, "worker settle")
    const rows = readRequestRows(file)
    assert.equal(rows.length, 3)
    const compaction = rows[0] as Record<string, unknown>
    assert.equal(compaction.kind, "worker_compaction")
    assert.equal(compaction.agent_kind, "compaction")
    assert.equal(compaction.focus_id, "foc-worker")
    assert.equal(compaction.job_id, jobId)
    assert.equal(compaction.model, "compact-model")
    assert.equal(compaction.provider, "pi")
    assert.equal(compaction.input_tokens, 180)
    assert.equal(compaction.output_tokens, 20)
    assert.equal(compaction.cached_tokens, 50)
    assert.equal(compaction.cache_rate, 0.2778)
    assert.equal(compaction.thought_tokens, 7)
    assert.equal(compaction.total_tokens, 200)
    assert.equal(compaction.ttft_ms, null)
    assert.equal(compaction.ok, 1)
    assert.equal(compaction.retries, 0)
    assert.ok(Number(compaction.duration_ms) >= 0)
    assert.equal(String(compaction.id).startsWith(`worker:${jobId}:`), true)
    const worker = rows[1] as Record<string, unknown>
    assert.equal(worker.kind, "worker")
    assert.equal(worker.agent_kind, "worker")
    assert.equal(worker.focus_id, "foc-worker")
    assert.equal(worker.job_id, jobId)
    assert.equal(worker.model, "fake-model")
    assert.equal(worker.provider, "custom-provider")
    assert.equal(worker.input_tokens, 30)
    assert.equal(worker.output_tokens, 7)
    assert.equal(worker.cached_tokens, 4)
    assert.equal(worker.cache_rate, 0.1333)
    assert.equal(worker.thought_tokens, 3)
    assert.equal(worker.total_tokens, 37)
    assert.equal(worker.ok, 1)
    assert.equal(worker.http_status, 200)
    assert.equal(worker.retries, 0)
    const failed = rows[2] as Record<string, unknown>
    assert.equal(failed.kind, "worker")
    assert.equal(failed.ok, 0)
    assert.equal(failed.error, "upstream failed")
    assert.equal(failed.input_tokens, 5)
    assert.equal(failed.output_tokens, 1)
    assert.equal(failed.total_tokens, 6)
    assert.notEqual(String(failed.id), String(worker.id))
  } finally {
    await host.closeAll("test")
    rmTreeSync(root)
  }
})
