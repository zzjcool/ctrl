import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { openMemoryDb, writeMeta } from "../../src/memory/db.ts"
import { listFocus } from "../../src/memory/focus.ts"
import { findFocusByKey } from "../../src/memory/focus-lookup.ts"
import { createProposal, updateProposal } from "../../src/memory/proposals.ts"
import {
  DEFAULT_DIAGNOSTICS_THRESHOLDS,
  DIAGNOSTICS_CHECKUP_META_KEY,
  checkupDate,
  checkupFocusKey,
  evaluateDiagnosticsThresholds,
  runDailyCheckup,
} from "../../src/server/diagnostics-checkup.ts"
import { collectDiagnostics, isInfraWorktree } from "../../src/server/diagnostics.ts"
import type { DiagnosticsSnapshot } from "../../src/server/diagnostics.ts"
import { git, gitWorktreeList, hardenedGitArgs, runCommand } from "../../src/selfedit/git.ts"
import { createHeartbeat } from "../../src/server/heartbeat.ts"
import { __resetLoopLagForTests, loopLagSnapshot, startLoopLagMonitor } from "../../src/server/loop-lag.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import { __resetSlowOpForTests, recordSlow, setSlowOpEnabled, slowOpSnapshot } from "../../src/shared/slow-op.ts"
import type { AppContext } from "../../src/server/route-shared.ts"

const NOW = new Date("2026-05-04T12:00:00.000Z")

const STAMP = NOW.toISOString()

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
      "mergeAudit",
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
    assert.equal(snapshot.mergeAudit.ok, true)
    assert.equal(snapshot.git.pendingEdits, 1)
    assert.equal(snapshot.git.worktrees, 0)
    assert.equal(snapshot.git.selfBranches, 0)
    assert.equal(snapshot.git.workerBranches, 0)
    assert.equal(snapshot.loopLag.samples, 0)
    assert.equal(snapshot.slowOps.total, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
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
    rmSync(home, { recursive: true, force: true })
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
    rmSync(home, { recursive: true, force: true })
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
    rmSync(home, { recursive: true, force: true })
    db.close()
  }
})

test("the merge audit alarm watches the self-edit window and ignores the legacy gap", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-merge-audit-"))
  try {
    seedAll(db)
    const snapshot = await collectDiagnostics({ db, agentHome: home, repoRoot: home, baseBranch: "main", now: NOW })
    const withWindow = (unaudited: number): DiagnosticsSnapshot => ({
      ...snapshot,
      mergeAudit: {
        ok: true,
        totalMerges: 269,
        audited: 67,
        unaudited: 202,
        coverageRatio: 0.249,
        recentWindow: { n: 20, audited: 18, coverageRatio: 0.9 },
        selfEditMerges: 233,
        selfEditAudited: 51,
        selfEditUnaudited: 182,
        selfEditWindow: {
          n: 20,
          audited: 20 - unaudited,
          unaudited,
          coverageRatio: (20 - unaudited) / 20,
        },
        liveBranches: { merged_no_audit: 72, empty: 20, unmerged: 16 },
      },
    })
    const legacy = evaluateDiagnosticsThresholds(withWindow(0), DEFAULT_DIAGNOSTICS_THRESHOLDS)
    assert.deepEqual(
      legacy.breaches.filter((breach) => breach.metric.startsWith("mergeAudit.")),
      [],
    )
    const leaked = evaluateDiagnosticsThresholds(withWindow(1), DEFAULT_DIAGNOSTICS_THRESHOLDS)
    const auditBreaches = leaked.breaches.filter((breach) => breach.metric.startsWith("mergeAudit."))
    assert.deepEqual(
      auditBreaches.map((breach) => [breach.metric, breach.observed, breach.threshold]),
      [["mergeAudit.recentUnaudited", 1, 0]],
    )
    assert.match(auditBreaches[0]?.detail ?? "", /历史缺口 202/u)
    assert.match(auditBreaches[0]?.detail ?? "", /最近 20 次自编辑合并里未审计 1 个/u)
  } finally {
    rmSync(home, { recursive: true, force: true })
    db.close()
  }
})

