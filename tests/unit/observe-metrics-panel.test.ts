import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, resetRequests, respondWith } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const app = await loadApp()

function isElement(value: unknown): value is FakeElement {
  return Boolean(value) && typeof value === "object" && typeof (value as FakeElement).className === "string"
}

function flat(value: unknown): string {
  if (!isElement(value)) return ""
  const parts = [typeof value.textContent === "string" ? value.textContent : ""]
  for (const child of Array.isArray(value.children) ? value.children : []) parts.push(flat(child))
  return parts.filter((part) => part !== "").join(" ").trim()
}

function ring(): FakeElement {
  const found = element("observe-ring")
  assert.ok(found !== undefined, "index.html carries the memory ring")
  return found
}

function ringText(): string {
  return flat(ring())
}

function sayLines(): FakeElement[] {
  return ring().querySelectorAll(".observe-say") as FakeElement[]
}

function metrics(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    raw: { count: 3, chars: 300, oldestAt: "2026-05-01T03:30:00.000Z", oldestAgeMs: 10_800_000 },
    live: { count: 7, chars: 700 },
    ratio: { value: 0.7, numerator: 700, denominator: 1000, definition: "liveChars / (rawChars + liveChars)" },
    rejected: { visibility: 2, anchors: 1, inventedIds: 4 },
    rollbacks: { total: 3, human: 2, agent: 1 },
    runs: {
      count: 2,
      recent: [
        { runId: "run-b", startedAt: "2026-05-01T05:00:00.000Z", endedAt: "2026-05-01T05:01:00.000Z", stopped: "no-progress", rounds: 3, opsAccepted: 4, opsRejected: 2, digested: 3, hallucinated: 1, charsIn: 900, charsOut: 800, tokensIn: 1200, tokensOut: 300 },
        { runId: "run-a", startedAt: "2026-05-01T04:00:00.000Z", endedAt: "2026-05-01T04:01:00.000Z", stopped: "batch-empty", rounds: 1, opsAccepted: 2, opsRejected: 0, digested: 2, hallucinated: 0, charsIn: 500, charsOut: 400, tokensIn: 600, tokensOut: 100 },
      ],
      totals: { runs: 2, rounds: 4, opsAccepted: 6, opsRejected: 2, digested: 5, hallucinated: 1, charsIn: 1400, charsOut: 1200, tokensIn: 1800, tokensOut: 400 },
    },
    ...overrides,
  }
}

function payload(metricBlock: Record<string, any> | null): Record<string, unknown> {
  return {
    generatedAt: "2026-05-01T06:30:00.000Z",
    days: 7,
    verdict: { level: "ok", items: [] },
    cost: null,
    scheduler: null,
    latency: null,
    memory: {
      memories: 10,
      raw: 3,
      edges: 0,
      summaries: 0,
      compaction: { running: false, claim: null, failures: 0, needsAttention: false, pendingProposals: 2, retryAfter: null, last: null },
      ...(metricBlock === null ? {} : { metrics: metricBlock }),
    },
    queue: null,
    anomalies: null,
  }
}

async function paint(metricBlock: Record<string, any> | null): Promise<void> {
  respondWith(() => reply(payload(metricBlock)))
  resetRequests()
  assert.equal(await app.refreshObserve(), true)
}

test("the panel states the backlog, the ratio and its two numbers", async () => {
  await paint(metrics())
  const text = ringText()
  assert.match(text, /raw 积压 3 条 · 300 字 · 最老/u)
  assert.match(text, /live 7 条 · 700 字/u)
  assert.match(text, /压缩比 70\.0%/u)
  assert.match(text, /分子 live 字符 700/u)
  assert.match(text, /分母 raw\+live 字符 1,000/u)
  assert.match(text, /待批提案 2/u, "the compaction line counts the pending proposals")
})

test("the panel names hallucinated ids, the rejections behind them and the rollbacks", async () => {
  await paint(metrics())
  const text = ringText()
  assert.match(text, /幻觉 id 4/u)
  assert.match(text, /可见集\/锚点拒绝 2 \/ 1 op/u)
  assert.match(text, /回滚 3（人工 2 · agent 1）/u)
})

test("the panel shows the newest run and the totals in the same line shape", async () => {
  await paint(metrics())
  const text = ringText()
  assert.match(text, /最近一轮 无进展 · 回合 3/u)
  assert.match(text, /接受\/拒绝 4 \/ 2/u)
  assert.match(text, /消化 3/u)
  assert.match(text, /token 进\/出 1\.2k \/ 300/u)
  assert.match(text, /合计轮次 2/u)
  assert.match(text, /幻觉 id 1/u)
})

test("a library that never compacted says so, and a zero live share is a dash", async () => {
  await paint(
    metrics({
      ratio: { value: null, numerator: 0, denominator: 0, definition: "liveChars / (rawChars + liveChars)" },
      rollbacks: { total: 0, human: 0, agent: 0 },
      runs: { count: 0, recent: [], totals: { runs: 0, rounds: 0, opsAccepted: 0, opsRejected: 0, digested: 0, hallucinated: 0, charsIn: 0, charsOut: 0, tokensIn: 0, tokensOut: 0 } },
    }),
  )
  const text = ringText()
  assert.match(text, /还没有跑过压缩/u)
  assert.match(text, /压缩比 —/u, "no live and no raw characters has no ratio to paint")
  assert.match(text, /回滚 0（人工 0 · agent 0）/u)
})

test("a reply without metrics adds no metric line, so an older server still paints", async () => {
  await paint(null)
  const lines = sayLines()
  assert.equal(lines.length, 2, "one labelled line for the counts and one for the compaction state")
  assert.doesNotMatch(ringText(), /raw 积压/u)
  assert.doesNotMatch(ringText(), /压缩比/u)
})

test("the cleaner keeps one frozen shape for the metrics block and drops half a block", () => {
  const cleaned = app.readObserve(payload(metrics()))
  assert.deepEqual(Object.keys(cleaned.memory.metrics).sort(), ["live", "ratio", "raw", "rejected", "rollbacks", "runs"])
  assert.deepEqual(Object.keys(cleaned.memory.metrics.raw).sort(), ["chars", "count", "oldestAgeMs", "oldestAt"])
  assert.deepEqual(Object.keys(cleaned.memory.metrics.ratio).sort(), ["definition", "denominator", "numerator", "value"])
  assert.deepEqual(Object.keys(cleaned.memory.metrics.rollbacks).sort(), ["agent", "human", "total"])
  assert.deepEqual(Object.keys(cleaned.memory.metrics.runs).sort(), ["count", "recent", "totals"])
  assert.deepEqual(Object.keys(cleaned.memory.metrics.runs.recent[0]).sort(), [
    "charsIn",
    "charsOut",
    "digested",
    "endedAt",
    "hallucinated",
    "opsAccepted",
    "opsRejected",
    "rounds",
    "runId",
    "startedAt",
    "stopped",
    "tokensIn",
    "tokensOut",
  ])
  assert.equal(cleaned.memory.metrics.ratio.value, 0.7)
  assert.equal(cleaned.memory.compaction.pendingProposals, 2, "the pending proposal count survives the cleaner")
  const half = app.readObserve(payload({ raw: { count: 1, chars: 1 }, live: null }))
  assert.equal(half.memory.metrics, null, "a half block is no block: the panel paints nothing rather than zeros")
  const noMetrics = app.readObserve(payload(null))
  assert.equal(noMetrics.memory.metrics, null)
})
