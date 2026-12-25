import { errorMessage } from "../../shared/strings.ts"
import { OBSERVE_PATH } from "../../server/observe-types.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

const OBSERVE_CLI_PATH = OBSERVE_PATH

interface CliObserveVerdictItem {
  metric?: string
  label?: string
  value?: number | null
  threshold?: number
  breached?: boolean
  detail?: string
}

interface CliObserveVerdict {
  level?: string
  items?: CliObserveVerdictItem[]
}

interface CliObserveUsageBucket {
  calls?: number
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
}

interface CliObserveCost {
  today?: CliObserveUsageBucket
  avg7d?: CliObserveUsageBucket | null
  notes?: string[]
}

interface CliObserveWorkers {
  total?: number
  succeeded?: number
  failed?: number
  running?: number
  queued?: number
}

interface CliObserveQueue {
  workers?: CliObserveWorkers
  jobsDirs?: { orphan?: number; total?: number }
  disk?: Record<string, number>
  error?: string | null
  stale?: boolean
}

interface CliObserveMemory {
  memories?: number | null
  raw?: number | null
  summaries?: number
  edges?: number
}

interface CliObserveLatency {
  loopLag?: { enabled?: boolean; p95Ms?: number | null; blockedCount?: number }
  slowOps?: { enabled?: boolean; total?: number }
}

interface CliObserveScheduler {
  ticks?: number
  processed?: number
  created?: number
  skipped?: number
  failed?: number
  missed?: number
  lastTickAt?: number | null
  lastDispatchAt?: number | null
  lastSkipReason?: string | null
  lastError?: string | null
}

interface CliObserveAnomalies {
  truncated?: boolean
  counts?: { label?: string; count?: number }[]
}

interface CliObserveLoops {
  inbox?: {
    pending?: number | null
    limit?: number | null
    consumedSeq?: number | null
    rejected429?: number | null
    coalescedBatches?: number | null
  }
  steer?: { steered?: number | null; fallback?: number | null; failed?: number | null }
  focusEngine?: {
    ready?: number | null
    oldestReadyWaitMs?: number | null
    relays?: number | null
    leaseReclaimed?: number | null
    guardrailTrips?: number | null
  }
}

interface CliObserveReport {
  generatedAt?: string
  days?: number
  verdict?: CliObserveVerdict
  cost?: CliObserveCost
  scheduler?: CliObserveScheduler
  latency?: CliObserveLatency
  memory?: CliObserveMemory
  queue?: CliObserveQueue
  loops?: CliObserveLoops
  anomalies?: CliObserveAnomalies
}

interface ObserveOptions extends ClientOptions {
  days?: number
}

function observePath(days?: number): string {
  return days === undefined ? OBSERVE_CLI_PATH : `${OBSERVE_CLI_PATH}?days=${days}`
}

