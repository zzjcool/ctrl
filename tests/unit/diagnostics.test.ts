import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { migrate, openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { listFocus, upsertFocus } from "../../src/memory/focus.ts"
import { createQuestion, listQuestions } from "../../src/memory/questions.ts"
import { createProposal, updateProposal } from "../../src/memory/proposals.ts"
import {
  DEFAULT_DIAGNOSTICS_THRESHOLDS,
  DIAGNOSTICS_CHECKUP_LAST_KEY,
  DIAGNOSTICS_CHECKUP_META_KEY,
  DIAGNOSTICS_CHECKUP_PREFIX,
  DIAGNOSTICS_CHECKUP_SINCE_KEY,
  DIAGNOSTICS_CHECKUP_SOURCE,
  checkupDate,
  checkupFocusKey,
  currentDiagnosticsThresholds,
  evaluateDiagnosticsThresholds,
  runDailyCheckup,
} from "../../src/server/diagnostics-checkup.ts"
import type { DiagnosticsThresholds } from "../../src/server/diagnostics-checkup.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import { collectDiagnostics, isInfraWorktree } from "../../src/server/diagnostics.ts"
import type { DiagnosticsSnapshot } from "../../src/server/diagnostics.ts"
import { buildVerdict } from "../../src/server/observe-verdict.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"
import { git, gitWorktreeList } from "../../src/selfedit/git.ts"
import { createHeartbeat } from "../../src/server/heartbeat.ts"
import { __resetLoopLagForTests, loopLagSnapshot, startLoopLagMonitor } from "../../src/server/loop-lag.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import { __resetSlowOpForTests, recordSlow, setSlowOpEnabled, slowOpSnapshot } from "../../src/shared/slow-op.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-05-04T12:00:00.000Z")

const STAMP = NOW.toISOString()

afterEach(() => {
  resetSettings()
})

function thresholdSnapshot(overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
  return {
    generatedAt: STAMP,
    days: 7,
    streams: null,
    loopLag: {
      enabled: true,
      samples: 100,
      p50Ms: 1,
      p95Ms: 2,
      p99Ms: 100,
      maxMs: 120,
      over200: 0,
      blockedCount: 0,
      lastBlockedAt: null,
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
    argChecks: {
      uptimeMs: 1000,
      calls: 0,
      warned: 0,
      warnRate: 0,
      issues: { "unknown-key": 0, "missing-required": 0, type: 0, enum: 0 },
      tools: {},
    },
    promptCache: { promptTokens: 0, cachedTokens: 0, hitRate: 0, byKind: {}, errorCalls: 0, totalCalls: 0 },
    flakes: { totalProposals: 0, flakyProposals: 0, flakySlots: 0, bySlot: {} },
    workers: {
      total: 100,
      succeeded: 85,
      failed: 0,
      timedOut: 15,
      killed: 0,
      running: 0,
      queued: 0,
      successRate: 0.85,
      timeoutRate: 0.15,
    },
    git: { pendingEdits: 0, worktrees: 0, selfBranches: 0, workerBranches: 0 },
    ...overrides,
  }
}

function verdictItemOf(verdict: ReturnType<typeof buildVerdict>, metric: string) {
  const item = verdict.items.find((entry) => entry.metric === metric)
  assert.ok(item !== undefined, `${metric} must be in the verdict`)
  return item
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check() && Date.now() < deadline) await delay(10)
}

function seedUsage(db: DatabaseSync, ts: string): void {
  const insert = db.prepare(
    "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok, cached_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
  insert.run("u1", ts, "turn", "m", 100, 10, 20, 1, 50)
  insert.run("u2", ts, "dream", "m", 100, 10, 20, 0, 10)
}

function seedJob(db: DatabaseSync, id: string, state: string, code: number | null, signal: string | null): void {
  db.prepare(
    "INSERT INTO jobs(id, state, task, code, signal, elapsed_ms, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, state, `job ${id}`, code, signal, 100, STAMP)
}

function seedAll(db: DatabaseSync): void {
  seedUsage(db, STAMP)
  seedJob(db, "job-succeeded", "exited", 0, null)
  seedJob(db, "job-failed", "exited", 1, null)
  seedJob(db, "job-running", "running", null, null)
  seedJob(db, "job-queued", "queued", null, null)
  seedJob(db, "job-timeout", "killed", null, "SIGKILL")
  seedJob(db, "job-killed", "killed", null, "SIGINT")
  createProposal(db, {
    id: "20260504-100000",
    branch: "self/20260504-100000",
    base: "main",
    task: "flaky slots",
    status: "open",
    createdAt: STAMP,
    tests: { unit: { ok: true, flaky: true }, contract: { ok: true } },
  })
  createProposal(db, {
    id: "20260504-100001",
    branch: "self/20260504-100001",
    base: "main",
    task: "second flaky",
    status: "open",
    createdAt: STAMP,
    tests: { contract: { ok: true, flaky: true } },
  })
  createProposal(db, {
    id: "20260504-100002",
    branch: "self/20260504-100002",
    base: "main",
    task: "green",
    status: "open",
    createdAt: STAMP,
    tests: { unit: { ok: true }, e2e: { ok: true } },
  })
  createProposal(db, {
    id: "20260504-100003",
    branch: "self/20260504-100003",
    base: "main",
    task: "timed out worker",
    status: "failed",
    createdAt: STAMP,
    reason: "timeout",
  })
  updateProposal(db, "20260504-100003", { jobId: "job-timeout" })
  db.prepare(
    "INSERT INTO self_edit_pending(job_id, proposal_id, branch, base, task, created_at, phase) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("job-pending", "20260504-100004", "self/pending", "main", "pending edit", STAMP, "running")
}

function fakeMemoryIndex(db: DatabaseSync): AppContext["memory"] {
  return { handle: () => db } as unknown as AppContext["memory"]
}

function fakeRequest(method: string, url: string): IncomingMessage {
  return { method, url } as unknown as IncomingMessage
}

async function callDiagnostics(
  db: DatabaseSync,
  url: string,
  method = "GET",
  streams?: { stats: () => { active: number } },
): Promise<{ status: number; json: Record<string, unknown> }> {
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
    memory: fakeMemoryIndex(db),
    agentHome: "/nonexistent-diagnostics-home",
    repoRoot: "/nonexistent-diagnostics-repo",
    baseBranch: "main",
    ...(streams !== undefined ? { streams } : {}),
  } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, url), raw as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

test("the loop lag snapshot starts empty and remembers a live window", async () => {
  __resetLoopLagForTests()
  assert.deepEqual(loopLagSnapshot(), {
    enabled: false,
    samples: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0,
    over200: 0,
    blockedCount: 0,
    lastBlockedAt: null,
  })
  let clock = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    now: () => {
      clock += 260
      return clock
    },
    cpuUsage: () => ({ user: 0, system: 0 }),
    write: () => {},
  })
  try {
    await waitFor(() => loopLagSnapshot().samples > 0)
    const snapshot = loopLagSnapshot()
    assert.equal(snapshot.enabled, true)
    assert.ok(snapshot.samples >= 1)
    assert.equal(snapshot.maxMs, 255)
    assert.equal(snapshot.p99Ms, 255)
    assert.equal(snapshot.over200, snapshot.samples)
    assert.equal(snapshot.blockedCount, snapshot.samples)
    assert.equal(typeof snapshot.lastBlockedAt, "string")
  } finally {
    handle.stop()
    __resetLoopLagForTests()
  }
  assert.equal(loopLagSnapshot().enabled, false)
})

test("the slow op snapshot keeps a bounded top list per op", () => {
  __resetSlowOpForTests()
  setSlowOpEnabled(true)
  recordSlow("op.a", 60)
  recordSlow("op.a", 80)
  recordSlow("op.b", 200)
  recordSlow("op.c", 49)
  const snapshot = slowOpSnapshot()
  assert.equal(snapshot.enabled, true)
  assert.equal(snapshot.thresholdMs, 50)
  assert.equal(snapshot.total, 3)
  assert.deepEqual(snapshot.ops.map((entry) => entry.op), ["op.b", "op.a"])
  const first = snapshot.ops[1]
  assert.equal(first?.count, 2)
  assert.equal(first?.maxMs, 80)
  assert.equal(first?.avgMs, 70)
  assert.equal(snapshot.ops.length, slowOpSnapshot(1).ops.length + 1)
  assert.equal(slowOpSnapshot(1).ops.length, 1)
  setSlowOpEnabled(false)
  recordSlow("op.off", 999)
  assert.equal(slowOpSnapshot().total, 3)
  __resetSlowOpForTests()
  assert.equal(slowOpSnapshot().total, 0)
})

test("collectDiagnostics aggregates every health section", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-"))
  try {
    seedAll(db)
    const snapshot = await collectDiagnostics({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      days: 7,
      now: NOW,
    })
    assert.equal(snapshot.days, 7)
    assert.equal(snapshot.generatedAt, STAMP)
    assert.deepEqual(Object.keys(snapshot).sort(), [
      "argChecks",
      "days",
      "eventReads",
      "flakes",
      "generatedAt",
      "git",
      "loopLag",
      "promptCache",
      "slowOps",
      "streams",
      "workers",
    ])
    assert.equal(snapshot.promptCache.promptTokens, 200)
    assert.equal(snapshot.promptCache.cachedTokens, 60)
    assert.equal(snapshot.promptCache.hitRate, 0.3)
    assert.equal(snapshot.promptCache.errorCalls, 1)
    assert.equal(snapshot.promptCache.totalCalls, 2)
    assert.equal(snapshot.promptCache.byKind.turn?.hitRate, 0.5)
    assert.equal(snapshot.promptCache.byKind.dream?.hitRate, 0.1)
    assert.equal(snapshot.flakes.totalProposals, 3)
    assert.equal(snapshot.flakes.flakyProposals, 2)
    assert.equal(snapshot.flakes.flakySlots, 2)
    assert.deepEqual(snapshot.flakes.bySlot, { contract: 1, unit: 1 })
    assert.equal(snapshot.workers.total, 6)
    assert.equal(snapshot.workers.succeeded, 1)
    assert.equal(snapshot.workers.failed, 1)
    assert.equal(snapshot.workers.running, 1)
    assert.equal(snapshot.workers.queued, 1)
    assert.equal(snapshot.workers.timedOut, 1)
    assert.equal(snapshot.workers.killed, 1)
    assert.equal(snapshot.workers.successRate, 0.1667)
    assert.equal(snapshot.workers.timeoutRate, 0.1667)
    assert.equal(snapshot.git.pendingEdits, 1)
    assert.equal(snapshot.git.worktrees, 0)
    assert.equal(snapshot.git.selfBranches, 0)
    assert.equal(snapshot.git.workerBranches, 0)
    assert.equal(snapshot.loopLag.samples, 0)
    assert.equal(snapshot.slowOps.total, 0)
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("collectDiagnostics includes the prompt injection self-check when asked", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-prompt-"))
  try {
    seedAll(db)
    const snapshot = await collectDiagnostics({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: NOW,
      prompt: { agentName: "main", cwd: home },
    })
    assert.equal(snapshot.promptInjection?.available, false)
    assert.equal(snapshot.promptInjection?.ok, false)
    assert.deepEqual(snapshot.promptInjection?.problems, ["durable engine database not found"])
    assert.ok((snapshot.promptInjection?.expectedInstructionsLength ?? 0) > 0)
    assert.match(snapshot.promptInjection?.expectedInstructionsHash ?? "", /^[0-9a-f]{64}$/u)
    assert.match(snapshot.promptInjection?.effectiveInstructionsHash ?? "", /^[0-9a-f]{64}$/u)
    assert.ok((snapshot.promptInjection?.segments.length ?? 0) > 0)
    assert.equal(snapshot.promptInjection?.lastSelfCheck, null)
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("git hygiene counts stray worktrees but not the main checkout", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-git-"))
  const repo = join(home, "repo")
  const db = openMemoryDb(":memory:")
  try {
    mkdirSync(repo)
    seedAll(db)
    assert.equal((await git(repo, ["init", "-q", "-b", "main"])).ok, true)
    await git(repo, ["config", "user.email", "diagnostics@example.com"])
    await git(repo, ["config", "user.name", "diagnostics"])
    writeFileSync(join(repo, "a.txt"), "a\n")
    await git(repo, ["add", "a.txt"])
    const committed = await git(repo, ["commit", "-qm", "init"])
    assert.equal(committed.ok, true, committed.stderr)
    const added = await git(repo, ["worktree", "add", "-q", "--detach", join(home, "stray")])
    assert.equal(added.ok, true, added.stderr)
    const exact = await collectDiagnostics({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
    assert.equal(exact.git.worktrees, 1)
    const slashed = await collectDiagnostics({ db, agentHome: home, repoRoot: `${repo}/`, baseBranch: "main", now: NOW })
    assert.equal(slashed.git.worktrees, 1)
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("git hygiene leaves the infrastructure worktrees out of the leftover count", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-infra-"))
  const repo = join(home, "repo")
  const db = openMemoryDb(":memory:")
  try {
    mkdirSync(repo)
    seedAll(db)
    assert.equal((await git(repo, ["init", "-q", "-b", "main"])).ok, true)
    await git(repo, ["config", "user.email", "diagnostics@example.com"])
    await git(repo, ["config", "user.name", "diagnostics"])
    writeFileSync(join(repo, "a.txt"), "a\n")
    await git(repo, ["add", "a.txt"])
    const committed = await git(repo, ["commit", "-qm", "init"])
    assert.equal(committed.ok, true, committed.stderr)
    const inbox = join(home, "ctrl-inbox")
    const inboxAdded = await git(repo, ["worktree", "add", "-q", "-b", "inbox", inbox])
    assert.equal(inboxAdded.ok, true, inboxAdded.stderr)
    const release = join(home, "ctrl-release")
    const releaseAdded = await git(repo, ["worktree", "add", "-q", "-b", "release/v0.1.0", release])
    assert.equal(releaseAdded.ok, true, releaseAdded.stderr)
    const queue = join(home, "ctrl-merge-queue-IheDne", "tree")
    const queueAdded = await git(repo, ["worktree", "add", "-q", "--detach", queue])
    assert.equal(queueAdded.ok, true, queueAdded.stderr)
    const leftover = join(home, "worktrees", "delegate", "20261204T164521Z-fb3435")
    const leftoverAdded = await git(repo, [
      "worktree",
      "add",
      "-q",
      "-b",
      "delegate/20261204T164521Z-fb3435",
      leftover,
    ])
    assert.equal(leftoverAdded.ok, true, leftoverAdded.stderr)
    const listed = await gitWorktreeList(repo)
    assert.equal(listed?.length, 5, "the main checkout plus four registered worktrees")
    assert.deepEqual(
      (listed ?? []).filter((entry) => isInfraWorktree(entry)).map((entry) => entry.path).sort(),
      [inbox, release, queue].map((dir) => realpathSync(dir)).sort(),
    )
    const snapshot = await collectDiagnostics({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
    assert.equal(snapshot.git.worktrees, 1, "only the leftover delegate worktree counts")
    const report = evaluateDiagnosticsThresholds(snapshot, DEFAULT_DIAGNOSTICS_THRESHOLDS)
    assert.equal(
      report.breaches.some((breach) => breach.metric === "git.worktrees"),
      false,
      "three infrastructure worktrees plus one leftover stay under the threshold of six",
    )
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("threshold evaluation flags the metrics that left their bands", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-thresholds-"))
  try {
    seedAll(db)
    const snapshot = await collectDiagnostics({ db, agentHome: home, repoRoot: home, baseBranch: "main", now: NOW })
    const clean = evaluateDiagnosticsThresholds(snapshot, DEFAULT_DIAGNOSTICS_THRESHOLDS)
    assert.deepEqual(clean.breaches.map((breach) => breach.metric), [])
    const report = evaluateDiagnosticsThresholds(snapshot, {
      ...DEFAULT_DIAGNOSTICS_THRESHOLDS,
      minPromptTokensForCache: 1,
      minCacheHitRate: 0.9,
      maxWorkerTimeoutRate: 0.05,
    })
    assert.equal(report.ok, false)
    assert.deepEqual(
      report.breaches.map((breach) => breach.metric).sort(),
      ["promptCache.hitRate", "workers.timeoutRate"],
    )
    for (const breach of report.breaches) {
      assert.equal(typeof breach.observed, "number")
      assert.equal(typeof breach.threshold, "number")
      assert.ok(breach.detail.length > 0)
    }
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("the daily checkup records breach since without creating any focus", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-checkup-"))
  const focusCount = (): number => Number(db.prepare("SELECT count(*) AS n FROM focus").get()?.n)
  const readSince = (): Record<string, string> =>
    JSON.parse(readMeta(db, DIAGNOSTICS_CHECKUP_SINCE_KEY) ?? "{}") as Record<string, string>
  try {
    seedAll(db)
    const thresholds = { ...DEFAULT_DIAGNOSTICS_THRESHOLDS, minPromptTokensForCache: 1, minCacheHitRate: 0.9 }
    const first = await runDailyCheckup({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: NOW,
      thresholds,
    })
    assert.equal(first.ran, true)
    assert.equal(first.date, checkupDate(NOW))
    assert.deepEqual(first.breaches.map((breach) => breach.metric), ["promptCache.hitRate"])
    assert.equal(focusCount(), 0)
    assert.equal(listFocus(db, { includeDone: true, limit: "all" }).length, 0)
    assert.deepEqual(readSince(), { "promptCache.hitRate": checkupDate(NOW) })
    assert.equal(readMeta(db, DIAGNOSTICS_CHECKUP_META_KEY), checkupDate(NOW))
    const last = JSON.parse(readMeta(db, DIAGNOSTICS_CHECKUP_LAST_KEY) ?? "{}") as {
      date?: string
      breaches?: Array<Record<string, unknown>>
    }
    assert.equal(last.date, checkupDate(NOW))
    assert.equal(last.breaches?.length, 1)
    assert.equal(last.breaches?.[0]?.metric, "promptCache.hitRate")
    assert.equal(typeof last.breaches?.[0]?.observed, "number")
    assert.equal(typeof last.breaches?.[0]?.threshold, "number")
    assert.equal(typeof last.breaches?.[0]?.detail, "string")
    const second = await runDailyCheckup({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: new Date(NOW.getTime() + 60_000),
      thresholds,
    })
    assert.equal(second.ran, false, "the same-day marker stops a second run")
    assert.equal(focusCount(), 0)
    writeMeta(db, DIAGNOSTICS_CHECKUP_META_KEY, "2000-01-01")
    const rerun = await runDailyCheckup({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: NOW,
      thresholds,
    })
    assert.equal(rerun.ran, true, "the same day runs again once the day marker is gone")
    assert.equal(focusCount(), 0)
    assert.deepEqual(readSince(), { "promptCache.hitRate": checkupDate(NOW) })
    const nextDay = new Date(NOW.getTime() + 24 * 60 * 60 * 1000)
    const third = await runDailyCheckup({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: nextDay,
      thresholds,
    })
    assert.equal(third.ran, true)
    assert.equal(third.date, checkupDate(nextDay))
    assert.equal(focusCount(), 0, "next-day checkups still never create focus rows")
    assert.deepEqual(readSince(), { "promptCache.hitRate": checkupDate(NOW) }, "the earliest breach date is kept")
    const lastNext = JSON.parse(readMeta(db, DIAGNOSTICS_CHECKUP_LAST_KEY) ?? "{}") as { date?: string }
    assert.equal(lastNext.date, checkupDate(nextDay))
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("the migration removes legacy system checkup focuses and keeps real agent rows and since dates", () => {
  const db = openMemoryDb(":memory:")
  try {
    const oldDay = new Date(2026, 3, 30, 9, 0, 0)
    const oldDate = checkupDate(oldDay)
    const legacy = upsertFocus(db, {
      id: "foc-checkup-legacy",
      text: `${DIAGNOSTICS_CHECKUP_PREFIX}: promptCache.hitRate 超出阈值`,
      title: `${DIAGNOSTICS_CHECKUP_PREFIX}: promptCache.hitRate`,
      state: "open",
      evidence: [`self-check ${oldDate} promptCache.hitRate observed=0.1 threshold=0.2`],
      key: checkupFocusKey("promptCache.hitRate", oldDate),
      source: DIAGNOSTICS_CHECKUP_SOURCE,
      now: new Date(2026, 4, 1, 9, 0, 0),
    })
    createQuestion(db, { text: "旧体检问句", focusId: legacy.id, now: oldDay })
    const renamed = upsertFocus(db, {
      id: "foc-checkup-renamed",
      text: `${DIAGNOSTICS_CHECKUP_PREFIX}: git.worktrees 超出阈值`,
      title: `${DIAGNOSTICS_CHECKUP_PREFIX}: git.worktrees`,
      state: "dropped",
      key: checkupFocusKey("git.worktrees", "2026-04-29"),
      source: "user",
      now: new Date(2026, 3, 29, 15, 0, 0),
    })
    createQuestion(db, { text: "旧体检问句二", focusId: renamed.id, now: oldDay })
    const agent = upsertFocus(db, {
      id: "foc-agent-checkup-repair",
      text: `${DIAGNOSTICS_CHECKUP_PREFIX}: promptCache.hitRate 修复记录`,
      state: "doing",
      key: "agent/checkup-repair",
      source: "agent",
      now: oldDay,
    })
    writeMeta(db, DIAGNOSTICS_CHECKUP_SINCE_KEY, JSON.stringify({ "loopLag.p99Ms": "2026-04-01" }))
    migrate(db)
    const remaining = listFocus(db, { includeDone: true, limit: "all" })
    assert.deepEqual(remaining.map((item) => item.id), [agent.id])
    assert.equal(remaining[0]?.source, "agent")
    assert.equal(remaining[0]?.text, `${DIAGNOSTICS_CHECKUP_PREFIX}: promptCache.hitRate 修复记录`)
    const since = JSON.parse(readMeta(db, DIAGNOSTICS_CHECKUP_SINCE_KEY) ?? "{}") as Record<string, string>
    assert.equal(since["promptCache.hitRate"], oldDate)
    assert.equal(since["git.worktrees"], "2026-04-29")
    assert.equal(since["loopLag.p99Ms"], "2026-04-01")
    assert.equal(listQuestions(db, { focusId: legacy.id }).length, 0)
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM questions").get()?.n), 0)
  } finally {
    db.close()
  }
})

async function callFocusList(db: DatabaseSync): Promise<{ status: number; json: Record<string, unknown> }> {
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
    memory: fakeMemoryIndex(db),
    agentHome: "/nonexistent-diagnostics-home",
  } as unknown as AppContext
  const url = new URL("http://127.0.0.1/api/focus?all=1&limit=all")
  await handleMemoryRoutes(
    fakeRequest("GET", url.toString()),
    raw as unknown as ServerResponse,
    ctx,
    url,
    "GET",
    ["", "focus"],
  )
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

test("the daily checkup leaves no system checkup entries in the focus API", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-api-"))
  try {
    seedAll(db)
    const thresholds = { ...DEFAULT_DIAGNOSTICS_THRESHOLDS, minPromptTokensForCache: 1, minCacheHitRate: 0.9 }
    const result = await runDailyCheckup({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: NOW,
      thresholds,
    })
    assert.equal(result.ran, true)
    assert.deepEqual(result.breaches.map((breach) => breach.metric), ["promptCache.hitRate"])
    const reply = await callFocusList(db)
    assert.equal(reply.status, 200, JSON.stringify(reply.json))
    const items = reply.json.items as Array<Record<string, unknown>>
    assert.equal(items.length, 0)
    assert.equal(
      items.some((item) => String(item.text ?? "").includes(DIAGNOSTICS_CHECKUP_PREFIX)),
      false,
    )
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

const STALE_FOCUS = [
  {
    id: "foc-checkup",
    text: "体检异常: promptCache.hitRate",
    state: "open" as const,
    updatedAt: new Date(NOW.getTime() - 4 * 24 * 60 * 60 * 1000).toISOString(),
  },
]

test("the heartbeat daily checkup hook fires on tick without changing the status shape", () => {
  const dates: string[] = []
  const items: unknown[] = []
  const heartbeat = createHeartbeat(
    {
      now: () => NOW.getTime(),
      usageToday: () => ({ tokens: 0 }),
      openFocus: () => 1,
      openProposals: () => [],
      staleFocus: () => STALE_FOCUS,
      lastEventAt: () => new Date(NOW.getTime() - 90 * 60_000).toISOString(),
      notify: (attention) => {
        items.push(attention)
        throw new Error("the checkup hook never lands a notice")
      },
      readCounter: () => 0,
      writeCounter: () => {},
      onDailyCheckup: (date) => {
        dates.push(date)
      },
    },
    { tickMs: 0 },
  )
  try {
    assert.equal(heartbeat.tick(), false, "a notice that never landed is not a beat")
    assert.equal(items.length, 1, "the stale focus was turned into an attention item before the sink refused")
    assert.deepEqual(dates, [checkupDate(NOW)])
    assert.deepEqual(Object.keys(heartbeat.status()).sort(), [
      "blocked",
      "lastCheckAt",
      "lastDispatchAt",
      "lastError",
      "lastSettleAt",
      "lastSkipReason",
      "lastTickAt",
    ])
    const broken = createHeartbeat(
      {
        now: () => NOW.getTime(),
        usageToday: () => ({ tokens: 0 }),
        openFocus: () => 1,
        openProposals: () => [],
        staleFocus: () => STALE_FOCUS,
        lastEventAt: () => new Date(NOW.getTime() - 90 * 60_000).toISOString(),
        notify: () => {
          throw new Error("the checkup hook never lands a notice")
        },
        readCounter: () => 0,
        writeCounter: () => {},
        onDailyCheckup: () => {
          throw new Error("checkup exploded")
        },
      },
      { tickMs: 0 },
    )
    try {
      assert.equal(broken.tick(), false)
    } finally {
      broken.stop()
    }
  } finally {
    heartbeat.stop()
  }
})

test("the diagnostics route validates days and methods and returns the snapshot", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-route-"))
  try {
    seedAll(db)
    const invalid = await callDiagnostics(db, "/api/diagnostics?days=abc")
    assert.equal(invalid.status, 400)
    assert.match(String(invalid.json.error), /days must be an integer between 1 and 90/u)
    assert.equal((await callDiagnostics(db, "/api/diagnostics?days=0")).status, 400)
    assert.equal((await callDiagnostics(db, "/api/diagnostics?days=91")).status, 400)
    const refused = await callDiagnostics(db, "/api/diagnostics", "POST")
    assert.equal(refused.status, 405)
    const reply = await callDiagnostics(db, "/api/diagnostics?days=3")
    assert.equal(reply.status, 200)
    assert.equal(reply.json.days, 3)
    for (const section of ["loopLag", "slowOps", "promptCache", "flakes", "workers", "git", "argChecks"]) {
      assert.equal(typeof reply.json[section], "object", section)
    }
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("collectDiagnostics carries the stream snapshot when the route hands one over", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-streams-"))
  try {
    seedAll(db)
    const withStreams = await collectDiagnostics({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: NOW,
      streams: { active: 2 },
    })
    assert.deepEqual(withStreams.streams, { active: 2 })
    const without = await collectDiagnostics({ db, agentHome: home, repoRoot: home, baseBranch: "main", now: NOW })
    assert.equal(without.streams, null, "a server with no stream hub reports null instead of guessing")
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("the diagnostics route reports live stream connections", async () => {
  const db = openMemoryDb(":memory:")
  try {
    seedAll(db)
    const reply = await callDiagnostics(db, "/api/diagnostics?days=1", "GET", { stats: () => ({ active: 3 }) })
    assert.equal(reply.status, 200)
    assert.deepEqual(reply.json.streams, { active: 3 })
    const bare = await callDiagnostics(db, "/api/diagnostics?days=1")
    assert.equal(bare.json.streams, null, "no hub on the context reads as null, not as zero clients")
  } finally {
    db.close()
  }
})

test("the observe settings defaults match DEFAULT_DIAGNOSTICS_THRESHOLDS", () => {
  resetSettings()
  assert.deepEqual(DEFAULT_DIAGNOSTICS_THRESHOLDS, {
    minPromptTokensForCache: 20_000,
    minCacheHitRate: 0.2,
    maxWorkerTimeoutRate: 0.25,
    maxWorktrees: 10,
    maxLoopLagP99Ms: 500,
  })
  assert.equal(getIntSetting("observeMaxWorktrees"), DEFAULT_DIAGNOSTICS_THRESHOLDS.maxWorktrees)
  assert.equal(getIntSetting("observeMaxWorkerTimeoutRatePct"), 25)
  assert.equal(
    getIntSetting("observeMaxWorkerTimeoutRatePct") / 100,
    DEFAULT_DIAGNOSTICS_THRESHOLDS.maxWorkerTimeoutRate,
  )
  assert.equal(getIntSetting("observeMaxLoopLagP99Ms"), DEFAULT_DIAGNOSTICS_THRESHOLDS.maxLoopLagP99Ms)
  assert.equal(getIntSetting("observeMinCacheHitRatePct"), 20)
  assert.equal(getIntSetting("observeMinCacheHitRatePct") / 100, DEFAULT_DIAGNOSTICS_THRESHOLDS.minCacheHitRate)
  assert.equal(getIntSetting("observeMinPromptTokens"), DEFAULT_DIAGNOSTICS_THRESHOLDS.minPromptTokensForCache)
  const live: DiagnosticsThresholds = currentDiagnosticsThresholds()
  assert.deepEqual(live, DEFAULT_DIAGNOSTICS_THRESHOLDS)
})

test("the worktree threshold follows observeMaxWorktrees in evaluation and verdict", () => {
  const snapshot = thresholdSnapshot({
    git: { pendingEdits: 0, worktrees: 14, selfBranches: 9, workerBranches: 5 },
  })
  seedSettings({ observeMaxWorktrees: 20 })
  assert.equal(currentDiagnosticsThresholds().maxWorktrees, 20)
  assert.equal(evaluateDiagnosticsThresholds(snapshot).breaches.some((breach) => breach.metric === "git.worktrees"), false)
  const relaxedItem = verdictItemOf(
    buildVerdict({ snapshot, sinceByMetric: {}, unavailable: {} }),
    "git.worktrees",
  )
  assert.equal(relaxedItem.threshold, 20)
  assert.equal(relaxedItem.breached, false)
  assert.match(relaxedItem.detail, /14/u)
  assert.match(relaxedItem.detail, /20/u)

  seedSettings({ observeMaxWorktrees: 10 })
  const breach = evaluateDiagnosticsThresholds(snapshot).breaches.find((entry) => entry.metric === "git.worktrees")
  assert.ok(breach !== undefined)
  assert.equal(breach.threshold, 10)
  assert.match(breach.detail, /14/u)
  assert.match(breach.detail, /阈值 10/u)
  const strictItem = verdictItemOf(
    buildVerdict({ snapshot, sinceByMetric: {}, unavailable: {} }),
    "git.worktrees",
  )
  assert.equal(strictItem.threshold, 10)
  assert.equal(strictItem.breached, true)
  assert.match(strictItem.detail, /14/u)
  assert.match(strictItem.detail, /阈值 10/u)
})

test("the loop lag threshold follows observeMaxLoopLagP99Ms in evaluation and verdict", () => {
  const base = thresholdSnapshot()
  const snapshot = thresholdSnapshot({ loopLag: { ...base.loopLag, p99Ms: 800, maxMs: 900 } })
  resetSettings()
  const defaultBreach = evaluateDiagnosticsThresholds(snapshot).breaches.find((entry) => entry.metric === "loopLag.p99Ms")
  assert.ok(defaultBreach !== undefined)
  assert.equal(defaultBreach.threshold, 500)

  seedSettings({ observeMaxLoopLagP99Ms: 2000 })
  assert.equal(currentDiagnosticsThresholds().maxLoopLagP99Ms, 2000)
  assert.equal(evaluateDiagnosticsThresholds(snapshot).breaches.some((entry) => entry.metric === "loopLag.p99Ms"), false)
  const relaxedItem = verdictItemOf(
    buildVerdict({ snapshot, sinceByMetric: {}, unavailable: {} }),
    "loopLag.p99Ms",
  )
  assert.equal(relaxedItem.threshold, 2000)
  assert.equal(relaxedItem.breached, false)

  seedSettings({ observeMaxLoopLagP99Ms: 500 })
  const strictBreach = evaluateDiagnosticsThresholds(snapshot).breaches.find((entry) => entry.metric === "loopLag.p99Ms")
  assert.ok(strictBreach !== undefined)
  assert.equal(strictBreach.threshold, 500)
})

test("the percentage observe settings drive the worker timeout and prompt cache thresholds", () => {
  resetSettings()
  const workerSnapshot = thresholdSnapshot()
  assert.equal(evaluateDiagnosticsThresholds(workerSnapshot).breaches.some((entry) => entry.metric === "workers.timeoutRate"), false)
  seedSettings({ observeMaxWorkerTimeoutRatePct: 10 })
  assert.equal(currentDiagnosticsThresholds().maxWorkerTimeoutRate, 0.1)
  const workerBreach = evaluateDiagnosticsThresholds(workerSnapshot).breaches.find(
    (entry) => entry.metric === "workers.timeoutRate",
  )
  assert.ok(workerBreach !== undefined)
  assert.equal(workerBreach.threshold, 0.1)
  const workerItem = verdictItemOf(
    buildVerdict({ snapshot: workerSnapshot, sinceByMetric: {}, unavailable: {} }),
    "workers.timeoutRate",
  )
  assert.equal(workerItem.threshold, 0.1)
  assert.equal(workerItem.breached, true)
  assert.match(workerItem.detail, /15\.0%/)
  assert.match(workerItem.detail, /10\.0%/)

  resetSettings()
  const cacheSnapshot = thresholdSnapshot({
    promptCache: { promptTokens: 40_000, cachedTokens: 4_000, hitRate: 0.1, byKind: {}, errorCalls: 0, totalCalls: 10 },
  })
  const cacheBreach = evaluateDiagnosticsThresholds(cacheSnapshot).breaches.find(
    (entry) => entry.metric === "promptCache.hitRate",
  )
  assert.ok(cacheBreach !== undefined)
  assert.equal(cacheBreach.threshold, 0.2)
  seedSettings({ observeMinCacheHitRatePct: 50 })
  assert.equal(currentDiagnosticsThresholds().minCacheHitRate, 0.5)
  const strictCacheItem = verdictItemOf(
    buildVerdict({ snapshot: cacheSnapshot, sinceByMetric: {}, unavailable: {} }),
    "promptCache.hitRate",
  )
  assert.equal(strictCacheItem.threshold, 0.5)
  assert.equal(strictCacheItem.breached, true)
  assert.match(strictCacheItem.detail, /10\.0%/)
  assert.match(strictCacheItem.detail, /50\.0%/)

  seedSettings({ observeMinCacheHitRatePct: 20, observeMinPromptTokens: 50_000 })
  assert.equal(currentDiagnosticsThresholds().minPromptTokensForCache, 50_000)
  assert.equal(evaluateDiagnosticsThresholds(cacheSnapshot).breaches.some((entry) => entry.metric === "promptCache.hitRate"), false)
  const skippedItem = verdictItemOf(
    buildVerdict({ snapshot: cacheSnapshot, sinceByMetric: {}, unavailable: {} }),
    "promptCache.hitRate",
  )
  assert.equal(skippedItem.threshold, 0.2)
  assert.equal(skippedItem.breached, false)
})
