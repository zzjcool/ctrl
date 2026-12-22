import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { listJobs } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { listPendingEdits } from "../memory/pending-edits.ts"
import { parseProposalTests } from "../memory/proposals.ts"
import { argCheckStats } from "../engine/arg-check-stats.ts"
import type { ArgCheckStats } from "../engine/arg-check-stats.ts"
import { eventsReadStats } from "../engine/log.ts"
import type { EventsReadStats } from "../engine/log.ts"
import { git, gitWorktreeList } from "../selfedit/git.ts"
import type { WorktreeEntry } from "../selfedit/git.ts"
import { loopLagSnapshot } from "./loop-lag.ts"
import type { LoopLagSnapshot } from "./loop-lag.ts"
import type { StreamStats } from "./event-bus.ts"
import { slowOpSnapshot } from "../shared/slow-op.ts"
import type { SlowOpSnapshot } from "../shared/slow-op.ts"
import { PROMPT_SELF_CHECK_KEY, readPromptInjection } from "./prompt-injection.ts"
import type { PromptInjectionSnapshot, PromptSelfCheckRecord, PromptSegment } from "./prompt-injection.ts"
import { readMeta } from "../memory/db.ts"

export const DIAGNOSTICS_DEFAULT_DAYS = 7

export const DIAGNOSTICS_MAX_DAYS = 90

export const DIAGNOSTICS_DAY_MS = 24 * 60 * 60 * 1000

export const SELF_BRANCH_PREFIX = "self"

const WORKER_BRANCH_PREFIX = "delegate"

const INFRA_WORKTREE_BRANCHES: readonly string[] = ["inbox", "release"]

const MERGE_QUEUE_WORKTREE_PREFIX = "ctrl-merge-queue-"

interface PromptCacheKindStats {
  promptTokens: number
  cachedTokens: number
  hitRate: number
  calls: number
}

interface PromptCacheStats {
  promptTokens: number
  cachedTokens: number
  hitRate: number
  byKind: Record<string, PromptCacheKindStats>
  errorCalls: number
  totalCalls: number
}

interface FlakeStats {
  totalProposals: number
  flakyProposals: number
  flakySlots: number
  bySlot: Record<string, number>
}

export interface WorkerStats {
  total: number
  succeeded: number
  failed: number
  timedOut: number
  killed: number
  running: number
  queued: number
  successRate: number
  timeoutRate: number
}

export interface GitHygieneStats {
  pendingEdits: number
  worktrees: number
  selfBranches: number
  workerBranches: number
}

export interface DiagnosticsSnapshot {
  generatedAt: string
  days: number
  streams: StreamStats | null
  loopLag: LoopLagSnapshot
  slowOps: SlowOpSnapshot
  eventReads: EventsReadStats
  argChecks: ArgCheckStats
  promptCache: PromptCacheStats
  flakes: FlakeStats
  workers: WorkerStats
  git: GitHygieneStats
  promptInjection?: PromptInjectionSnapshot
}

interface DiagnosticsInput {
  db: DatabaseSync
  agentHome: string
  repoRoot: string
  baseBranch: string
  days?: number
  now?: Date
  streams?: StreamStats | null
  prompt?: { agentName: string; cwd: string }
}

function clampDiagnosticsDays(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DIAGNOSTICS_DEFAULT_DAYS
  return Math.min(Math.floor(value), DIAGNOSTICS_MAX_DAYS)
}

export async function collectDiagnostics(input: DiagnosticsInput): Promise<DiagnosticsSnapshot> {
  const days = clampDiagnosticsDays(input.days)
  const now = input.now ?? new Date()
  const windowStart = new Date(now.getTime() - days * DIAGNOSTICS_DAY_MS).toISOString()
  const gitStats = await readGitHygiene(input.db, input.repoRoot)
  const promptInjection =
    input.prompt === undefined
      ? undefined
      : {
          ...readPromptInjection(input.agentHome, input.prompt.agentName, input.prompt.cwd),
          lastSelfCheck: readLastPromptSelfCheck(input.db),
        }
  return {
    generatedAt: now.toISOString(),
    days,
    streams: input.streams ?? null,
    loopLag: loopLagSnapshot(),
    slowOps: slowOpSnapshot(),
    eventReads: eventsReadStats(),
    argChecks: argCheckStats(),
    promptCache: readPromptCache(input.db, windowStart),
    flakes: readFlakes(input.db, windowStart),
    workers: readWorkers(input.db, input.agentHome),
    git: gitStats,
    ...(promptInjection === undefined ? {} : { promptInjection }),
  }
}