export async function runObserveCommand(options: ObserveOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const report = await apiRequest<CliObserveReport>(observePath(options.days), requestOf(options))
    out(options.json ? JSON.stringify(report, null, 2) : formatObserve(report))
    return report.verdict?.level === "fail" ? 1 : 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

function formatObserve(report: CliObserveReport): string {
  const days = count(report.days)
  const lines = [
    `ctrl observe — verdict ${report.verdict?.level ?? "unknown"}, last ${days} day${days === 1 ? "" : "s"}, generated ${report.generatedAt ?? "-"}`,
  ]
  lines.push(`  ${verdictLine(report.verdict)}`)
  lines.push(`  ${costLine(report.cost)}`)
  lines.push(`  ${workersLine(report.queue)}`)
  lines.push(`  ${schedulerLine(report.scheduler)}`)
  lines.push(`  ${loopsLine(report.loops)}`)
  lines.push(`  ${memoryLine(report.memory)}`)
  lines.push(`  ${latencyLine(report.latency)}`)
  lines.push(`  ${diskLine(report.queue)}`)
  lines.push(`  ${anomaliesLine(report.anomalies)}`)
  return lines.join("\n")
}

function verdictLine(verdict: CliObserveVerdict | undefined): string {
  const items = verdict?.items ?? []
  const breached = items.filter((item) => item.breached === true)
  if (items.length === 0) return "checks: none reported"
  if (breached.length === 0) return `checks: ${items.length} in range`
  const named = breached
    .slice(0, 3)
    .map((item) => item.detail !== undefined && item.detail !== "" ? item.detail : `${item.label ?? item.metric ?? "check"} ${valueOf(item)}`)
  const more = breached.length > named.length ? ` (+${breached.length - named.length} more)` : ""
  return `checks: ${breached.length}/${items.length} out of range — ${named.join("; ")}${more}`
}

function valueOf(item: CliObserveVerdictItem): string {
  const value = typeof item.value === "number" ? String(item.value) : "?"
  const threshold = typeof item.threshold === "number" ? ` vs ${item.threshold}` : ""
  return `${value}${threshold}`
}

function costLine(cost: CliObserveCost | undefined): string {
  const today = cost?.today
  const avg = cost?.avg7d
  return (
    `cost: today ${tokens(today?.promptTokens)} in / ${tokens(today?.completionTokens)} out, ${count(today?.calls)} calls; ` +
    `7d avg ${tokens(avg?.promptTokens)} in, ${count(avg?.calls)} calls`
  )
}

function workersLine(queue: CliObserveQueue | undefined): string {
  const workers = queue?.workers
  return (
    `workers: ${count(workers?.running)} running, ${count(workers?.queued)} queued, ${count(workers?.succeeded)} ok, ` +
    `${count(workers?.failed)} failed (${count(workers?.total)} total)`
  )
}

function schedulerLine(scheduler: CliObserveScheduler | undefined): string {
  return (
    `scheduler: ticks ${count(scheduler?.ticks)}, processed ${count(scheduler?.processed)}, ` +
    `created ${count(scheduler?.created)}, skipped ${count(scheduler?.skipped)}, failed ${count(scheduler?.failed)}, ` +
    `missed ${count(scheduler?.missed)}, last tick ${stampOf(scheduler?.lastTickAt)}, last dispatch ${stampOf(scheduler?.lastDispatchAt)}`
  )
}

function stampOf(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : "—"
}

function loopsLine(loops: CliObserveLoops | undefined): string {
  const inbox = loops?.inbox
  const steer = loops?.steer
  const engine = loops?.focusEngine
  return (
    `loops: inbox ${dash(inbox?.pending)}/${dash(inbox?.limit)} pending, ${dash(inbox?.rejected429)} refused, ` +
    `${dash(inbox?.coalescedBatches)} merged; steer ${dash(steer?.steered)} live / ${dash(steer?.fallback)} fallback / ` +
    `${dash(steer?.failed)} failed; focus ready ${dash(engine?.ready)}, oldest ${waitOf(engine?.oldestReadyWaitMs)}, ` +
    `relays ${dash(engine?.relays)}, leased ${dash(engine?.leaseReclaimed)}, guard ${dash(engine?.guardrailTrips)}`
  )
}

function dash(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(Math.trunc(value)) : "—"
}

function waitOf(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  if (value < 1_000) return `${Math.max(0, Math.trunc(value))}ms`
  if (value < 60_000) return `${(value / 1_000).toFixed(1)}s`
  return `${Math.trunc(value / 60_000)}m`
}

function memoryLine(memory: CliObserveMemory | undefined): string {
  const total = typeof memory?.memories === "number" ? String(memory.memories) : "unknown"
  return `memory: ${total} memories, ${count(memory?.summaries)} summaries, ${count(memory?.edges)} edges`
}

function latencyLine(latency: CliObserveLatency | undefined): string {
  const lag = latency?.loopLag
  const p95 = typeof lag?.p95Ms === "number" ? `${lag.p95Ms}ms` : "-"
  const slow = latency?.slowOps
  return `latency: loop lag p95 ${p95}, ${count(lag?.blockedCount)} blocked, ${count(slow?.total)} slow ops`
}

function diskLine(queue: CliObserveQueue | undefined): string {
  const disk = queue?.disk
  const bytes = disk === undefined ? 0 : Object.values(disk).reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
  return `disk: ${bytesOf(bytes)} across the store, jobs and worktrees (${count(queue?.jobsDirs?.orphan)} orphan job dirs)`
}

function anomaliesLine(anomalies: CliObserveAnomalies | undefined): string {
  const counts = anomalies?.counts ?? []
  const total = counts.reduce((sum, entry) => sum + count(entry.count), 0)
  const top = counts
    .filter((entry) => count(entry.count) > 0)
    .slice(0, 3)
    .map((entry) => `${entry.label ?? "anomaly"} ${count(entry.count)}`)
  const tail = top.length === 0 ? "" : ` — ${top.join(", ")}`
  const truncated = anomalies?.truncated === true ? " (window truncated)" : ""
  return `anomalies: ${total}${truncated}${tail}`
}

function bytesOf(bytes: number): string {
  if (bytes < 1_024) return `${bytes}B`
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)}KB`
  return `${(bytes / (1_024 * 1_024)).toFixed(1)}MB`
}

function tokens(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? "-" : tokensOf(value)
}

function tokensOf(value: number): string {
  const total = Math.max(0, Math.trunc(value))
  if (total < 1_000) return String(total)
  if (total < 1_000_000) return `${(total / 1_000).toFixed(1)}k`
  return `${(total / 1_000_000).toFixed(2)}M`
}

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}
