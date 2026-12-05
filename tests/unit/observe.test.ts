import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { DIAGNOSTICS_CHECKUP_PREFIX, DIAGNOSTICS_CHECKUP_SOURCE, checkupFocusKey } from "../../src/server/diagnostics-checkup.ts"
import type { DiagnosticsSnapshot } from "../../src/server/diagnostics.ts"
import { HttpError } from "../../src/server/http.ts"
import { observeDays } from "../../src/server/observe.ts"
import { buildCost, kindRates, yesterdayOf } from "../../src/server/observe-cost.ts"
import { clampHitRate, localDate } from "../../src/server/observe-math.ts"
import {
  __resetObserveQueueCacheForTests,
  getObserveExpensive,
  observeQueueSection,
  unavailableMetrics,
} from "../../src/server/observe-queue.ts"
import { buildMemorySection, buildSchedulerSection } from "../../src/server/observe-runtime.ts"
import { OBSERVE_QUEUE_TTL_MS, OBSERVE_DEFAULT_DAYS, OBSERVE_MAX_DAYS } from "../../src/server/observe-types.ts"
import { buildVerdict, checkupDayOf, checkupSinceByMetric, verdictLevel } from "../../src/server/observe-verdict.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/route-shared.ts"

const NOW = new Date("2026-05-04T12:00:00.000Z")

function snapshot(overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
  return {
    generatedAt: NOW.toISOString(),
    days: 7,
    loopLag: {
      enabled: true,
      samples: 100,
      p50Ms: 3,
      p95Ms: 120,
      p99Ms: 140,
      maxMs: 260,
      over200: 3,
      blockedCount: 3,
      lastBlockedAt: nowIso(),
    },
    slowOps: { enabled: true, thresholdMs: 50, total: 0, ops: [] },
    eventReads: {
      uptimeMs: 1000,
      incremental: true,
      hit: { reads: 0, rows: 0, ms: 0, sqlMs: 0 },
      full: { reads: 0, rows: 0, ms: 0, sqlMs: 0 },
      incr: { reads: 0, rows: 0, ms: 0, sqlMs: 0 },
      window: { reads: 0, rows: 0, ms: 0, sqlMs: 0 },
    },
    promptCache: { promptTokens: 40_000, cachedTokens: 20_000, hitRate: 0.5, byKind: {}, errorCalls: 0, totalCalls: 10 },
    flakes: { totalProposals: 0, flakyProposals: 0, flakySlots: 0, bySlot: {} },
    workers: {
      total: 10,
      succeeded: 8,
      failed: 1,
      timedOut: 1,
      killed: 0,
      running: 0,
      queued: 0,
      successRate: 0.8,
      timeoutRate: 0.1,
    },
    dreams: {
      totalRuns: 5,
      failedRuns: 1,
      failureRate: 0.2,
      consecutiveFailures: 1,
      retryAfter: null,
      batchScale: 100,
    },
    mergeAudit: {
      ok: true,
      totalMerges: 5,
      audited: 5,
      unaudited: 0,
      coverageRatio: 1,
      recentWindow: { n: 20, audited: 20, coverageRatio: 1 },
      selfEditMerges: 3,
      selfEditAudited: 3,
      selfEditUnaudited: 0,
      selfEditWindow: { n: 20, audited: 20, unaudited: 0, coverageRatio: 1 },
      liveBranches: { merged_no_audit: 0, empty: 0, unmerged: 0 },
    },
    git: { pendingEdits: 0, worktrees: 1, selfBranches: 1, workerBranches: 0 },
    ...overrides,
  }
}

function nowIso(): string {
  return NOW.toISOString()
}

function verdictOf(overrides: Partial<DiagnosticsSnapshot> = {}, extra: { since?: Record<string, string>; unavailable?: Record<string, string> } = {}) {
  return buildVerdict({
    snapshot: snapshot(overrides),
    sinceByMetric: extra.since ?? {},
    unavailable: extra.unavailable ?? {},
  })
}

function metricOf(verdict: ReturnType<typeof buildVerdict>, metric: string) {
  const found = verdict.items.find((item) => item.metric === metric)
  assert.notEqual(found, undefined, `${metric} must be on the board`)
  return found as ReturnType<typeof buildVerdict>["items"][number]
}

