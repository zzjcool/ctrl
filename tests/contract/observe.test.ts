import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { git } from "../../src/selfedit/git.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

interface Reply {
  status: number
  text: string
  json: any
}

function request(port: number, method: string, requestPath: string): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: requestPath }, (response) => {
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
    })
    req.on("error", reject)
    req.end()
  })
}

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

function observe(query = ""): Promise<Reply> {
  return request(running.port, "GET", `/api/observe${query}`)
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
    maxSteps: 2,
    dream: false,
    scheduler: { enabled: false },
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
  await rm(root, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
  await rm(repo, { recursive: true, force: true })
})

test("the first reply carries all nine sections and does not wait on the expensive part", async () => {
  const reply = await observe()
  assert.equal(reply.status, 200, reply.text)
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

  assert.equal(reply.json.verdict.items.length, 5)
  assert.equal(["ok", "warn", "fail"].includes(reply.json.verdict.level), true)
  const worktrees = reply.json.verdict.items.find((item: any) => item.metric === "git.worktrees")
  assert.equal(worktrees.value, null, "a pending source has no number")
  assert.match(worktrees.detail, /贵部分/u)

  assert.equal(reply.json.scheduler.paused, false)
  assert.equal(reply.json.scheduler.countersSince, 0)
  assert.equal(reply.json.scheduler.heartbeat.lastTickAt, null)
  assert.equal(typeof reply.json.latency.eventReads.uptimeMs, "number")
  assert.equal(reply.json.memory.memories, 0)
  assert.equal(reply.json.memory.raw, 0)
  assert.deepEqual(Object.keys(reply.json.memory.compaction).sort(), [
    "claim",
    "failures",
    "last",
    "needsAttention",
    "pendingProposals",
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
  assert.equal(cold.json.queue.mergeAudit.ok, true)
  assert.equal(cold.json.queue.mergeAudit.unaudited, 0)
  assert.equal(cold.json.queue.git.worktrees, 0, "the main checkout is not a stray worktree")

  const warm = await observe()
  assert.equal(warm.status, 200, warm.text)
  assert.equal(warm.json.queue.cachedAt, cold.json.queue.cachedAt, "the cached numbers come back untouched")
  assert.equal(warm.json.queue.stale, false)

  const workerItem = warm.json.verdict.items.find((item: any) => item.metric === "workers.timeoutRate")
  assert.equal(workerItem.detail.includes("贵部分"), false, "a computed source replaces the pending note")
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
  const refused = await request(running.port, "POST", "/api/observe")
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
  assert.match(notes, /worker 的 ms 恒为 0/u)
  assert.match(notes, /scheduler\.todayTokens 与 usage 不同源/u)
  assert.match(notes, /封顶/u)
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
  { path: "cost", keys: ["avg7d", "byKind", "days", "notes", "today", "yesterday"] },
  { path: "cost.today", keys: ["cachedTokens", "calls", "completionTokens", "ms", "promptTokens"] },
  {
    path: "scheduler",
    keys: [
      "budget",
      "countersSince",
      "heartbeat",
      "lastSkipReason",
      "lastTickAt",
      "paused",
      "pump",
      "reason",
      "skipped",
      "suppressed",
      "ticksBySource",
      "todayBillableTokens",
      "todayTokens",
    ],
  },
  {
    path: "scheduler.pump",
    keys: [
      "backoffFailures",
      "enabled",
      "lastReason",
      "lastReasonAt",
      "pumpable",
      "pumped",
      "ready",
      "wakeCap",
      "wakesToday",
      "workersStarted",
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
    keys: ["claim", "failures", "last", "needsAttention", "pendingProposals", "retryAfter", "running"],
  },
  { path: "memory.metrics", keys: ["live", "ratio", "raw", "rejected", "rollbacks", "runs"] },
  { path: "memory.metrics.raw", keys: ["chars", "count", "oldestAgeMs", "oldestAt"] },
  { path: "memory.metrics.live", keys: ["chars", "count"] },
  { path: "memory.metrics.ratio", keys: ["definition", "denominator", "numerator", "value"] },
  { path: "memory.metrics.rejected", keys: ["anchors", "inventedIds", "visibility"] },
  { path: "memory.metrics.rollbacks", keys: ["agent", "human", "total"] },
  { path: "memory.metrics.runs", keys: ["count", "recent", "totals"] },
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
    keys: ["cachedAt", "disk", "error", "git", "jobsDirs", "mergeAudit", "stale", "workers"],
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
  { path: "queue.mergeAudit", keys: ["audited", "coverageRatio", "ok", "totalMerges", "unaudited"] },
  {
    path: "queue.disk",
    keys: ["eventsJsonlBytes", "jobsBytes", "memoryDbBytes", "storeSqliteBytes", "worktreesBytes"],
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
  for (const item of reply.json.verdict.items) expectKeys(item, `verdict.items[${item.metric}]`, VERDICT_ITEM_KEYS)
  for (const kind of reply.json.cost.byKind) expectKeys(kind, `cost.byKind[${kind.kind}]`, COST_KIND_KEYS)
  expectKeys(reply.json.cost.days[0], "cost.days[0]", COST_DAY_KEYS)
  for (const entry of reply.json.anomalies.counts) expectKeys(entry, `anomalies.counts[${entry.key}]`, ANOMALY_KEYS)
})
