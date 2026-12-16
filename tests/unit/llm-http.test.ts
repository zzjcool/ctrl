import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  LLM_HTTP_EVENT_LIMIT,
  recordLlmHttpEvent,
  readLlmHttpErrorAggregates,
  readLlmHttpSummary,
} from "../../src/memory/llm-http.ts"
import { buildCost } from "../../src/server/observe-cost.ts"

test("llm_http_events are capped to the recent window and daily stats aggregate errors", () => {
  const db = openMemoryDb(":memory:")
  try {
    recordLlmHttpEvent(db, {
      ts: "2026-12-16T01:05:00.000Z",
      kind: "focus_actor",
      provider: "any-endpoint",
      model: "m",
      status: 200,
      attempt: 1,
      retries: 0,
      durationMs: 12,
    })
    recordLlmHttpEvent(db, {
      ts: "2026-12-16T01:10:00.000Z",
      kind: "focus_actor",
      provider: "any-endpoint",
      model: "m",
      status: 429,
      attempt: 1,
      retries: 0,
      durationMs: 30,
      errorCode: "14003",
    })
    recordLlmHttpEvent(db, {
      ts: "2026-12-16T02:00:00.000Z",
      kind: "worker",
      provider: "any-endpoint",
      model: "m",
      status: 500,
      attempt: 1,
      retries: 0,
      durationMs: 55,
      errorCode: "upstream",
    })
    recordLlmHttpEvent(db, {
      ts: "2026-12-16T02:01:00.000Z",
      kind: "worker",
      provider: "any-endpoint",
      model: "m",
      status: 200,
      attempt: 2,
      retries: 1,
      durationMs: 20,
    })

    const summary = readLlmHttpSummary(db, "2026-12-16T00", "2026-12-17T00")
    assert.deepEqual(summary, { calls: 4, errors: 2, errors429: 1, retries: 1 })
    const aggregates = readLlmHttpErrorAggregates(db)
    const limited = aggregates.find((row) => row.status === 429)
    assert.deepEqual(limited, {
      status: 429,
      is429: 1,
      errorCode: "14003",
      kind: "focus_actor",
      calls: 1,
      retries: 0,
    })
    const serverError = aggregates.find((row) => row.status === 500)
    assert.equal(serverError?.calls, 1)

    const note = buildCost(db, 1, new Date("2026-12-16T12:00:00.000Z"), "UTC").notes.join("\n")
    assert.match(note, /今日 LLM 上游 HTTP 响应 4 次、错误 2 次（其中 429 1 次）、重试响应 1 次/u)
  } finally {
    db.close()
  }
})

test("llm_http_events keeps only the newest rows", () => {
  const db = openMemoryDb(":memory:")
  try {
    const base = Date.parse("2026-12-16T00:00:00.000Z")
    const total = LLM_HTTP_EVENT_LIMIT + 5
    for (let index = 0; index < total; index += 1) {
      recordLlmHttpEvent(db, {
        ts: new Date(base + index * 1000).toISOString(),
        kind: "focus_actor",
        status: 200,
        attempt: 1,
      })
    }
    const row = db.prepare("SELECT count(*) AS n FROM llm_http_events").get() as { n?: number }
    assert.equal(row.n, LLM_HTTP_EVENT_LIMIT)
    const oldest = db.prepare("SELECT ts FROM llm_http_events ORDER BY rowid ASC LIMIT 1").get() as { ts?: string }
    assert.equal(oldest.ts, new Date(base + 5 * 1000).toISOString())
  } finally {
    db.close()
  }
})
