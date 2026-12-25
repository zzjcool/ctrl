import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { git } from "../../src/selfedit/git.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

import { apiRequest, type GatewayReply } from "../support/http-gateway.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "observe"

const LOG_LINES = [
  "2026-12-04 06:00:00 ctrl: could not link proposal prop-1 — no focus row",
  "loop-lag: BLOCKED 250.9ms (lag 200.9ms) at 2026-12-04T06:30:00.000Z tasks=none cpu=230.2ms",
  "loop-lag: SUMMARY n=4168 p50=2.5ms p95=395.2ms max=1310.8ms over200=752 window=600s",
  "ctrl: llm.retry attempt=1 status=network waitMs=330 retryAfter=no",
  "2026-12-04 20:10:29 WARNING direct commit on main abc123 (single parent: the gate was bypassed)",
  "2026-12-04 20:10:30 known-good <- ad2a478 (promoted)",
  "verify-boot: PASS",
  "ctrl: retrying a failed turn (attempt 2/3)",
]

let running: RunningServer

let root = ""

let workspace = ""

let repo = ""

let logPath = ""

async function mustGit(args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(directory: string): Promise<void> {
  repo = directory
  await mustGit(["init", "-q", "-b", "main"])
  await mustGit(["config", "user.email", "contract@example.com"])
  await mustGit(["config", "user.name", "contract"])
  await mustGit(["config", "commit.gpgsign", "false"])
  await writeFile(path.join(directory, "README.md"), "# observe\n", "utf8")
  await mustGit(["add", "-A"])
  await mustGit(["commit", "-q", "-m", "init"])
}

function seed(work: (db: ReturnType<typeof openMemoryDb>) => void): void {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    work(db)
  } finally {
    db.close()
  }
}

function observe(query = ""): Promise<GatewayReply> {
  return apiRequest(running.port, "GET", `/api/observe${query}`)
}

function expectFocusRuntime(value: any): void {
  assert.equal(value.active, 0)
  assert.equal(value.waitingHuman, 0)
  assert.equal(value.done, 0)
  assert.equal(value.dropped, 0)
  assert.equal(value.daemon.alive, false)
  assert.equal(value.daemon.pid, null)
  assert.equal(value.daemon.socketPresent, false)
  assert.equal(value.daemon.pidFilePresent, false)
  assert.equal(typeof value.daemon.socketPath, "string")
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-observe-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-observe-work-"))
  const repoDir = await mkdtemp(path.join(tmpdir(), "ctrl-observe-repo-"))
  logPath = path.join(root, "ctrl-serve.log")
  await writeFile(logPath, `${LOG_LINES.join("\n")}\n`, "utf8")
  await makeRepo(repoDir)
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    triggers: { enabled: false },
    selfEdit: { repoRoot: repoDir, verifyCommands: ["true"] },
    env: {
      ...process.env,
      CTRL_LOG: logPath,
      PI_DURABLE_API_KEY: "observe-contract-key",
      PI_DURABLE_BASE_URL: "http://127.0.0.1:9/v1",
      PI_DURABLE_MODEL: "fake-model",
    },
  })
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
  await rmTree(repo)
})