test("a fresh agent home does not inherit the repository's pre-ledger merges", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-fresh-home-"))
  const repo = join(home, "repo")
  const backdated = "2026-01-01T00:00:00.000Z"
  const gitAt = async (args: string[]): Promise<string> => {
    const result = await runCommand("git", hardenedGitArgs(args), {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_DATE: backdated, GIT_COMMITTER_DATE: backdated },
    })
    assert.equal(result.ok, true, result.stderr)
    return result.stdout
  }
  mkdirSync(repo)
  await gitAt(["init", "-q", "-b", "main"])
  await gitAt(["config", "user.email", "diagnostics@example.com"])
  await gitAt(["config", "user.name", "diagnostics"])
  writeFileSync(join(repo, "a.txt"), "a\n")
  await gitAt(["add", "a.txt"])
  await gitAt(["commit", "-qm", "init"])
  for (const index of [1, 2, 3]) {
    const branch = `self/h${index}`
    await gitAt(["checkout", "-q", "-b", branch, "main"])
    writeFileSync(join(repo, `h${index}.txt`), `${index}\n`)
    await gitAt(["add", "-A"])
    await gitAt(["commit", "-qm", `work ${index}`])
    await gitAt(["checkout", "-q", "main"])
    await gitAt(["merge", "--no-ff", branch, "-qm", `self-edit: merge ${branch}`])
  }
  const db = openMemoryDb(":memory:")
  try {
    seedAll(db)
    const snapshot = await collectDiagnostics({ db, agentHome: home, repoRoot: repo, baseBranch: "main", now: NOW })
    assert.equal(snapshot.mergeAudit.ok, true)
    assert.equal(snapshot.mergeAudit.selfEditMerges, 3)
    assert.equal(snapshot.mergeAudit.selfEditUnaudited, 3)
    assert.deepEqual(snapshot.mergeAudit.selfEditWindow, { n: 0, audited: 0, unaudited: 0, coverageRatio: 0 })
    assert.deepEqual(snapshot.mergeAudit.recentWindow, { n: 0, audited: 0, coverageRatio: 0 })
    const report = evaluateDiagnosticsThresholds(snapshot, DEFAULT_DIAGNOSTICS_THRESHOLDS)
    assert.deepEqual(
      report.breaches.filter((breach) => breach.metric.startsWith("mergeAudit.")),
      [],
      "merges made before this ledger existed can never be audited by it",
    )
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("the daily checkup runs once per day and dedupes its improvement focus", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-diagnostics-checkup-"))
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
    assert.equal(first.createdFocusIds.length, 1)
    const focus = listFocus(db, { limit: 50 })
    assert.equal(focus.length, 1)
    assert.equal(focus[0]?.source, "heartbeat")
    assert.equal(focus[0]?.title, "体检异常: promptCache.hitRate", "a checkup ticket names the metric it breached")
    assert.match(focus[0]?.text ?? "", /^体检异常: promptCache\.hitRate /u)
    assert.match(focus[0]?.accept ?? "", /promptCache\.hitRate/u)
    assert.match(String(focus[0]?.evidence?.[0] ?? ""), /observed=0\.3/u)
    const dayKey = checkupFocusKey("promptCache.hitRate", checkupDate(NOW))
    assert.equal(findFocusByKey(db, dayKey)?.id, first.createdFocusIds[0], "the ticket is named by metric and day")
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
    assert.deepEqual(rerun.createdFocusIds, first.createdFocusIds, "the day key reuses the row it opened")
    assert.equal(listFocus(db, { limit: 50 }).length, 1)
    const second = await runDailyCheckup({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: new Date(NOW.getTime() + 60_000),
      thresholds,
    })
    assert.equal(second.ran, false)
    assert.equal(listFocus(db, { limit: 50 }).length, 1)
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
    const reused = listFocus(db, { limit: 50 })
    assert.equal(reused.length, 1, "the same breach reuses the same focus instead of stacking a twin")
    assert.equal(reused[0]?.id, first.createdFocusIds[0])
  } finally {
    rmSync(home, { recursive: true, force: true })
    db.close()
  }
})

test("the heartbeat daily checkup hook fires on tick without changing the status shape", () => {
  const dates: string[] = []
  const heartbeat = createHeartbeat(
    {
      now: () => NOW.getTime(),
      usageToday: () => ({ tokens: 0 }),
      openFocus: () => 0,
      openProposals: () => [],
      lastEventAt: () => STAMP,
      turnRunning: () => true,
      start: () => {
        throw new Error("the checkup hook never starts a turn")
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
    assert.equal(heartbeat.tick(), false)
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
        openFocus: () => 0,
        openProposals: () => [],
        lastEventAt: () => STAMP,
        turnRunning: () => true,
        start: () => {},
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
    for (const section of ["loopLag", "slowOps", "promptCache", "flakes", "workers", "mergeAudit", "git", "argChecks"]) {
      assert.equal(typeof reply.json[section], "object", section)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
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
    rmSync(home, { recursive: true, force: true })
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
