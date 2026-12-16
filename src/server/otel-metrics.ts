import { createHash, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { hostname } from "node:os"
import type { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import type { Meter, ObservableResult } from "@opentelemetry/api"
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { MeterProvider } from "@opentelemetry/sdk-metrics"
import { countFocusStateEvents } from "../memory/store-focus.ts"
import { usageColumns } from "../memory/store-usage.ts"
import { readLlmHttpErrorAggregates } from "../memory/llm-http.ts"
import { sendJson } from "./http.ts"
import { latestHostSample, readNetworkTotals } from "./host-metrics.ts"
import type { HostSample } from "./host-metrics.ts"
import { methodNotAllowed } from "./route-shared.ts"
import { classifyJobOutcome } from "./today-stats.ts"

export const METRICS_PATH = "/metrics"

export const METRICS_TOKEN_ENV = "CTRL_METRICS_TOKEN"

export const SERVICE_NAME = "ctrl"

const ALL_TIME_SINCE = "0000-01-01T00:00:00.000Z"

const ALL_TIME_UNTIL = "9999-12-31T23:59:59.999Z"

const FOCUS_STATES = ["done", "dropped"] as const

const SETTLED_OUTCOMES = ["succeeded", "failed", "timeout", "killed"] as const

export interface OtelMetricsOptions {
  db?: () => DatabaseSync | undefined
  sample?: () => HostSample | null
  network?: () => { rx: number; tx: number } | null
  serviceName?: string
  serviceVersion?: string
  instanceId?: string
  hostName?: string
  token?: string
}

export interface OtelMetrics {
  handleMetrics: (request: IncomingMessage, response: ServerResponse) => void
  shutdown: () => Promise<void>
}

interface JobAggregateRow {
  state: string
  signal: string | null
  code: number | null
  n: number
}

interface UsageAggregateRow {
  kind: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  ms: number
}

function packageVersion(): string {
  try {
    const raw = readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null) {
      const version = (parsed as Record<string, unknown>).version
      if (typeof version === "string" && version !== "") return version
    }
  } catch {}
  return "0.0.0"
}

function readFocusCounts(db: DatabaseSync): Map<string, number> {
  return countFocusStateEvents(db, FOCUS_STATES, ALL_TIME_SINCE, ALL_TIME_UNTIL)
}

function readJobAggregates(db: DatabaseSync): JobAggregateRow[] {
  const rows = db
    .prepare(
      "SELECT state, signal, code, count(*) AS n FROM jobs WHERE started_at IS NOT NULL AND started_at <> '' GROUP BY state, signal, code",
    )
    .all() as unknown[]
  const out: JobAggregateRow[] = []
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    const state = typeof row.state === "string" ? row.state : ""
    const n = typeof row.n === "number" ? row.n : Number.parseInt(String(row.n ?? ""), 10)
    if (state === "" || !Number.isFinite(n) || n <= 0) continue
    const signal = typeof row.signal === "string" && row.signal !== "" ? row.signal : null
    const code = typeof row.code === "number" && Number.isFinite(row.code) ? row.code : null
    out.push({ state, signal, code, n })
  }
  return out
}

function readUsageAggregates(db: DatabaseSync): UsageAggregateRow[] | null {
  const columns = usageColumns(db)
  if (!columns.has("kind")) return null
  const prompt = columns.has("prompt_tokens") ? "prompt_tokens" : "0"
  const completion = columns.has("completion_tokens") ? "completion_tokens" : "0"
  const cached = columns.has("cached_tokens") ? "cached_tokens" : "0"
  const ms = columns.has("ms") ? "ms" : "0"
  const rows = db
    .prepare(
      `SELECT kind, count(*) AS calls, sum(${prompt}) AS prompt_tokens, sum(${completion}) AS completion_tokens, sum(${cached}) AS cached_tokens, sum(${ms}) AS ms FROM usage GROUP BY kind`,
    )
    .all() as unknown[]
  const out: UsageAggregateRow[] = []
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    const kind = typeof row.kind === "string" && row.kind !== "" ? row.kind : "unknown"
    const calls = nonNegative(row.calls)
    if (calls <= 0) continue
    out.push({
      kind,
      calls,
      promptTokens: nonNegative(row.prompt_tokens),
      completionTokens: nonNegative(row.completion_tokens),
      cachedTokens: nonNegative(row.cached_tokens),
      ms: nonNegative(row.ms),
    })
  }
  return out
}