test("the verdict board carries all seven metrics with the frozen fields", () => {
  const verdict = verdictOf()
  assert.equal(verdict.items.length, 7)
  assert.deepEqual(
    verdict.items.map((item) => item.metric),
    [
      "promptCache.hitRate",
      "workers.timeoutRate",
      "dreams.failureRate",
      "dreams.consecutiveFailures",
      "mergeAudit.recentUnaudited",
      "git.worktrees",
      "loopLag.p99Ms",
    ],
  )
  for (const item of verdict.items) {
    assert.deepEqual(Object.keys(item).sort(), [
      "breached",
      "detail",
      "direction",
      "knownBad",
      "label",
      "metric",
      "since",
      "threshold",
      "value",
    ])
    assert.equal(item.breached, false)
    assert.equal(item.since, null)
    assert.equal(item.knownBad, null)
    assert.equal(typeof item.detail, "string")
    assert.ok(item.detail.length > 0)
    assert.equal(item.direction === "above" || item.direction === "below", true)
    assert.equal(typeof item.threshold, "number")
  }
  assert.equal(verdict.level, "ok")
  assert.equal(metricOf(verdict, "promptCache.hitRate").direction, "below")
  assert.equal(metricOf(verdict, "git.worktrees").direction, "above")
})

test("a blocker breach fails the bar and a cache-only breach warns", () => {
  const crowded = verdictOf({ git: { pendingEdits: 0, worktrees: 15, selfBranches: 9, workerBranches: 6 } })
  assert.equal(crowded.level, "fail")
  const worktrees = metricOf(crowded, "git.worktrees")
  assert.equal(worktrees.breached, true)
  assert.equal(worktrees.value, 15)
  assert.equal(worktrees.threshold, 6)
  assert.match(worktrees.detail, /15/u)

  const slow = verdictOf({ loopLag: { ...snapshot().loopLag, p99Ms: 900 } })
  assert.equal(slow.level, "fail", "p99 is a blocker metric")

  const coldCache = verdictOf({
    promptCache: { promptTokens: 40_000, cachedTokens: 4_000, hitRate: 0.1, byKind: {}, errorCalls: 0, totalCalls: 10 },
  })
  assert.equal(coldCache.level, "warn", "a cold cache that misses its floor only warns")
  assert.equal(metricOf(coldCache, "promptCache.hitRate").breached, true)

  const softDreams = verdictOf({
    dreams: { totalRuns: 4, failedRuns: 3, failureRate: 0.75, consecutiveFailures: 1, retryAfter: null, batchScale: 50 },
  })
  assert.equal(softDreams.level, "warn", "the failure rate is not one of the five blocker metrics")
})

test("a cache hit rate above 100% is clamped and named as a known bad metric", () => {
  const verdict = verdictOf({
    promptCache: {
      promptTokens: 40_000,
      cachedTokens: 82_000,
      hitRate: 2.05,
      byKind: {},
      errorCalls: 0,
      totalCalls: 10,
    },
  })
  const item = metricOf(verdict, "promptCache.hitRate")
  assert.equal(item.value, 1, "the page must never paint 205%")
  assert.equal(item.breached, false)
  assert.equal(typeof item.knownBad, "string")
  assert.match(item.knownBad ?? "", /100%/u)
  assert.equal(verdict.level, "warn", "a broken metric cannot read as ok")
})

test("a metric whose source could not be read says so instead of painting a zero", () => {
  const verdict = verdictOf({}, { unavailable: { "git.worktrees": "贵部分算失败：git: boom" } })
  const item = metricOf(verdict, "git.worktrees")
  assert.equal(item.value, null)
  assert.equal(item.breached, false)
  assert.match(item.detail, /贵部分算失败/u)
  assert.equal(verdict.level, "ok")
})

test("thresholds keep their guards so a thin window cannot breach", () => {
  const thin = verdictOf({
    promptCache: { promptTokens: 441, cachedTokens: 0, hitRate: 0, byKind: {}, errorCalls: 0, totalCalls: 2 },
    workers: { ...snapshot().workers, total: 0, timeoutRate: 0 },
    dreams: { ...snapshot().dreams, totalRuns: 1, failedRuns: 1, failureRate: 1 },
  })
  assert.equal(metricOf(thin, "promptCache.hitRate").breached, false)
  assert.equal(metricOf(thin, "promptCache.hitRate").value, 0)
  assert.match(metricOf(thin, "promptCache.hitRate").detail, /不够判定/u)
  assert.equal(metricOf(thin, "workers.timeoutRate").value, null)
  assert.equal(metricOf(thin, "dreams.failureRate").value, null)
  assert.equal(thin.level, "ok")
})

