import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import {
  LLM_REQUEST_RETENTION_DAYS,
  cacheRateOf,
  cleanupLlmRequests,
  ensureLlmRequestsTables,
  focusUsageSummary,
  listLlmRequestsBetween,
  recordLlmRequest,
} from "../../src/memory/llm-requests.ts"
import { rmTreeSync } from "../support/scratch.ts"

function tempDb() {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-llm-storage-"))
  const db = openMemoryDb(memoryDbPath(dir))
  return { dir, db }
}

test("a fresh memory database has the llm_requests and focus_llm_usage tables and indexes", () => {
  const { dir, db } = tempDb()
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('llm_requests', 'focus_llm_usage') ORDER BY name")
      .all()
      .map((row) => String(row.name))
    assert.deepEqual(tables, ["focus_llm_usage", "llm_requests"])
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'llm_requests_%' ORDER BY name")
      .all()
      .map((row) => String(row.name))
    assert.deepEqual(indexes, [
      "llm_requests_agent_ts",
      "llm_requests_focus_ts",
      "llm_requests_job",
      "llm_requests_kind_ts",
      "llm_requests_trigger_ts",
      "llm_requests_ts",
    ])
    const migration = db.prepare("SELECT name FROM schema_migrations WHERE version = 48").get() as { name?: string }
    assert.equal(migration.name, "llm-requests-tables")
    db.exec("DROP TABLE llm_requests;\nDROP TABLE focus_llm_usage;")
    db.close()
    const reopened = openMemoryDb(memoryDbPath(dir))
    try {
      ensureLlmRequestsTables(reopened)
      const recreated = reopened.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'llm_requests'").get() as { n: number }
      assert.equal(Number(recreated.n), 1)
    } finally {
      reopened.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})

test("recordLlmRequest persists every field, clamps cache rate in the summary and ignores a repeated id", () => {
  const { dir, db } = tempDb()
  try {
    const inserted = recordLlmRequest(db, {
      id: "req-1",
      ts: "2026-05-04T10:00:00.000Z",
      kind: "worker",
      agentKind: "worker",
      focusId: "foc-store",
      jobId: "job-store",
      model: "model-a",
      provider: "provider-a",
      inputTokens: 200,
      outputTokens: 50,
      cachedTokens: 80,
      thoughtTokens: 12,
      durationMs: 450,
      ttftMs: 120,
      ok: true,
      httpStatus: 200,
      retries: 1,
      requestId: "request-1",
      responseId: "response-1",
    })
    assert.equal(inserted, true)
    const again = recordLlmRequest(db, {
      id: "req-1",
      ts: "2026-05-04T10:00:01.000Z",
      kind: "worker",
      agentKind: "worker",
      focusId: "foc-store",
      inputTokens: 999,
    })
    assert.equal(again, false)
    const rows = listLlmRequestsBetween(db, Date.parse("2026-05-04T09:00:00.000Z"), Date.parse("2026-05-04T11:00:00.000Z"))
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0], {
      id: "req-1",
      ts: "2026-05-04T10:00:00.000Z",
      kind: "worker",
      agentKind: "worker",
      focusId: "foc-store",
      jobId: "job-store",
      model: "model-a",
      provider: "provider-a",
      inputTokens: 200,
      outputTokens: 50,
      cachedTokens: 80,
      cacheRate: 0.4,
      thoughtTokens: 12,
      totalTokens: 250,
      durationMs: 450,
      ttftMs: 120,
      ok: true,
      error: null,
      httpStatus: 200,
      retries: 1,
      requestId: "request-1",
      responseId: "response-1",
    })
    const summary = focusUsageSummary(db, "foc-store")
    assert.equal(summary.calls, 1)
    assert.equal(summary.inputTokens, 200)
    assert.equal(summary.cacheRate, 0.4)
    assert.equal(summary.durationMs, 450)
    assert.equal(summary.ttftMs, 120)
    assert.equal(cacheRateOf(150, 100), 1)
    assert.equal(cacheRateOf(10, 0), 0)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("llm_requests are pruned after the retention window while the focus rollup stays queryable", () => {
  const { dir, db } = tempDb()
  try {
    const base = Date.parse("2026-05-04T10:00:00.000Z")
    const old = base - (LLM_REQUEST_RETENTION_DAYS + 1) * 86_400_000
    recordLlmRequest(db, {
      id: "old",
      ts: new Date(old).toISOString(),
      kind: "focus_actor",
      agentKind: "focus",
      focusId: "foc-retain",
      inputTokens: 100,
      outputTokens: 10,
      cachedTokens: 50,
      durationMs: 100,
    })
    recordLlmRequest(db, {
      id: "new",
      ts: new Date(base).toISOString(),
      kind: "worker",
      agentKind: "worker",
      focusId: "foc-retain",
      inputTokens: 200,
      outputTokens: 20,
      cachedTokens: 20,
      durationMs: 200,
    })
    const remaining = db.prepare("SELECT id FROM llm_requests ORDER BY id").all().map((row) => String(row.id))
    assert.deepEqual(remaining, ["new"])
    const summary = focusUsageSummary(db, "foc-retain")
    assert.equal(summary.calls, 2)
    assert.equal(summary.inputTokens, 300)
    assert.equal(summary.cacheRate, 0.2333)
    assert.equal(cleanupLlmRequests(db, base), 0)
    recordLlmRequest(db, {
      id: "future",
      ts: new Date(base + (LLM_REQUEST_RETENTION_DAYS + 2) * 86_400_000).toISOString(),
      kind: "worker",
      agentKind: "worker",
      focusId: "other",
      inputTokens: 1,
      outputTokens: 1,
    })
    const after = db.prepare("SELECT id FROM llm_requests ORDER BY id").all().map((row) => String(row.id))
    assert.deepEqual(after, ["future"])
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})