test("the first reply carries all ten sections and does not wait on the expensive part", async () => {
  const reply = await observe()
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(Object.keys(reply.json).sort(), [
    "anomalies",
    "cost",
    "days",
    "focusRuntime",
    "generatedAt",
    "latency",
    "loops",
    "memory",
    "queue",
    "scheduler",
    "verdict",
  ])
  assert.equal(reply.json.days, 14, "two weeks is the default window")
  assert.equal(new Date(reply.json.generatedAt).toISOString(), reply.json.generatedAt)

  const queue = reply.json.queue
  assert.equal(queue.cachedAt, null, "nothing expensive has been computed yet")
  assert.equal(queue.stale, true)
  assert.equal(queue.error, null, "still computing is not an error")
  assert.equal(queue.workers.total, 0)
  assert.equal(queue.workers.successRate, null, "no worker means no rate, not a 0% rate")
  assert.deepEqual(Object.keys(queue.disk).sort(), [
    "eventsJsonlBytes",
    "jobsBytes",
    "memoryDbBytes",
    "storeSqliteBytes",
    "worktreesBytes",
  ])

  assert.deepEqual(reply.json.loops.inbox, {
    pending: 0,
    limit: reply.json.loops.inbox.limit,
    consumedSeq: reply.json.loops.inbox.consumedSeq,
    rejected429: 0,
    coalescedBatches: 0,
  })
  assert.equal(typeof reply.json.loops.inbox.limit, "number")
  assert.equal(reply.json.loops.steer.steered, 0)
  assert.equal(reply.json.loops.steer.fallback, 0)
  assert.equal(reply.json.loops.steer.failed, 0)
  assert.equal(reply.json.loops.focusEngine.ready, null, "no observer scheduler readiness source in this process, so no readiness number")
  assert.equal(reply.json.loops.focusEngine.oldestReadyWaitMs, null)
  assert.equal(reply.json.loops.focusEngine.relays, 0)
  assert.equal(reply.json.loops.focusEngine.leaseReclaimed, 0)
  assert.equal(reply.json.loops.focusEngine.guardrailTrips, 0)

  expectFocusRuntime(reply.json.focusRuntime)

  assert.equal(reply.json.verdict.items.length, 4)
  assert.equal(["ok", "warn", "fail"].includes(reply.json.verdict.level), true)
  const worktrees = reply.json.verdict.items.find((item: any) => item.metric === "git.worktrees")
  assert.equal(worktrees.value, null, "a pending source has no number")
  assert.match(worktrees.detail, /贵部分/u)

  for (const key of ["ticks", "processed", "created", "skipped", "failed", "missed"]) assert.equal(reply.json.scheduler[key], 0)
  for (const key of ["lastTickAt", "lastDispatchAt", "lastSkipReason", "lastError"]) assert.equal(reply.json.scheduler[key], null)
  assert.equal(reply.json.scheduler.heartbeat.lastTickAt, null)
  assert.equal("pump" in reply.json.scheduler, false, "the retired observer pump is gone")
  assert.equal("budget" in reply.json.scheduler, false, "the retired observer scheduler budget is gone")
  assert.equal(typeof reply.json.latency.eventReads.uptimeMs, "number")
  assert.equal(reply.json.memory.memories, 0)
  assert.equal(reply.json.memory.raw, 0)
  assert.deepEqual(Object.keys(reply.json.memory.compaction).sort(), [
    "claim",
    "failures",
    "last",
    "needsAttention",
    "retryAfter",
    "running",
  ])
  assert.equal(reply.json.memory.compaction.last, null, "a library that never compacted says so instead of inventing a run")
  assert.equal(reply.json.memory.compaction.needsAttention, false)
})

test("a fresh request pays for the expensive part once and the next call reuses it", async () => {
  const cold = await observe("?fresh=1")
  assert.equal(cold.status, 200, cold.text)
  assert.equal(typeof cold.json.queue.cachedAt, "string")
  assert.equal(new Date(cold.json.queue.cachedAt).toISOString(), cold.json.queue.cachedAt)
  assert.equal(cold.json.queue.stale, false)
  assert.equal(cold.json.queue.error, null, cold.json.queue.error ?? "")
  assert.equal(cold.json.queue.git.worktrees, 0, "the main checkout is not a stray worktree")

  const warm = await observe()
  assert.equal(warm.status, 200, warm.text)
  assert.equal(warm.json.queue.cachedAt, cold.json.queue.cachedAt, "the cached numbers come back untouched")
  assert.equal(warm.json.queue.stale, false)

  const workerItem = warm.json.verdict.items.find((item: any) => item.metric === "workers.timeoutRate")
  assert.equal(workerItem.detail.includes("贵部分"), false, "a computed source replaces the pending note")
})

