import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { auditMemoryOp, newCompactionOpId } from "../../src/memory/compaction-ops.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { apiRequest } from "../support/http-gateway.ts"

interface Cleaned {
  memory: {
    memories: number | null
    raw: number | null
    compaction: { pendingProposals: number | null }
    metrics: {
      raw: { count: number; chars: number; oldestAt: string | null; oldestAgeMs: number | null }
      live: { count: number; chars: number }
      ratio: { value: number | null; numerator: number; denominator: number; definition: string }
      rejected: Record<string, number | null>
      rollbacks: Record<string, number | null>
      runs: { count: number | null; recent: Array<Record<string, unknown>>; totals: Record<string, number | null> }
      window: Record<string, number | null>
    }
  }
}

const moduleUrl = new URL("../../src/web/public/observe-read.js", import.meta.url).href

const readObserve = ((await import(moduleUrl)) as { readObserve: (value: unknown) => Cleaned }).readObserve

const RAW_ONE = "observe roundtrip raw row one: the sweep starts at 03:00"

const RAW_TWO = "observe roundtrip raw row two: the sweep writes /var/log/sweep.log"

const LIVE_ONE = "observe roundtrip live row: the cache TTL is 300 seconds"

const NOW = new Date("2026-12-08T10:00:00.000Z")

let running: RunningServer

let root = ""

let workspace = ""

function withDb<T>(read: (db: ReturnType<typeof openMemoryDb>) => T): T {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-observe-roundtrip-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-observe-roundtrip-work-"))
  running = await startServer({
    root,
    agent: "observe-roundtrip",
    workspace,
    port: 0,
    host: "127.0.0.1",
    maxSteps: 2,
    dream: false,
    scheduler: { enabled: false },
    selfEdit: { repoRoot: workspace, verifyCommands: ["true"] },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "observe-roundtrip-key",
      PI_DURABLE_BASE_URL: "http://127.0.0.1:9/v1",
      PI_DURABLE_MODEL: "fake-model",
    },
  })
})

after(async () => {
  await running.close()
  await rm(root, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
})

function seed(): { raw: string[]; live: string } {
  return withDb((db) => {
    const raw = [RAW_ONE, RAW_TWO].map((text) => addMemory(db, { text, now: NOW }).memory.id)
    const live = addMemory(db, { text: LIVE_ONE, now: NOW }).memory.id
    const kept = applyCompactionOp(db, { op: "keep", ids: [live] }, { actor: "compactor", now: NOW })
    assert.equal(kept.ok, true)
    db.prepare(
      "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
        "hallucinated, chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) " +
        "VALUES ('run-roundtrip', ?, ?, '[]', 2, 1, 1, 1, 3, 40, 30, 70, 9, 2, 'no-progress', NULL)",
    ).run(NOW.toISOString(), new Date(NOW.getTime() + 60_000).toISOString())
    auditMemoryOp(db, {
      id: newCompactionOpId(new Date(NOW.getTime() + 1000)),
      at: new Date(NOW.getTime() + 1000).toISOString(),
      op: "keep",
      actor: "compactor",
      targets: ["mem-roundtrip-invented"],
      before: [],
      after: [],
      accepted: false,
      rejectReason: "mem-roundtrip-invented is neither in this batch nor recalled this round",
      rejectCode: "invented",
    })
    auditMemoryOp(db, {
      id: newCompactionOpId(new Date(NOW.getTime() + 2000)),
      at: new Date(NOW.getTime() + 2000).toISOString(),
      op: "rollback",
      actor: "human",
      targets: [],
      before: [],
      after: [],
      accepted: true,
    })
    return { raw, live }
  })
}

test("a real observe reply survives the UI cleaner field by field, so the panel cannot go blank in silence", async () => {
  seed()
  const reply = await apiRequest(running.port, "GET", "/api/observe?fresh=1")
  assert.equal(reply.status, 200, reply.text)
  const cleaned = readObserve(reply.json).memory
  assert.ok(cleaned.metrics !== null, "the reply carries a metrics block the panel can paint")

  assert.equal(cleaned.raw, reply.json.memory.raw, "the section raw count is the same number on both sides")
  assert.equal(cleaned.memories, reply.json.memory.memories)
  assert.equal(cleaned.raw, 2)
  assert.equal(cleaned.memories, 3)

  const server = reply.json.memory.metrics
  const metrics = cleaned.metrics
  assert.deepEqual(metrics.raw, { ...server.raw, oldestAt: server.raw.oldestAt })
  assert.equal(metrics.raw.count, 2)
  assert.equal(metrics.raw.chars, RAW_ONE.length + RAW_TWO.length)
  assert.equal(typeof metrics.raw.oldestAgeMs, "number")
  assert.deepEqual(metrics.live, server.live)
  assert.equal(metrics.live.count, 1)
  assert.deepEqual(metrics.ratio, server.ratio)
  assert.equal(metrics.ratio.numerator, LIVE_ONE.length)
  assert.equal(metrics.ratio.denominator, LIVE_ONE.length + RAW_ONE.length + RAW_TWO.length)
  assert.deepEqual(metrics.rejected, server.rejected)
  assert.equal(metrics.rejected.inventedIds, 1, "the invented id the server counted reached the panel")
  assert.equal(metrics.rejected.invented, 1)
  assert.deepEqual(metrics.rollbacks, server.rollbacks)
  assert.equal(metrics.rollbacks.human, 1)
  assert.deepEqual(metrics.window, server.window)
  assert.equal(metrics.window.memoryOps, 500)
  assert.equal(metrics.window.compactionRuns, 200)
  assert.deepEqual(metrics.runs.count, server.runs.count)
  assert.equal(metrics.runs.count, 1)
  assert.deepEqual(metrics.runs.recent, server.runs.recent, "every field of the newest run survives the cleaner")
  assert.equal(metrics.runs.recent[0]?.hallucinated, 3)
  assert.deepEqual(metrics.runs.totals, server.runs.totals)
  assert.equal(metrics.runs.totals.hallucinated, 3)
  assert.deepEqual(cleaned.compaction.pendingProposals, reply.json.memory.compaction.pendingProposals)
})