test("verdictLevel reads blockers first, then anything else", () => {
  const clean = verdictOf()
  assert.equal(verdictLevel(clean.items), "ok")
  const warn = clean.items.map((item, index) => (index === 0 ? { ...item, breached: true } : item))
  assert.equal(verdictLevel(warn), "warn")
  const fail = clean.items.map((item, index) => (index === 1 ? { ...item, breached: true } : item))
  assert.equal(verdictLevel(fail), "fail")
  const knownBad = clean.items.map((item, index) => (index === 5 ? { ...item, knownBad: "坏了" } : item))
  assert.equal(verdictLevel(knownBad), "warn")
})

test("since is the first checkup day on record and stays null when there is none", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = new Date(2026, 3, 30, 9, 0, 0)
    const later = new Date(2026, 4, 2, 9, 0, 0)
    upsertFocus(db, {
      text: `${DIAGNOSTICS_CHECKUP_PREFIX}: git.worktrees 超出阈值`,
      state: "open",
      key: checkupFocusKey("git.worktrees", "2026-04-30"),
      source: DIAGNOSTICS_CHECKUP_SOURCE,
      now: first,
    })
    upsertFocus(db, {
      text: `${DIAGNOSTICS_CHECKUP_PREFIX}: loopLag.p99Ms 超出阈值`,
      state: "open",
      key: checkupFocusKey("loopLag.p99Ms", "2026-05-02"),
      source: DIAGNOSTICS_CHECKUP_SOURCE,
      now: later,
    })
    upsertFocus(db, { text: "无关的 focus", state: "open", key: "other/row", now: later })
    const since = checkupSinceByMetric(db)
    assert.equal(since["git.worktrees"], new Date(2026, 3, 30).toISOString(), "the first day on record is the since")
    assert.equal(since["loopLag.p99Ms"], new Date(2026, 4, 2).toISOString())
    assert.equal(checkupDayOf("checkup-git-worktrees-2026-04-30"), new Date(2026, 3, 30).toISOString())
    assert.equal(checkupDayOf("other/row"), null)
    const verdict = buildVerdict({
      snapshot: snapshot({ git: { pendingEdits: 0, worktrees: 9, selfBranches: 5, workerBranches: 4 } }),
      sinceByMetric: since,
      unavailable: {},
    })
    assert.equal(metricOf(verdict, "git.worktrees").since, new Date(2026, 3, 30).toISOString())
    assert.equal(metricOf(verdict, "workers.timeoutRate").since, null, "a metric without a checkup row stays null")
  } finally {
    db.close()
  }
})

const USAGE_INSERT =
  "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok, cached_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"

function seedUsage(db: DatabaseSync, id: string, ts: Date, kind: string, prompt: number, completion: number, cached: number, ms: number) {
  db.prepare(USAGE_INSERT).run(id, ts.toISOString(), kind, "m", prompt, completion, ms, 1, cached)
}

function daysAgo(days: number): Date {
  const at = new Date(NOW.getTime())
  at.setDate(at.getDate() - days)
  return at
}