function isPromptSegment(value: unknown): value is PromptSegment {
  if (value === null || typeof value !== "object") return false
  const segment = value as Record<string, unknown>
  return (
    typeof segment.name === "string" &&
    typeof segment.length === "number" &&
    Number.isFinite(segment.length) &&
    typeof segment.hash === "string"
  )
}

function isPromptSelfCheckRecord(value: unknown): value is PromptSelfCheckRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.at === "string" &&
    typeof record.ok === "boolean" &&
    Array.isArray(record.problems) &&
    record.problems.every((problem) => typeof problem === "string") &&
    typeof record.length === "number" &&
    Number.isFinite(record.length) &&
    typeof record.hash === "string" &&
    Array.isArray(record.segments) &&
    record.segments.every(isPromptSegment)
  )
}

function readLastPromptSelfCheck(db: DatabaseSync): PromptSelfCheckRecord | null {
  try {
    const raw = readMeta(db, PROMPT_SELF_CHECK_KEY)
    if (raw === undefined) return null
    const parsed = JSON.parse(raw) as unknown
    return isPromptSelfCheckRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function readPromptCache(db: DatabaseSync, windowStart: string): PromptCacheStats {
  let rows = safeAll(db, "SELECT ts, kind, prompt_tokens, cached_tokens, ok FROM usage WHERE ts >= ?", windowStart)
  if (rows === undefined) {
    rows = safeAll(db, "SELECT ts, kind, prompt_tokens, 0 AS cached_tokens, ok FROM usage WHERE ts >= ?", windowStart)
  }
  const byKind: Record<string, PromptCacheKindStats> = {}
  let promptTokens = 0
  let cachedTokens = 0
  let errorCalls = 0
  let totalCalls = 0
  for (const row of rows ?? []) {
    const kind = typeof row.kind === "string" && row.kind !== "" ? row.kind : "unknown"
    const prompt = count(row.prompt_tokens)
    const cached = count(row.cached_tokens)
    promptTokens += prompt
    cachedTokens += cached
    totalCalls += 1
    if (Number(row.ok) === 0) errorCalls += 1
    const bucket = byKind[kind] ?? { promptTokens: 0, cachedTokens: 0, hitRate: 0, calls: 0 }
    bucket.promptTokens += prompt
    bucket.cachedTokens += cached
    bucket.calls += 1
    bucket.hitRate = rate(bucket.cachedTokens, bucket.promptTokens)
    byKind[kind] = bucket
  }
  return { promptTokens, cachedTokens, hitRate: rate(cachedTokens, promptTokens), byKind, errorCalls, totalCalls }
}

export function readFlakes(db: DatabaseSync, windowStart: string): FlakeStats {
  const rows = safeAll(db, "SELECT tests FROM proposals WHERE created_at >= ?", windowStart) ?? []
  const bySlot: Record<string, number> = {}
  let totalProposals = 0
  let flakyProposals = 0
  let flakySlots = 0
  for (const row of rows) {
    const tests = parseProposalTests(row.tests)
    if (tests === undefined) continue
    totalProposals += 1
    let flakyHere = 0
    for (const [slot, result] of Object.entries(tests)) {
      if (result.flaky !== true) continue
      flakyHere += 1
      bySlot[slot] = (bySlot[slot] ?? 0) + 1
    }
    if (flakyHere > 0) {
      flakyProposals += 1
      flakySlots += flakyHere
    }
  }
  return { totalProposals, flakyProposals, flakySlots, bySlot }
}

export function readWorkers(db: DatabaseSync, agentHome: string): WorkerStats {
  const rows = safeAll(db, "SELECT id, state, code, signal FROM jobs") ?? []
  const disk = new Map<string, JobView>()
  try {
    for (const job of listJobs(agentHome, { limit: 0 })) disk.set(job.id, job)
  } catch {

  }
  const timedOutIds = timedOutJobIds(db)
  const byId = new Map<string, Record<string, unknown>>()
  const ids = new Set<string>()
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : ""
    if (id === "") continue
    ids.add(id)
    byId.set(id, row)
  }
  for (const id of disk.keys()) ids.add(id)
  const stats: WorkerStats = {
    total: 0,
    succeeded: 0,
    failed: 0,
    timedOut: 0,
    killed: 0,
    running: 0,
    queued: 0,
    successRate: 0,
    timeoutRate: 0,
  }
  for (const id of ids) {
    const row = byId.get(id) ?? {}
    const job = disk.get(id)
    const state = typeof row.state === "string" ? row.state : job?.state ?? ""
    const code = jobCode(row.code) ?? job?.code
    const signal = typeof row.signal === "string" ? row.signal : job?.signal
    stats.total += 1
    const timedOut = timedOutIds.has(id) || signal === "SIGKILL"
    if (state === "running") stats.running += 1
    else if (state === "queued") stats.queued += 1
    else if (timedOut) stats.timedOut += 1
    else if (state === "killed") stats.killed += 1
    else if (state === "exited" && code === 0) stats.succeeded += 1
    else if (state === "failed" || (state === "exited" && code !== 0) || state === "lost") stats.failed += 1
  }
  stats.successRate = rate(stats.succeeded, stats.total)
  stats.timeoutRate = rate(stats.timedOut, stats.total)
  return stats
}

function timedOutJobIds(db: DatabaseSync): Set<string> {
  const rows = safeAll(db, "SELECT job_id FROM proposals WHERE job_id IS NOT NULL AND reason IN ('timeout', 'timeout_green')") ?? []
  const ids = new Set<string>()
  for (const row of rows) if (typeof row.job_id === "string" && row.job_id !== "") ids.add(row.job_id)
  return ids
}


export async function readGitHygiene(db: DatabaseSync, repoRoot: string): Promise<GitHygieneStats> {
  let pendingEdits = 0
  try {
    pendingEdits = listPendingEdits(db).length
  } catch {

  }
  const entries = await gitWorktreeList(repoRoot).catch(() => undefined)
  const worktrees = (entries ?? []).filter(
    (entry) => !entry.bare && !samePath(entry.path, repoRoot) && !isInfraWorktree(entry),
  ).length
  const [selfBranches, workerBranches] = await Promise.all([
    countBranches(repoRoot, SELF_BRANCH_PREFIX),
    countBranches(repoRoot, WORKER_BRANCH_PREFIX),
  ])
  return { pendingEdits, worktrees: worktrees, selfBranches, workerBranches }
}

async function countBranches(repoRoot: string, prefix: string): Promise<number> {
  try {
    const result = await git(repoRoot, ["for-each-ref", "--format=%(refname:short)", `refs/heads/${prefix}`])
    if (!result.ok) return 0
    return result.stdout.split("\n").filter((line) => line.trim() !== "").length
  } catch {
    return 0
  }
}

export function isInfraWorktree(entry: WorktreeEntry): boolean {
  const branch = entry.branch?.replace(/^refs\/heads\//, "")
  if (branch !== undefined && INFRA_WORKTREE_BRANCHES.some((name) => branch === name || branch.startsWith(`${name}/`))) {
    return true
  }
  return entry.path.split(/[\\/]/).some((segment) => segment.startsWith(MERGE_QUEUE_WORKTREE_PREFIX))
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return resolve(a) === resolve(b)
  }
}

function safeAll(db: DatabaseSync, sql: string, ...params: Array<string | number>): Array<Record<string, unknown>> | undefined {
  try {
    return db.prepare(sql).all(...params) as Array<Record<string, unknown>>
  } catch {
    return undefined
  }
}

function jobCode(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "bigint") return Number(value)
  return undefined
}

function count(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  return 0
}

function rate(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0
  return Math.round((part / total) * 10_000) / 10_000
}