test("the observe verdict reads the live worktree threshold and leaves no override behind", async () => {
  try {
    const written = await apiRequest(running.port, "POST", "/api/settings", { values: { observeMaxWorktrees: 20 } })
    assert.equal(written.status, 200, written.text)
    const writtenSetting = (written.json.settings as Array<Record<string, any>>).find(
      (entry) => entry.key === "observeMaxWorktrees",
    )
    assert.equal(writtenSetting?.value, 20)
    const raised = await apiRequest(running.port, "GET", "/api/v1/observe?fresh=1")
    assert.equal(raised.status, 200, raised.text)
    const raisedWorktrees = (raised.json.verdict.items as Array<Record<string, any>>).find(
      (item) => item.metric === "git.worktrees",
    )
    assert.ok(raisedWorktrees !== undefined, "the verdict must carry git.worktrees")
    assert.equal(raisedWorktrees.threshold, 20)

    const restored = await apiRequest(running.port, "DELETE", "/api/settings?key=observeMaxWorktrees")
    assert.equal(restored.status, 200, restored.text)
    const back = await apiRequest(running.port, "GET", "/api/v1/observe?fresh=1")
    assert.equal(back.status, 200, back.text)
    const backWorktrees = (back.json.verdict.items as Array<Record<string, any>>).find(
      (item) => item.metric === "git.worktrees",
    )
    assert.ok(backWorktrees !== undefined)
    assert.equal(backWorktrees.threshold, 10)

    const settingsAfter = await apiRequest(running.port, "GET", "/api/settings")
    const observeSetting = (settingsAfter.json.settings as Array<Record<string, any>>).find(
      (entry) => entry.key === "observeMaxWorktrees",
    )
    assert.equal(observeSetting?.overridden, false, "the test must not leave the setting overridden")
    assert.equal(observeSetting?.value, 10)
    assert.equal(observeSetting?.label, "滞留 worktree 上限")
    assert.equal(observeSetting?.block, "observe")
    const refused = await apiRequest(running.port, "POST", "/api/settings", { values: { observeMaxWorktrees: "x" } })
    assert.equal(refused.status, 400)
  } finally {
    await apiRequest(running.port, "DELETE", "/api/settings?key=observeMaxWorktrees").catch(() => undefined)
  }
})

test("days stays inside 1..90 and only GET is taken", async () => {
  for (const days of [1, 7, 90]) {
    const reply = await observe(`?days=${days}&fresh=1`)
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.json.days, days)
    assert.equal(reply.json.cost.days.length, days)
  }
  for (const bad of ["0", "91", "abc", "1.5", "-2"]) {
    const reply = await observe(`?days=${bad}`)
    assert.equal(reply.status, 400, `days=${bad} must be refused`)
    assert.match(String(reply.json.error), /days must be an integer between 1 and 90/u)
  }
  const refused = await apiRequest(running.port, "POST", "/api/observe")
  assert.equal(refused.status, 405, refused.text)
  assert.match(String(refused.json.error), /method POST not allowed/u)
})

