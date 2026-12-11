import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const DIAGNOSTICS_CLI_PATH = `${API_ROOT}/diagnostics`

export interface CliLoopLag {
  enabled?: boolean
  samples?: number
  p50Ms?: number
  p95Ms?: number
  maxMs?: number
  over200?: number
}

export interface CliSlowOps {
  enabled?: boolean
  thresholdMs?: number
  total?: number
}

export interface CliStreams {
  active?: number
}

export interface CliEventsReadBucket {
  reads?: number
}

export interface CliEventsReads {
  hit?: CliEventsReadBucket
  full?: CliEventsReadBucket
}

export interface CliArgChecks {
  calls?: number
  warned?: number
}

export interface CliPromptCache {
  promptTokens?: number
  cachedTokens?: number
  hitRate?: number
  errorCalls?: number
  totalCalls?: number
}

export interface CliFlakes {
  totalProposals?: number
  flakyProposals?: number
  flakySlots?: number
}

export interface CliWorkerStats {
  total?: number
  succeeded?: number
  failed?: number
  timedOut?: number
  killed?: number
  running?: number
  queued?: number
  successRate?: number
}

export interface CliGitHygiene {
  pendingEdits?: number
  worktrees?: number
  selfBranches?: number
  workerBranches?: number
}

export interface CliDiagnostics {
  generatedAt?: string
  days?: number
  streams?: CliStreams | null
  loopLag?: CliLoopLag
  slowOps?: CliSlowOps
  eventReads?: CliEventsReads
  argChecks?: CliArgChecks
  promptCache?: CliPromptCache
  flakes?: CliFlakes
  workers?: CliWorkerStats
  git?: CliGitHygiene
}

export async function runDoctorCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const snapshot = await apiRequest<CliDiagnostics>(DIAGNOSTICS_CLI_PATH, requestOf(options))
    out(options.json ? JSON.stringify(snapshot, null, 2) : formatDiagnostics(snapshot))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatDiagnostics(snapshot: CliDiagnostics): string {
  const days = count(snapshot.days)
  const lines = [`ctrl doctor — last ${days} day${days === 1 ? "" : "s"}, generated ${snapshot.generatedAt ?? "-"}`]
  lines.push(`  ${workersLine(snapshot.workers)}`)
  lines.push(`  ${flakesLine(snapshot.flakes)}`)
  lines.push(`  ${cacheLine(snapshot.promptCache)}`)
  lines.push(`  ${gitLine(snapshot.git)}`)
  lines.push(`  ${loopLagLine(snapshot.loopLag)}`)
  lines.push(`  ${slowOpsLine(snapshot.slowOps)}`)
  lines.push(`  ${readsLine(snapshot.eventReads)}`)
  lines.push(`  ${argChecksLine(snapshot.argChecks)}`)
  lines.push(`  streams: ${count(snapshot.streams?.active)} clients`)
  return lines.join("\n")
}

function workersLine(workers: CliWorkerStats | undefined): string {
  const total = count(workers?.total)
  return (
    `workers: ${count(workers?.running)} running, ${count(workers?.queued)} queued, ` +
    `${count(workers?.succeeded)} ok, ${count(workers?.failed)} failed, ${count(workers?.timedOut)} timed out, ` +
    `${count(workers?.killed)} killed (${total} total, success ${rate(workers?.successRate)})`
  )
}

function flakesLine(flakes: CliFlakes | undefined): string {
  return `flakes: ${count(flakes?.flakyProposals)}/${count(flakes?.totalProposals)} proposals carry a flaky slot (${count(flakes?.flakySlots)} slots)`
}

function cacheLine(cache: CliPromptCache | undefined): string {
  return (
    `prompt cache: hit ${rate(cache?.hitRate)} (${tokens(cache?.promptTokens)} prompt, ${tokens(cache?.cachedTokens)} cached, ` +
    `${count(cache?.totalCalls)} calls, ${count(cache?.errorCalls)} errors)`
  )
}

function gitLine(git: CliGitHygiene | undefined): string {
  return (
    `git: ${count(git?.pendingEdits)} pending edits, ${count(git?.worktrees)} worktrees ` +
    `(${count(git?.selfBranches)} self, ${count(git?.workerBranches)} worker branches)`
  )
}

function loopLagLine(lag: CliLoopLag | undefined): string {
  if (lag?.enabled !== true) return `loop lag: off (${count(lag?.samples)} samples)`
  return `loop lag: p50 ${count(lag.p50Ms)}ms, p95 ${count(lag.p95Ms)}ms, max ${count(lag.maxMs)}ms, ${count(lag.over200)} over 200ms`
}

function slowOpsLine(slow: CliSlowOps | undefined): string {
  if (slow?.enabled !== true) return "slow ops: off"
  return `slow ops: ${count(slow.total)} over ${count(slow.thresholdMs)}ms`
}

function readsLine(reads: CliEventsReads | undefined): string {
  return `event reads: ${count(reads?.hit?.reads)} incremental, ${count(reads?.full?.reads)} full`
}

function argChecksLine(checks: CliArgChecks | undefined): string {
  return `arg checks: ${count(checks?.calls)} calls, ${count(checks?.warned)} warned`
}

function rate(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "-"
}

function tokens(value: number | undefined): string {
  const total = count(value)
  if (total < 1_000) return String(total)
  if (total < 1_000_000) return `${(total / 1_000).toFixed(1)}k`
  return `${(total / 1_000_000).toFixed(2)}M`
}

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}