test("cost reads today, yesterday and the day series without inventing a worker bucket", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedUsage(db, "u1", NOW, "turn", 1000, 100, 500, 20)
    seedUsage(db, "u2", daysAgo(1), "dream", 2000, 200, 0, 40)
    seedUsage(db, "u3", daysAgo(2), "scheduler", 500, 50, 250, 10)
    const cost = buildCost(db, 7, NOW)
    assert.equal(cost.today.calls, 1)
    assert.equal(cost.today.promptTokens, 1000)
    assert.equal(cost.today.cachedTokens, 500)
    assert.equal(cost.yesterday?.calls, 1)
    assert.equal(cost.yesterday?.promptTokens, 2000)
    assert.equal(cost.days.length, 7)
    assert.equal(cost.days[cost.days.length - 1]?.date, localDate(NOW))
    assert.equal(cost.days[cost.days.length - 1]?.calls, 1)
    assert.equal(cost.byKind.some((entry) => entry.calls === 0), false, "the seeded worker:0 bucket must not ship")
    assert.deepEqual(cost.byKind.map((entry) => entry.kind).sort(), ["dream", "scheduler", "turn"])
    const turn = cost.byKind.find((entry) => entry.kind === "turn")
    assert.equal(turn?.cacheHitRate, 0.5)
    assert.equal(turn?.ms, 20)
    assert.equal(cost.avg7d?.calls, Math.round(3 / 7))
    const notes = cost.notes.join("\n")
    assert.match(notes, /不是全时累计/u)
    assert.match(notes, /worker 的 ms 恒为 0/u)
    assert.match(notes, /scheduler\.todayTokens 与 usage 不同源/u)
    assert.match(notes, /封顶/u)
    assert.ok(cost.notes.length >= 4)
  } finally {
    db.close()
  }
})

test("a hit rate above 100% is clamped wherever it is painted", () => {
  assert.equal(clampHitRate(2.05), 1)
  assert.equal(clampHitRate(0.5), 0.5)
  assert.equal(clampHitRate(Number.NaN), 0)
  const kinds = kindRates({
    worker: { calls: 2, promptTokens: 100, completionTokens: 10, cachedTokens: 250, ms: 0 },
    empty: { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0 },
  })
  assert.equal(kinds.length, 1)
  assert.equal(kinds[0]?.kind, "worker")
  assert.equal(kinds[0]?.cacheHitRate, 1)
})

test("yesterdayOf matches the local date one day back and nothing else", () => {
  const day = { date: localDate(daysAgo(1)), calls: 3, promptTokens: 1, completionTokens: 1, cachedTokens: 0 }
  assert.equal(yesterdayOf([{ ...day, date: localDate(daysAgo(3)) }], NOW), undefined)
  assert.equal(yesterdayOf([day], NOW)?.calls, 3)
})

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "ctrl-observe-"))
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check() && Date.now() < deadline) await delay(5)
}

test("the expensive part is cached, marked stale past the ttl, and degraded instead of thrown", async () => {
  __resetObserveQueueCacheForTests()
  const home = tempHome()
  const db = openMemoryDb(":memory:")
  try {
    db.exec("DROP TABLE self_merge_audit")
    const input = { db, agentHome: home, repoRoot: home, baseBranch: "main" }
    const first = await getObserveExpensive(input, { fresh: false, now: Date.now() })
    assert.equal(first, undefined, "the first request hands back the pending shape and computes in the background")
    const pending = observeQueueSection(first, Date.now())
    assert.equal(pending.cachedAt, null)
    assert.equal(pending.stale, true)
    assert.deepEqual(pending.workers, {
      total: 0,
      succeeded: 0,
      failed: 0,
      timedOut: 0,
      killed: 0,
      running: 0,
      queued: 0,
      successRate: null,
      timeoutRate: null,
    })
    assert.equal(pending.error, null, "still computing is not a failure")
    await waitFor(() => true, 1)
    let ready = await getObserveExpensive(input, { fresh: false, now: Date.now() })
    await waitFor(() => ready !== undefined)
    ready = await getObserveExpensive(input, { fresh: false, now: Date.now() })
    assert.notEqual(ready, undefined)
    const idempotent = await getObserveExpensive(input, { fresh: false, now: Date.now() })
    assert.equal(idempotent?.readAt, ready?.readAt, "a fresh cache is reused")
    const section = observeQueueSection(ready, Date.now())
    assert.equal(typeof section.cachedAt, "string")
    assert.equal(section.stale, false)
    assert.notEqual(section.error, null, "a missing repo is reported, not thrown")
    assert.equal(section.mergeAudit.ok, false)
    const stale = observeQueueSection(ready, (ready?.readAt ?? 0) + OBSERVE_QUEUE_TTL_MS + 1)
    assert.equal(stale.stale, true)
    const forced = await getObserveExpensive(input, { fresh: true, now: Date.now() })
    assert.notEqual(forced, undefined, "fresh waits for the recompute")
    assert.ok((forced?.readAt ?? 0) >= (ready?.readAt ?? 0))
  } finally {
    db.close()
    __resetObserveQueueCacheForTests()
    rmSync(home, { recursive: true, force: true })
  }
})