test("cost separates kinds, clamps the hit rate and says what it cannot mean", async () => {
  seed((db) => {
    const insert = db.prepare(
      "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok, cached_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    const now = new Date().toISOString()
    insert.run("ob-turn", now, "turn", "m", 1000, 100, 30, 1, 400)
    insert.run("ob-worker", now, "worker", "m", 100, 10, 0, 1, 250)
    insert.run("ob-dream", now, "dream", "m", 500, 50, 20, 1, 0)
  })
  const reply = await observe("?days=7&fresh=1")
  assert.equal(reply.status, 200, reply.text)
  const cost = reply.json.cost
  assert.equal(cost.today.calls, 3)
  assert.equal(cost.today.promptTokens, 1600)
  assert.equal(cost.todayBillableTokens, 710, "every billable kind counts, dream does not")
  assert.equal(cost.days.length, 7)
  assert.equal(cost.days[cost.days.length - 1].calls, 3)
  assert.equal(typeof cost.avg7d.calls, "number")
  const kinds = cost.byKind.map((entry: any) => entry.kind).sort()
  assert.deepEqual(kinds, ["dream", "turn", "worker"])
  const worker = cost.byKind.find((entry: any) => entry.kind === "worker")
  assert.equal(worker.cacheHitRate, 1, "205% is painted as 100% and never as 2.5")
  assert.equal(worker.ms, 0, "job usage imports no duration")
  const notes = cost.notes.join("\n")
  assert.match(notes, /不是全时累计/u)
  assert.match(notes, /worker 的 ms 是 worker 运行耗时/u)
  assert.match(notes, /todayBillableTokens 是全部计费种类的全口径累计/u)
  assert.match(notes, /封顶/u)
})

test("sections selects only the requested parts of the observe report", async () => {
  const pair = await observe("?sections=latency,memory")
  assert.equal(pair.status, 200, pair.text)
  assert.deepEqual(Object.keys(pair.json).sort(), ["days", "generatedAt", "latency", "memory"])
  assert.equal(typeof pair.json.latency.eventReads.uptimeMs, "number")
  assert.equal(pair.json.memory.memories, 0)

  const costOnly = await observe("?sections=cost&days=3")
  assert.equal(costOnly.status, 200, costOnly.text)
  assert.deepEqual(Object.keys(costOnly.json).sort(), ["cost", "days", "generatedAt"])
  assert.equal(costOnly.json.days, 3)
  assert.equal(costOnly.json.cost.days.length, 3)

  const duplicated = await observe("?sections=latency,latency")
  assert.equal(duplicated.status, 200, duplicated.text)
  assert.deepEqual(Object.keys(duplicated.json).sort(), ["days", "generatedAt", "latency"])

  const bad = await observe("?sections=bogus")
  assert.equal(bad.status, 400, bad.text)
  assert.match(String(bad.json.error), /sections/u)
})

test("the cost series endpoint buckets persisted usage by range and kind", async () => {
  seed((db) => {
    const insert = db.prepare(
      "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok, cached_tokens, ttft_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    const now = new Date().toISOString()
    insert.run("ob-series-1", now, "compaction", "m", 1000, 100, 240, 1, 400, 100)
    insert.run("ob-series-2", now, "compaction", "m", 500, 50, 160, 1, 100, 300)
  })
  const day = await apiRequest(running.port, "GET", "/api/v1/observe/cost?range=24h&breakdown=kind")
  assert.equal(day.status, 200, day.text)
  assert.equal(day.json.range, "24h")
  assert.equal(day.json.bucket, "hour")
  assert.equal(day.json.bucketMs, 3_600_000)
  assert.equal(day.json.breakdown, "kind")
  assert.equal(day.json.buckets.length, 24)
  assert.equal(day.json.pricing.estimated, true)
  assert.equal(day.json.notes.join("\n").includes("估算"), false)
  const kind = day.json.byKind.find((entry: any) => entry.kind === "compaction")
  assert.equal(kind.calls, 2)
  assert.equal(kind.tokens, 1650)
  assert.equal(kind.trafficTokens, 1650)
  assert.equal(kind.cachedTokens, 500)
  assert.equal(kind.ttftMs, 200)
  assert.equal(kind.ttftSamples, 2)
  assert.equal(kind.speedTps, 4125)
  const bucket = day.json.buckets.find((entry: any) => entry.kinds.length > 0)
  assert.equal(bucket.kinds[0].kind, "compaction")
  assert.equal(bucket.kinds[0].calls, 2)
  const today = await apiRequest(running.port, "GET", "/api/observe/cost?breakdown=kind")
  assert.equal(today.status, 200, today.text)
  assert.equal(today.json.range, "today")
  assert.equal(today.json.bucket, "5m")
  assert.equal(today.json.bucketMs, 300_000)
  assert.equal(today.json.timeZone, "Asia/Shanghai")
  assert.equal(typeof today.json.buckets[0].ts, "number")
  assert.equal(today.json.buckets.length >= 1, true)
  const week = await apiRequest(running.port, "GET", "/api/observe/cost?range=7d")
  assert.equal(week.status, 200, week.text)
  assert.equal(week.json.bucket, "1h")
  assert.equal(week.json.bucketMs, 3_600_000)
  assert.equal(week.json.buckets.length >= 7, true)
  assert.equal(week.json.breakdown, "none")
  const six = await apiRequest(running.port, "GET", "/api/v1/observe/cost?range=6h")
  assert.equal(six.status, 200, six.text)
  assert.equal(six.json.bucket, "hour")
  assert.equal(six.json.buckets.length, 6)
  const bad = await apiRequest(running.port, "GET", "/api/observe/cost?range=2d")
  assert.equal(bad.status, 400, bad.text)
  assert.match(String(bad.json.error), /range must be one of 5m, 15m, 1h, today, 7d, 30d, 6h, 24h/u)
  const refused = await apiRequest(running.port, "POST", "/api/observe/cost")
  assert.equal(refused.status, 405, refused.text)
  assert.match(String(refused.json.error), /method POST not allowed/u)
})

test("the anomaly board counts the log prefixes and never the loop-lag noise", async () => {
  const reply = await observe("?fresh=1")
  assert.equal(reply.status, 200, reply.text)
  const anomalies = reply.json.anomalies
  assert.equal(anomalies.truncated, false, "the tail covers more than an hour")
  assert.equal(anomalies.window.from, new Date(2026, 11, 4, 6, 0, 0).toISOString())
  assert.equal(anomalies.window.to, new Date(2026, 11, 4, 20, 10, 30).toISOString())
  const byKey = new Map<string, any>(anomalies.counts.map((entry: any) => [entry.key, entry]))
  assert.equal(byKey.get("proposal.linkFailed").count, 1)
  assert.equal(byKey.get("gate.directCommit").count, 1)
  assert.equal(byKey.get("llm.retry").count, 1)
  assert.equal(byKey.get("turn.retried").count, 1)
  assert.equal(byKey.get("verifyBoot.pass").count, 1)
  assert.equal(byKey.get("knownGood.switched").count, 1)
  const counted = anomalies.counts.reduce((total: number, entry: any) => total + entry.count, 0)
  assert.equal(counted, 6, "the three loop-lag lines are skipped")
  assert.equal(byKey.get("llm.retry").lastAt, "2026-12-04T06:30:00.000Z", "a bare line borrows the nearest timestamp")
  assert.match(byKey.get("proposal.linkFailed").sample, /could not link proposal/u)
})

interface Shape {
  path: string
  keys: string[]
}

const SECTION_SHAPES: Shape[] = [
  { path: "verdict", keys: ["level", "items"] },
  { path: "cost", keys: ["avg7d", "byKind", "days", "notes", "today", "todayBillableTokens", "yesterday"] },
  { path: "cost.today", keys: ["cachedTokens", "calls", "completionTokens", "ms", "promptTokens"] },
  {
    path: "scheduler",
    keys: [
      "created",
      "failed",
      "heartbeat",
      "lastDispatchAt",
      "lastError",
      "lastSkipReason",
      "lastTickAt",
      "missed",
      "processed",
      "skipped",
      "ticks",
    ],
  },
  {
    path: "scheduler.heartbeat",
    keys: [
      "blocked",
      "lastCheckAt",
      "lastDispatchAt",
      "lastError",
      "lastSettleAt",
      "lastSkipReason",
      "lastTickAt",
    ],
  },
  { path: "loops", keys: ["focusEngine", "inbox", "steer"] },
  { path: "latency", keys: ["eventReads", "loopLag", "slowOps"] },
  {
    path: "latency.loopLag",
    keys: [
      "blockedCount",
      "enabled",
      "lastBlockedAt",
      "maxMs",
      "over200",
      "p50Ms",
      "p95Ms",
      "p99Ms",
      "samples",
    ],
  },
  { path: "latency.slowOps", keys: ["enabled", "ops", "thresholdMs", "total"] },
  {
    path: "latency.eventReads",
    keys: ["full", "hit", "incr", "incremental", "uptimeMs", "window"],
  },
  { path: "latency.eventReads.hit", keys: ["ms", "reads", "rows", "sqlMs"] },
  {
    path: "memory",
    keys: ["compaction", "edges", "memories", "metrics", "raw", "summaries"],
  },
  {
    path: "memory.compaction",
    keys: ["claim", "failures", "last", "needsAttention", "retryAfter", "running"],
  },
  { path: "memory.metrics", keys: ["live", "ratio", "raw", "rejected", "rollbacks", "runs", "window"] },
  { path: "memory.metrics.raw", keys: ["chars", "count", "oldestAgeMs", "oldestAt"] },
  { path: "memory.metrics.live", keys: ["chars", "count"] },
  { path: "memory.metrics.ratio", keys: ["definition", "denominator", "numerator", "value"] },
  {
    path: "memory.metrics.rejected",
    keys: ["anchors", "evidence", "invented", "inventedIds", "other", "protected", "visibility"],
  },
  { path: "memory.metrics.rollbacks", keys: ["agent", "human", "other", "total"] },
  { path: "memory.metrics.runs", keys: ["count", "recent", "totals"] },
  { path: "memory.metrics.window", keys: ["compactionRuns", "memoryOps", "opsTrimmed"] },
  {
    path: "memory.metrics.runs.totals",
    keys: [
      "charsIn",
      "charsOut",
      "digested",
      "hallucinated",
      "opsAccepted",
      "opsRejected",
      "rounds",
      "runs",
      "tokensIn",
      "tokensOut",
    ],
  },
  {
    path: "memory.metrics.runs.recent.0",
    keys: [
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
    ],
  },
  { path: "memory.compaction.claim", keys: ["pid", "startedAt"] },
  {
    path: "memory.compaction.last",
    keys: [
      "digested",
      "endedAt",
      "error",
      "opsAccepted",
      "opsRejected",
      "pendingAtStart",
      "rounds",
      "runId",
      "startedAt",
      "stopped",
      "tokensIn",
      "tokensOut",
    ],
  },
  {
    path: "queue",
    keys: ["cachedAt", "disk", "error", "git", "jobsDirs", "stale", "workers"],
  },
  {
    path: "queue.workers",
    keys: [
      "failed",
      "killed",
      "queued",
      "running",
      "succeeded",
      "successRate",
      "timedOut",
      "timeoutRate",
      "total",
    ],
  },
  {
    path: "queue.jobsDirs",
    keys: [
      "ledgerStart",
      "orphan",
      "orphanBytes",
      "preLedger",
      "preLedgerBytes",
      "total",
      "totalBytes",
      "unrecorded",
      "unrecordedBytes",
    ],
  },
  { path: "queue.git", keys: ["pendingEdits", "selfBranches", "workerBranches", "worktrees"] },
  {
    path: "queue.disk",
    keys: ["eventsJsonlBytes", "jobsBytes", "memoryDbBytes", "storeSqliteBytes", "worktreesBytes"],
  },
  {
    path: "loops.inbox",
    keys: ["coalescedBatches", "consumedSeq", "limit", "pending", "rejected429"],
  },
  { path: "loops.steer", keys: ["failed", "fallback", "steered"] },
  {
    path: "loops.focusEngine",
    keys: ["guardrailTrips", "leaseReclaimed", "oldestReadyWaitMs", "ready", "relays"],
  },
  {
    path: "focusRuntime",
    keys: ["active", "daemon", "done", "dropped", "waitingHuman"],
  },
  {
    path: "focusRuntime.daemon",
    keys: ["alive", "pid", "pidFilePresent", "socketPath", "socketPresent"],
  },
  { path: "anomalies", keys: ["counts", "truncated", "window"] },
  { path: "anomalies.window", keys: ["from", "to"] },
]

const VERDICT_ITEM_KEYS = [
  "breached",
  "detail",
  "direction",
  "knownBad",
  "label",
  "metric",
  "since",
  "threshold",
  "value",
]

const COST_KIND_KEYS = [
  "cacheHitRate",
  "cachedTokens",
  "calls",
  "completionTokens",
  "kind",
  "ms",
  "promptTokens",
]

const COST_DAY_KEYS = ["cachedTokens", "calls", "completionTokens", "date", "promptTokens"]

const ANOMALY_KEYS = ["count", "key", "label", "lastAt", "sample"]

function pick(value: any, path: string): any {
  return path.split(".").reduce((current: any, part: string) => (current === undefined ? undefined : current[part]), value)
}

function expectKeys(value: any, label: string, expected: string[]): void {
  assert.equal(value === null || typeof value !== "object", false, `${label} must be an object`)
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort(), `${label} changed shape`)
}

function seedCompaction(id: string): void {
  seed((db) => {
    db.prepare(
      "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
        "chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) VALUES (?, ?, ?, '[]', 1, 0, 0, 0, 10, 8, 20, 4, 0, 'batch-empty', NULL)",
    ).run(id, "2026-05-01T06:00:00.000Z", "2026-05-01T06:00:05.000Z")
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_claim', ?)").run(
      JSON.stringify({ token: "claim-contract", pid: 4321, startedAt: new Date().toISOString() }),
    )
  })
}