function nonNegative(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

function collectJobCounts(db: DatabaseSync): { dispatched: number; settled: Map<string, number> } {
  const settled = new Map<string, number>()
  let dispatched = 0
  for (const row of readJobAggregates(db)) {
    dispatched += row.n
    const outcome = classifyJobOutcome(row.state, row.signal, row.code)
    if (outcome === null || outcome === "running") continue
    settled.set(outcome, (settled.get(outcome) ?? 0) + row.n)
  }
  return { dispatched, settled }
}

function withDb<T>(db: (() => DatabaseSync | undefined) | undefined, read: (handle: DatabaseSync) => T): T | null {
  if (db === undefined) return null
  try {
    const handle = db()
    if (handle === undefined) return null
    return read(handle)
  } catch {
    return null
  }
}

function latestSample(sample: () => HostSample | null): HostSample | null {
  try {
    return sample()
  } catch {
    return null
  }
}

function liveProcessRss(): number | null {
  try {
    const rss = process.memoryUsage().rss
    return Number.isFinite(rss) && rss > 0 ? rss : null
  } catch {
    return null
  }
}

function registerProcessInstruments(meter: Meter, sample: () => HostSample | null): void {
  meter
    .createObservableGauge("process.memory.usage", {
      description: "The memory usage of the process, the resident set size in bytes.",
      unit: "By",
    })
    .addCallback((result: ObservableResult) => {
      const sampled = latestSample(sample)?.process?.rssBytes
      const rss = typeof sampled === "number" && Number.isFinite(sampled) && sampled > 0 ? sampled : liveProcessRss()
      if (rss !== null) result.observe(rss)
    })
}

function registerHostInstruments(
  meter: Meter,
  sample: () => HostSample | null,
  network: () => { rx: number; tx: number } | null,
): void {
  meter
    .createObservableGauge("system.cpu.utilization", {
      description: "Fraction of CPU time in use across all cores, 0..1.",
      unit: "1",
    })
    .addCallback((result: ObservableResult) => {
      const percent = latestSample(sample)?.cpu?.percent
      if (typeof percent === "number" && Number.isFinite(percent)) result.observe(percent / 100)
    })

  meter
    .createObservableGauge("system.memory.usage", {
      description: "Memory usage in bytes by state.",
      unit: "By",
    })
    .addCallback((result: ObservableResult) => {
      const memory = latestSample(sample)?.memory
      if (memory === null || memory === undefined) return
      const { usedBytes, totalBytes } = memory
      if (!Number.isFinite(usedBytes) || !Number.isFinite(totalBytes)) return
      const used = Math.max(0, usedBytes)
      result.observe(used, { "system.memory.state": "used" })
      result.observe(Math.max(0, totalBytes - used), { "system.memory.state": "available" })
    })

  meter
    .createObservableGauge("system.memory.limit", {
      description: "Total memory available in the system, in bytes.",
      unit: "By",
    })
    .addCallback((result: ObservableResult) => {
      const total = latestSample(sample)?.memory?.totalBytes
      if (typeof total === "number" && Number.isFinite(total) && total > 0) result.observe(total)
    })

  meter
    .createObservableCounter("system.network.io", {
      description: "The number of bytes transmitted and received.",
      unit: "By",
    })
    .addCallback((result: ObservableResult) => {
      let totals: { rx: number; tx: number } | null = null
      try {
        totals = network()
      } catch {
        totals = null
      }
      if (totals === null) return
      if (Number.isFinite(totals.rx)) result.observe(totals.rx, { "network.io.direction": "receive" })
      if (Number.isFinite(totals.tx)) result.observe(totals.tx, { "network.io.direction": "transmit" })
    })
}

function registerBusinessInstruments(meter: Meter, db: (() => DatabaseSync | undefined) | undefined): void {
  meter
    .createObservableCounter("ctrl.focus.state_transitions", {
      description: "Focus state transitions into a settled state, cumulative since the ledger began.",
    })
    .addCallback((result: ObservableResult) => {
      const counts = withDb(db, readFocusCounts)
      if (counts === null) return
      for (const state of FOCUS_STATES) result.observe(counts.get(state) ?? 0, { state })
    })

  meter
    .createObservableCounter("ctrl.jobs.dispatched", {
      description: "Worker jobs dispatched, cumulative since the ledger began.",
    })
    .addCallback((result: ObservableResult) => {
      const counts = withDb(db, collectJobCounts)
      if (counts === null) return
      result.observe(counts.dispatched)
    })

  meter
    .createObservableCounter("ctrl.jobs.settled", {
      description: "Worker jobs settled, cumulative since the ledger began, by outcome.",
    })
    .addCallback((result: ObservableResult) => {
      const counts = withDb(db, collectJobCounts)
      if (counts === null) return
      for (const outcome of SETTLED_OUTCOMES) result.observe(counts.settled.get(outcome) ?? 0, { outcome })
    })

  meter
    .createObservableCounter("ctrl.llm.requests", {
      description: "LLM requests recorded in usage, cumulative since the ledger began, by kind.",
    })
    .addCallback((result: ObservableResult) => {
      const rows = withDb(db, readUsageAggregates)
      if (rows === null) return
      for (const row of rows) result.observe(row.calls, { kind: row.kind })
    })

  meter
    .createObservableCounter("ctrl.llm.tokens", {
      description: "LLM tokens recorded in usage, cumulative since the ledger began, by kind and token type.",
    })
    .addCallback((result: ObservableResult) => {
      const rows = withDb(db, readUsageAggregates)
      if (rows === null) return
      for (const row of rows) {
        result.observe(row.promptTokens, { kind: row.kind, "token.type": "input" })
        result.observe(row.completionTokens, { kind: row.kind, "token.type": "output" })
        result.observe(row.cachedTokens, { kind: row.kind, "token.type": "cached" })
      }
    })

  meter
    .createObservableCounter("ctrl.llm.duration", {
      description: "LLM duration in milliseconds recorded in usage, cumulative since the ledger began, by kind.",
    })
    .addCallback((result: ObservableResult) => {
      const rows = withDb(db, readUsageAggregates)
      if (rows === null) return
      for (const row of rows) result.observe(row.ms, { kind: row.kind })
    })

  registerLlmErrorInstrument(meter, db)
}

function registerLlmErrorInstrument(meter: Meter, db: (() => DatabaseSync | undefined) | undefined): void {
  meter
    .createObservableCounter("ctrl.llm.errors", {
      description: "LLM HTTP error responses recorded by the pi provider hooks, cumulative by status, 429 flag, error code and kind.",
    })
    .addCallback((result: ObservableResult) => {
      const rows = withDb(db, readLlmHttpErrorAggregates)
      if (rows === null) return
      for (const row of rows) {
        if (row.status !== 0 && row.status < 400) continue
        result.observe(row.calls, {
          status: row.status === 0 ? "network" : String(row.status),
          is_429: row.is429 === 1 ? "true" : "false",
          error_code: row.errorCode === "" ? "none" : row.errorCode,
          kind: row.kind === "" ? "unknown" : row.kind,
        })
      }
    })
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest()
}

function unauthorized(request: IncomingMessage, token: string): boolean {
  const header = (request.headers.authorization ?? "").trim()
  if (header === "") return true
  return !timingSafeEqual(digest(header), digest(`Bearer ${token}`))
}

export function createOtelMetrics(options: OtelMetricsOptions = {}): OtelMetrics {
  const serviceName = options.serviceName ?? SERVICE_NAME
  const version = options.serviceVersion ?? packageVersion()
  const instanceId = options.instanceId ?? ""
  const host = options.hostName ?? hostname()
  const token = (options.token ?? process.env[METRICS_TOKEN_ENV] ?? "").trim()
  const attributes: Record<string, string | number> = {
    "service.name": serviceName,
    "service.version": version,
    "host.name": host,
    "process.pid": process.pid,
  }
  if (instanceId !== "") attributes["service.instance.id"] = instanceId

  const exporter = new PrometheusExporter({ preventServerStart: true, withoutScopeInfo: true })
  const provider = new MeterProvider({ resource: resourceFromAttributes(attributes), readers: [exporter] })
  const meter = provider.getMeter(serviceName, version)

  const sample = options.sample ?? (() => latestHostSample())
  registerHostInstruments(meter, sample, options.network ?? (() => readNetworkTotals()))
  registerProcessInstruments(meter, sample)
  registerBusinessInstruments(meter, options.db)

  return {
    handleMetrics: (request, response) => {
      const method = (request.method ?? "GET").toUpperCase()
      if (method !== "GET" && method !== "HEAD") {
        methodNotAllowed(response, method, ["GET", "HEAD"])
        return
      }
      if (token !== "" && unauthorized(request, token)) {
        sendJson(response, 401, { error: "unauthorized" })
        return
      }
      exporter.getMetricsRequestHandler(request, response)
    },
    shutdown: async () => {
      await provider.shutdown()
    },
  }
}

export function createServerMetrics(
  db: () => DatabaseSync | undefined,
  instanceId: string,
  env: NodeJS.ProcessEnv,
): OtelMetrics {
  const raw = env[METRICS_TOKEN_ENV]
  return createOtelMetrics({ db, instanceId, token: typeof raw === "string" ? raw.trim() : "" })
}