test("unavailableMetrics names only the parts that failed", () => {
  const pending = unavailableMetrics(undefined)
  assert.deepEqual(Object.keys(pending).sort(), ["git.worktrees", "mergeAudit.recentUnaudited", "workers.timeoutRate"])
  const partial = unavailableMetrics({
    readAt: 1,
    workers: null,
    git: { pendingEdits: 0, worktrees: 2, selfBranches: 1, workerBranches: 1 },
    mergeAudit: { ok: false, error: "git blew up" },
    jobsDirs: {
      total: 0,
      orphan: 0,
      totalBytes: 0,
      orphanBytes: 0,
      unrecorded: 0,
      unrecordedBytes: 0,
      preLedger: 0,
      preLedgerBytes: 0,
      ledgerStart: null,
    },
    disk: { memoryDbBytes: 0, storeSqliteBytes: 0, eventsJsonlBytes: 0, jobsBytes: 0, worktreesBytes: 0 },
    errors: { workers: "workers: boom", mergeAudit: "mergeAudit: git blew up" },
    error: "workers: boom；mergeAudit: git blew up",
  })
  assert.deepEqual(Object.keys(partial).sort(), ["mergeAudit.recentUnaudited", "workers.timeoutRate"])
  assert.match(partial["workers.timeoutRate"] ?? "", /boom/u)
})

test("scheduler and memory sections keep epoch millis and ISO apart", () => {
  const section = buildSchedulerSection(undefined, undefined)
  assert.equal(section.budget, null)
  assert.equal(section.countersSince, 0)
  assert.equal(section.pump.enabled, false)
  assert.equal(section.heartbeat.lastTickAt, null)

  const db = openMemoryDb(":memory:")
  try {
    db.prepare("INSERT INTO memories(id, kind, text, created_at) VALUES (?, ?, ?, ?)").run("m1", "fact", "a", NOW.toISOString())
    db.prepare("INSERT INTO memories(id, kind, text, created_at, last_recalled_at) VALUES (?, ?, ?, ?, ?)").run(
      "m2",
      "fact",
      "b",
      NOW.toISOString(),
      NOW.toISOString(),
    )
    db.prepare("INSERT INTO memory_edges(from_id, to_id, kind) VALUES (?, ?, ?)").run("m1", "m2", "related")
    db.prepare("INSERT INTO dream_runs(id, started_at, ended_at, added, merged, superseded, lessons, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "d1",
      "2026-05-01T00:00:00.000Z",
      "2026-05-01T00:00:10.000Z",
      1,
      0,
      0,
      0,
      null,
    )
    db.prepare("INSERT INTO dream_runs(id, started_at, ended_at, added, merged, superseded, lessons, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "d2",
      "2026-05-02T00:00:00.000Z",
      "2026-05-02T00:00:05.000Z",
      0,
      0,
      0,
      0,
      "poison",
    )
    const memory = buildMemorySection(db)
    assert.equal(memory.memories, 2)
    assert.equal(memory.neverRecalled, 1)
    assert.equal(memory.neverRecalledRatio, 0.5)
    assert.equal(memory.edges, 1)
    assert.equal(memory.embeddings, 0)
    assert.equal(memory.summaries, 0)
    assert.equal(memory.dreams.totalRuns, 2)
    assert.equal(memory.dreams.failedRuns, 1)
    assert.equal(memory.dreams.failureRate, 0.5)
    assert.equal(memory.dreams.recent[0]?.id, "d2")
    assert.equal(memory.dreams.recent[0]?.ms, 5000)
    assert.equal(memory.dreams.recent[0]?.error, "poison")
    assert.equal(memory.dreams.recent.length, 2)
  } finally {
    db.close()
  }
})

test("days defaults to two weeks and refuses anything outside 1..90", () => {
  assert.equal(observeDays(null), OBSERVE_DEFAULT_DAYS)
  assert.equal(observeDays(""), 14)
  assert.equal(observeDays("1"), 1)
  assert.equal(observeDays(`${OBSERVE_MAX_DAYS}`), 90)
  for (const bad of ["0", "91", "abc", "1.5", "-3"]) {
    assert.throws(
      () => observeDays(bad),
      (error: unknown) => error instanceof HttpError && error.status === 400,
      `${bad} must be refused`,
    )
  }
})