test("every level of the reply keeps the frozen key set", async () => {
  seedCompaction("run-shape")
  const reply = await observe("?fresh=1")
  assert.equal(reply.status, 200, reply.text)
  for (const shape of SECTION_SHAPES) expectKeys(pick(reply.json, shape.path), shape.path, shape.keys)
  assert.equal(reply.json.memory.compaction.running, true, "a live claim shows up as running")
  assert.equal(reply.json.memory.compaction.claim.pid, 4321)
  assert.equal(reply.json.memory.compaction.last.runId, "run-shape")
  assert.equal(reply.json.memory.metrics.runs.count, 1)
  assert.equal(reply.json.memory.metrics.runs.recent[0].runId, "run-shape")
  assert.equal(reply.json.memory.metrics.runs.totals.rounds, 1)
  assert.equal(reply.json.memory.metrics.raw.count, reply.json.memory.raw, "the metric backlog agrees with the section's own raw count")
  assert.equal(reply.json.memory.metrics.ratio.definition, "liveChars / (rawChars + liveChars)")
  assert.equal(reply.json.memory.metrics.window.memoryOps, 500, "the window marker names how many ops the counts cover")
  assert.equal(reply.json.memory.metrics.window.compactionRuns, 200)
  assert.equal(reply.json.memory.metrics.window.opsTrimmed, 0)
  for (const item of reply.json.verdict.items) expectKeys(item, `verdict.items[${item.metric}]`, VERDICT_ITEM_KEYS)
  for (const kind of reply.json.cost.byKind) expectKeys(kind, `cost.byKind[${kind.kind}]`, COST_KIND_KEYS)
  expectKeys(reply.json.cost.days[0], "cost.days[0]", COST_DAY_KEYS)
  for (const entry of reply.json.anomalies.counts) expectKeys(entry, `anomalies.counts[${entry.key}]`, ANOMALY_KEYS)
})