function fakeRequest(method: string, url: string): IncomingMessage {
  return { method, url } as unknown as IncomingMessage
}

async function callObserve(db: DatabaseSync, home: string, url: string, method = "GET") {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const ctx = {
    memory: { handle: () => db } as unknown as AppContext["memory"],
    agentHome: home,
    repoRoot: join(home, "no-such-repo"),
    baseBranch: "main",
    env: { CTRL_LOG: join(home, "ctrl-serve.log") },
  } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, url), raw as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

test("the observe route answers the frozen shape and never 500s when a source fails", async () => {
  __resetObserveQueueCacheForTests()
  const home = tempHome()
  const db = openMemoryDb(":memory:")
  try {
    mkdirSync(join(home, "jobs"), { recursive: true })
    db.exec("DROP TABLE self_merge_audit")
    const reply = await callObserve(db, home, "/api/observe?fresh=1")
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    assert.deepEqual(Object.keys(reply.json).sort(), [
      "anomalies",
      "cost",
      "days",
      "generatedAt",
      "latency",
      "memory",
      "queue",
      "scheduler",
      "verdict",
    ])
    assert.equal(reply.json.days, 14)
    assert.equal(typeof reply.json.generatedAt, "string")
    const queue = reply.json.queue as Record<string, unknown>
    assert.deepEqual(Object.keys(queue).sort(), [
      "cachedAt",
      "disk",
      "error",
      "git",
      "jobsDirs",
      "mergeAudit",
      "stale",
      "workers",
    ])
    assert.equal(typeof queue.error, "string", "the git source failed and says so")
    assert.equal((queue.mergeAudit as Record<string, unknown>).ok, false)
    assert.equal((queue.jobsDirs as Record<string, unknown>).total, 0)
    const anomalies = reply.json.anomalies as Record<string, unknown>
    assert.equal((anomalies.counts as unknown[]).length > 0, true)
    assert.equal(typeof (anomalies.window as Record<string, unknown>).from, "string")
    const memory = reply.json.memory as Record<string, unknown>
    assert.equal(memory.memories, 0)
    assert.equal(typeof (memory.dreams as Record<string, unknown>).totalRuns, "number")

    const refused = await callObserve(db, home, "/api/observe?days=91")
    assert.equal(refused.status, 400)
    const wrongMethod = await callObserve(db, home, "/api/observe", "POST")
    assert.equal(wrongMethod.status, 405)
  } finally {
    db.close()
    __resetObserveQueueCacheForTests()
    rmSync(home, { recursive: true, force: true })
  }
})

test("a verdict detail states the facts without machine precision or a pass claim", () => {
  const verdict = verdictOf({
    promptCache: {
      promptTokens: 1_303_289_166,
      cachedTokens: 1_908_017_772,
      hitRate: 1.4637,
      byKind: {},
      errorCalls: 0,
      totalCalls: 10,
    },
    loopLag: { ...snapshot().loopLag, samples: 500, p99Ms: 760.4868330955505, maxMs: 910.616250038147, over200: 140 },
  })
  assert.equal(verdict.items.length, 7)
  for (const item of verdict.items) {
    if (item.detail === "") continue
    assert.equal(/\d+\.\d{3,}/.test(item.detail), false, `${item.metric} leaks machine precision: ${item.detail}`)
    assert.equal(/\d{7,}/.test(item.detail), false, `${item.metric} leaks a raw integer: ${item.detail}`)
    assert.equal(/不高于|不低于|低于阈值|高于阈值|低于 |高于 /.test(item.detail), false, `${item.metric} claims a verdict it may not have: ${item.detail}`)
  }
  assert.match(metricOf(verdict, "loopLag.p99Ms").detail, /P99 760ms/)
  assert.match(metricOf(verdict, "loopLag.p99Ms").detail, /最大 911ms/)
  assert.match(metricOf(verdict, "promptCache.hitRate").detail, /prompt 1\.3B/)
  assert.match(metricOf(verdict, "promptCache.hitRate").detail, /cached 1\.9B/)
})
