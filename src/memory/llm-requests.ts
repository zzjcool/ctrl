import { errorMessage } from "./events.ts"
import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type LlmAgentKind = "main" | "focus" | "worker" | "compaction" | "other"

export const LLM_AGENT_KINDS: readonly LlmAgentKind[] = ["main", "focus", "worker", "compaction", "other"]

export const LLM_REQUEST_RETENTION_DAYS = 90

const LLM_REQUEST_RETENTION_MS = LLM_REQUEST_RETENTION_DAYS * 86_400_000

const LLM_CLEANUP_INTERVAL_MS = 60_000

const LLM_REQUESTS_DDL = `
CREATE TABLE IF NOT EXISTS llm_requests (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  focus_id TEXT,
  job_id TEXT,
  model TEXT,
  provider TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cache_rate REAL NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  http_status INTEGER,
  retries INTEGER NOT NULL DEFAULT 0,
  request_id TEXT,
  response_id TEXT,
  trigger_id TEXT
);

CREATE INDEX IF NOT EXISTS llm_requests_ts ON llm_requests(ts);
CREATE INDEX IF NOT EXISTS llm_requests_agent_ts ON llm_requests(agent_kind, ts);
CREATE INDEX IF NOT EXISTS llm_requests_focus_ts ON llm_requests(focus_id, ts);
CREATE INDEX IF NOT EXISTS llm_requests_job ON llm_requests(job_id);
CREATE INDEX IF NOT EXISTS llm_requests_kind_ts ON llm_requests(kind, ts);

CREATE TABLE IF NOT EXISTS focus_llm_usage (
  focus_id TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ttft_sum INTEGER NOT NULL DEFAULT 0,
  ttft_calls INTEGER NOT NULL DEFAULT 0,
  ok_calls INTEGER NOT NULL DEFAULT 0,
  error_calls INTEGER NOT NULL DEFAULT 0,
  last_ts TEXT,
  PRIMARY KEY (focus_id, agent_kind, model)
);

CREATE INDEX IF NOT EXISTS focus_llm_usage_last ON focus_llm_usage(last_ts);
`

interface LlmRequestInput {
  id?: string
  ts?: string
  kind?: string
  agentKind?: string
  focusId?: string | null
  jobId?: string | null
  triggerId?: string | null
  model?: string | null
  provider?: string | null
  inputTokens?: number
  outputTokens?: number
  cachedTokens?: number
  thoughtTokens?: number
  totalTokens?: number
  durationMs?: number
  ttftMs?: number | null
  ok?: boolean
  error?: string | null
  httpStatus?: number | null
  retries?: number
  requestId?: string | null
  responseId?: string | null
}

export interface LlmRequestRow {
  id: string
  ts: string
  kind: string
  agentKind: LlmAgentKind
  focusId: string | null
  jobId: string | null
  model: string | null
  provider: string | null
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  cacheRate: number
  thoughtTokens: number
  totalTokens: number
  durationMs: number
  ttftMs: number | null
  ok: boolean
  error: string | null
  httpStatus: number | null
  retries: number
  requestId: string | null
  responseId: string | null
}

interface LlmUsageBreakdown {
  agentKind: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheRate: number
  thoughtTokens: number
  totalTokens: number
  durationMs: number
  avgMs: number | null
  ttftMs: number | null
  ttftSamples: number
  okCalls: number
  errorCalls: number
}

interface LlmModelBreakdown {
  model: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheRate: number
  durationMs: number
  avgMs: number | null
}

interface LlmFocusUsageSummary {
  focusId: string
  calls: number
  inputTokens: number
  outputTokens: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheRate: number
  thoughtTokens: number
  totalTokens: number
  durationMs: number
  ms: number
  avgMs: number | null
  ttftMs: number | null
  ttftSamples: number
  okCalls: number
  errorCalls: number
  steps: number
  byAgent: LlmUsageBreakdown[]
  models: LlmModelBreakdown[]
}

const ENSURED = new WeakSet<MemoryDb>()

const CLEANUP_SEEN = new WeakMap<MemoryDb, number>()

export function agentKindOfUsageKind(kind: string): LlmAgentKind {
  if (kind === "focus_actor") return "focus"
  if (kind === "worker" || kind === "subagent") return "worker"
  if (kind === "compaction") return "compaction"
  if (kind === "turn" || kind === "wake" || kind === "heartbeat" || kind === "scheduler") return "main"
  return "other"
}

function normalizeLlmAgentKind(value: unknown): LlmAgentKind {
  return typeof value === "string" && (LLM_AGENT_KINDS as readonly string[]).includes(value)
    ? (value as LlmAgentKind)
    : "other"
}

export function llmProviderLabel(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PI_DURABLE_BASE_URL?.trim()
  if (raw !== undefined && raw !== "") {
    try {
      return new URL(raw).host
    } catch {
      return raw
    }
  }
  return "openai-compatible"
}

export function cacheRateOf(cachedTokens: number, inputTokens: number): number {
  const input = countOf(inputTokens)
  const cached = countOf(cachedTokens)
  if (input <= 0) return 0
  return round(Math.min(1, cached / input), 4)
}

export function ensureLlmRequestsTables(db: MemoryDb): void {
  if (ENSURED.has(db)) return
  if (!llmRequestTablesPresent(db)) db.exec(LLM_REQUESTS_DDL)
  ENSURED.add(db)
}

function llmRequestTablesPresent(db: MemoryDb): boolean {
  try {
    const row = db
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('llm_requests', 'focus_llm_usage')")
      .get() as { n?: unknown } | undefined
    return Number(row?.n ?? 0) === 2
  } catch {
    return false
  }
}

function llmRequestsHasTriggerColumn(db: MemoryDb): boolean {
  try {
    const columns = db.prepare("PRAGMA table_info(llm_requests)").all() as MemoryRowData[]
    return columns.some((row) => String(row.name ?? "") === "trigger_id")
  } catch {
    return false
  }
}

export function recordLlmRequest(db: MemoryDb, input: LlmRequestInput): boolean {
  try {
    ensureLlmRequestsTables(db)
    const row = normalizeRecord(input)
    const columns = [
      "id", "ts", "kind", "agent_kind", "focus_id", "job_id", "model", "provider",
      "input_tokens", "output_tokens", "cached_tokens", "cache_rate", "thought_tokens", "total_tokens",
      "duration_ms", "ttft_ms", "ok", "error", "http_status", "retries", "request_id", "response_id",
    ]
    const values: Array<string | number | null> = [
      row.id, row.ts, row.kind, row.agentKind, row.focusId, row.jobId, row.model, row.provider,
      row.inputTokens, row.outputTokens, row.cachedTokens, row.cacheRate, row.thoughtTokens, row.totalTokens,
      row.durationMs, row.ttftMs, row.ok ? 1 : 0, row.error, row.httpStatus, row.retries, row.requestId,
      row.responseId,
    ]
    if (llmRequestsHasTriggerColumn(db)) {
      columns.push("trigger_id")
      values.push(textOf(input.triggerId))
    }
    const placeholders = columns.map(() => "?").join(", ")
    const result = db
      .prepare(`INSERT OR IGNORE INTO llm_requests(${columns.join(", ")}) VALUES (${placeholders})`)
      .run(...values)
    const inserted = Number(result.changes ?? 0) > 0
    if (inserted && row.focusId !== null) upsertFocusRollup(db, row)
    if (inserted) maybeCleanupLlmRequests(db, Date.parse(row.ts))
    return inserted
  } catch (error) {
    process.stderr.write(`ctrl: llm request record failed: ${errorMessage(error)}\n`)
    return false
  }
}

export function cleanupLlmRequests(db: MemoryDb, nowMs: number = Date.now()): number {
  try {
    ensureLlmRequestsTables(db)
    const cutoff = new Date(nowMs - LLM_REQUEST_RETENTION_MS).toISOString()
    const result = db.prepare("DELETE FROM llm_requests WHERE ts < ?").run(cutoff)
    return Number(result.changes ?? 0)
  } catch {
    return 0
  }
}

function maybeCleanupLlmRequests(db: MemoryDb, nowMs: number): number {
  const last = CLEANUP_SEEN.get(db)
  if (last !== undefined && nowMs >= last && nowMs - last < LLM_CLEANUP_INTERVAL_MS) return 0
  CLEANUP_SEEN.set(db, nowMs)
  return cleanupLlmRequests(db, nowMs)
}

function emptyLlmFocusUsage(focusId: string = ""): LlmFocusUsageSummary {
  return {
    focusId,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheRate: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    durationMs: 0,
    ms: 0,
    avgMs: null,
    ttftMs: null,
    ttftSamples: 0,
    okCalls: 0,
    errorCalls: 0,
    steps: 0,
    byAgent: [],
    models: [],
  }
}

export function focusPersistedSteps(db: MemoryDb, focusId: string): number {
  const id = focusId.trim()
  if (id === "") return 0
  try {
    const rollup = db
      .prepare("SELECT COALESCE(sum(calls), 0) AS n FROM focus_llm_usage WHERE focus_id = ? AND agent_kind = 'focus'")
      .get(id) as Record<string, unknown> | undefined
    const calls = countOf(rollup?.n)
    if (calls > 0) return calls
    const requests = db
      .prepare("SELECT count(*) AS n FROM llm_requests WHERE focus_id = ? AND kind = 'focus_actor'")
      .get(id) as Record<string, unknown> | undefined
    return countOf(requests?.n)
  } catch {
    return 0
  }
}

export function focusUsageSummary(db: MemoryDb, focusId: string): LlmFocusUsageSummary {
  const summary = emptyLlmFocusUsage(focusId)
  const id = focusId.trim()
  if (id === "") return summary
  let rows: Array<Record<string, unknown>>
  try {
    rows = db
      .prepare(
        "SELECT agent_kind, model, COALESCE(sum(calls), 0) AS calls, " +
          "COALESCE(sum(input_tokens), 0) AS input_tokens, COALESCE(sum(output_tokens), 0) AS output_tokens, " +
          "COALESCE(sum(cached_tokens), 0) AS cached_tokens, COALESCE(sum(thought_tokens), 0) AS thought_tokens, " +
          "COALESCE(sum(total_tokens), 0) AS total_tokens, COALESCE(sum(duration_ms), 0) AS duration_ms, " +
          "COALESCE(sum(ttft_sum), 0) AS ttft_sum, COALESCE(sum(ttft_calls), 0) AS ttft_calls, " +
          "COALESCE(sum(ok_calls), 0) AS ok_calls, COALESCE(sum(error_calls), 0) AS error_calls " +
          "FROM focus_llm_usage WHERE focus_id = ? GROUP BY agent_kind, model",
      )
      .all(id) as Array<Record<string, unknown>>
    if (rows.length === 0) {
      rows = db
        .prepare(
          "SELECT agent_kind, COALESCE(model, '') AS model, count(*) AS calls, " +
            "COALESCE(sum(input_tokens), 0) AS input_tokens, COALESCE(sum(output_tokens), 0) AS output_tokens, " +
            "COALESCE(sum(cached_tokens), 0) AS cached_tokens, COALESCE(sum(thought_tokens), 0) AS thought_tokens, " +
            "COALESCE(sum(total_tokens), 0) AS total_tokens, COALESCE(sum(duration_ms), 0) AS duration_ms, " +
            "COALESCE(sum(CASE WHEN ttft_ms IS NULL THEN 0 ELSE ttft_ms END), 0) AS ttft_sum, " +
            "COALESCE(sum(CASE WHEN ttft_ms IS NULL THEN 0 ELSE 1 END), 0) AS ttft_calls, " +
            "COALESCE(sum(CASE WHEN ok = 1 THEN 1 ELSE 0 END), 0) AS ok_calls, " +
            "COALESCE(sum(CASE WHEN ok = 1 THEN 0 ELSE 1 END), 0) AS error_calls " +
            "FROM llm_requests WHERE focus_id = ? GROUP BY agent_kind, model",
        )
        .all(id) as Array<Record<string, unknown>>
    }
  } catch {
    return summary
  }
  const byAgent = new Map<string, UsageAcc>()
  const byModel = new Map<string, UsageAcc>()
  const totals = newUsageAcc()
  for (const row of rows) {
    const agentKind = normalizeLlmAgentKind(row.agent_kind)
    const model = textOf(row.model) ?? ""
    const entry = usageAccOf(row)
    mergeAcc(totals, entry)
    const agentAcc = byAgent.get(agentKind) ?? newUsageAcc()
    mergeAcc(agentAcc, entry)
    byAgent.set(agentKind, agentAcc)
    const modelAcc = byModel.get(model) ?? newUsageAcc()
    mergeAcc(modelAcc, entry)
    byModel.set(model, modelAcc)
  }
  applyFocusTotals(summary, totals)
  summary.byAgent = [...byAgent.entries()]
    .map(([agentKind, acc]) => breakdownOf(agentKind, acc))
    .sort((left, right) => right.calls - left.calls || left.agentKind.localeCompare(right.agentKind))
  summary.models = [...byModel.entries()]
    .map(([model, acc]) => modelBreakdownOf(model, acc))
    .sort((left, right) => right.calls - left.calls || left.model.localeCompare(right.model))
  summary.steps = focusPersistedSteps(db, id)
  return summary
}

export function listLlmRequestsBetween(db: MemoryDb, sinceMs: number, untilMs: number): LlmRequestRow[] {
  const since = new Date(sinceMs).toISOString()
  const until = new Date(untilMs).toISOString()
  let rows: MemoryRowData[]
  try {
    rows = db
      .prepare(
        "SELECT id, ts, kind, agent_kind, focus_id, job_id, model, provider, input_tokens, output_tokens, " +
          "cached_tokens, cache_rate, thought_tokens, total_tokens, duration_ms, ttft_ms, ok, error, " +
          "http_status, retries, request_id, response_id FROM llm_requests WHERE ts >= ? AND ts < ? ORDER BY ts ASC, id ASC",
      )
      .all(since, until) as MemoryRowData[]
  } catch {
    return []
  }
  return rows.map(rowOf)
}

interface UsageAcc {
  calls: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  thoughtTokens: number
  totalTokens: number
  durationMs: number
  ttftSum: number
  ttftCalls: number
  okCalls: number
  errorCalls: number
}

function newUsageAcc(): UsageAcc {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    durationMs: 0,
    ttftSum: 0,
    ttftCalls: 0,
    okCalls: 0,
    errorCalls: 0,
  }
}

function normalizeRecord(input: LlmRequestInput): LlmRequestRow {
  const stamp = stampOf(input.ts)
  const inputTokens = countOf(input.inputTokens)
  const outputTokens = countOf(input.outputTokens)
  const cachedTokens = countOf(input.cachedTokens)
  const thoughtTokens = countOf(input.thoughtTokens)
  const totalTokens = input.totalTokens === undefined ? inputTokens + outputTokens : countOf(input.totalTokens)
  const kind = textOf(input.kind) ?? "unknown"
  return {
    id: textOf(input.id) ?? uniqueId(),
    ts: stamp.ts,
    kind,
    agentKind: input.agentKind === undefined ? agentKindOfUsageKind(kind) : normalizeLlmAgentKind(input.agentKind),
    focusId: textOf(input.focusId),
    jobId: textOf(input.jobId),
    model: textOf(input.model),
    provider: textOf(input.provider),
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheRate: cacheRateOf(cachedTokens, inputTokens),
    thoughtTokens,
    totalTokens,
    durationMs: countOf(input.durationMs),
    ttftMs: nullableCount(input.ttftMs),
    ok: input.ok !== false,
    error: clipText(input.error),
    httpStatus: nullableCount(input.httpStatus),
    retries: countOf(input.retries),
    requestId: textOf(input.requestId),
    responseId: textOf(input.responseId),
  }
}

function upsertFocusRollup(db: MemoryDb, row: LlmRequestRow): void {
  const focusId = row.focusId
  if (focusId === null) return
  const model = row.model ?? ""
  const ttft = row.ttftMs ?? 0
  const ttftCalls = row.ttftMs === null ? 0 : 1
  db.prepare(
    "INSERT INTO focus_llm_usage(focus_id, agent_kind, model, calls, input_tokens, output_tokens, " +
      "cached_tokens, thought_tokens, total_tokens, duration_ms, ttft_sum, ttft_calls, ok_calls, error_calls, last_ts) " +
      "VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(focus_id, agent_kind, model) DO UPDATE SET " +
      "calls = calls + 1, input_tokens = input_tokens + excluded.input_tokens, " +
      "output_tokens = output_tokens + excluded.output_tokens, cached_tokens = cached_tokens + excluded.cached_tokens, " +
      "thought_tokens = thought_tokens + excluded.thought_tokens, total_tokens = total_tokens + excluded.total_tokens, " +
      "duration_ms = duration_ms + excluded.duration_ms, ttft_sum = ttft_sum + excluded.ttft_sum, " +
      "ttft_calls = ttft_calls + excluded.ttft_calls, ok_calls = ok_calls + excluded.ok_calls, " +
      "error_calls = error_calls + excluded.error_calls, " +
      "last_ts = CASE WHEN last_ts IS NULL OR excluded.last_ts > last_ts THEN excluded.last_ts ELSE last_ts END",
  ).run(
    focusId,
    row.agentKind,
    model,
    row.inputTokens,
    row.outputTokens,
    row.cachedTokens,
    row.thoughtTokens,
    row.totalTokens,
    row.durationMs,
    ttft,
    ttftCalls,
    row.ok ? 1 : 0,
    row.ok ? 0 : 1,
    row.ts,
  )
}

function rowOf(raw: MemoryRowData): LlmRequestRow {
  const model = textOf(raw.model)
  return {
    id: textOf(raw.id) ?? "",
    ts: textOf(raw.ts) ?? new Date(0).toISOString(),
    kind: textOf(raw.kind) ?? "unknown",
    agentKind: normalizeLlmAgentKind(raw.agent_kind),
    focusId: textOf(raw.focus_id),
    jobId: textOf(raw.job_id),
    model,
    provider: textOf(raw.provider),
    inputTokens: countOf(raw.input_tokens),
    outputTokens: countOf(raw.output_tokens),
    cachedTokens: countOf(raw.cached_tokens),
    cacheRate: numberOf(raw.cache_rate),
    thoughtTokens: countOf(raw.thought_tokens),
    totalTokens: countOf(raw.total_tokens),
    durationMs: countOf(raw.duration_ms),
    ttftMs: nullableCount(raw.ttft_ms),
    ok: Number(raw.ok ?? 1) !== 0,
    error: textOf(raw.error),
    httpStatus: nullableCount(raw.http_status),
    retries: countOf(raw.retries),
    requestId: textOf(raw.request_id),
    responseId: textOf(raw.response_id),
  }
}

function usageAccOf(row: Record<string, unknown>): UsageAcc {
  const calls = countOf(row.calls)
  const inputTokens = countOf(row.input_tokens)
  const outputTokens = countOf(row.output_tokens)
  const cachedTokens = countOf(row.cached_tokens)
  const thoughtTokens = countOf(row.thought_tokens)
  return {
    calls,
    inputTokens,
    outputTokens,
    cachedTokens,
    thoughtTokens,
    totalTokens: countOf(row.total_tokens) || inputTokens + outputTokens,
    durationMs: countOf(row.duration_ms),
    ttftSum: countOf(row.ttft_sum),
    ttftCalls: countOf(row.ttft_calls),
    okCalls: countOf(row.ok_calls),
    errorCalls: countOf(row.error_calls),
  }
}

function mergeAcc(target: UsageAcc, source: UsageAcc): void {
  target.calls += source.calls
  target.inputTokens += source.inputTokens
  target.outputTokens += source.outputTokens
  target.cachedTokens += source.cachedTokens
  target.thoughtTokens += source.thoughtTokens
  target.totalTokens += source.totalTokens
  target.durationMs += source.durationMs
  target.ttftSum += source.ttftSum
  target.ttftCalls += source.ttftCalls
  target.okCalls += source.okCalls
  target.errorCalls += source.errorCalls
}

function applyFocusTotals(summary: LlmFocusUsageSummary, acc: UsageAcc): void {
  summary.calls = acc.calls
  summary.inputTokens = acc.inputTokens
  summary.outputTokens = acc.outputTokens
  summary.promptTokens = acc.inputTokens
  summary.completionTokens = acc.outputTokens
  summary.cachedTokens = acc.cachedTokens
  summary.thoughtTokens = acc.thoughtTokens
  summary.totalTokens = acc.totalTokens
  summary.durationMs = acc.durationMs
  summary.ms = acc.durationMs
  summary.avgMs = acc.calls > 0 ? round(acc.durationMs / acc.calls, 1) : null
  summary.ttftMs = acc.ttftCalls > 0 ? round(acc.ttftSum / acc.ttftCalls, 1) : null
  summary.ttftSamples = acc.ttftCalls
  summary.okCalls = acc.okCalls
  summary.errorCalls = acc.errorCalls
  summary.cacheRate = cacheRateOf(acc.cachedTokens, acc.inputTokens)
}

function breakdownOf(agentKind: string, acc: UsageAcc): LlmUsageBreakdown {
  return {
    agentKind,
    calls: acc.calls,
    promptTokens: acc.inputTokens,
    completionTokens: acc.outputTokens,
    cachedTokens: acc.cachedTokens,
    cacheRate: cacheRateOf(acc.cachedTokens, acc.inputTokens),
    thoughtTokens: acc.thoughtTokens,
    totalTokens: acc.totalTokens,
    durationMs: acc.durationMs,
    avgMs: acc.calls > 0 ? round(acc.durationMs / acc.calls, 1) : null,
    ttftMs: acc.ttftCalls > 0 ? round(acc.ttftSum / acc.ttftCalls, 1) : null,
    ttftSamples: acc.ttftCalls,
    okCalls: acc.okCalls,
    errorCalls: acc.errorCalls,
  }
}

function modelBreakdownOf(model: string, acc: UsageAcc): LlmModelBreakdown {
  return {
    model: model === "" ? "unknown" : model,
    calls: acc.calls,
    promptTokens: acc.inputTokens,
    completionTokens: acc.outputTokens,
    cachedTokens: acc.cachedTokens,
    cacheRate: cacheRateOf(acc.cachedTokens, acc.inputTokens),
    durationMs: acc.durationMs,
    avgMs: acc.calls > 0 ? round(acc.durationMs / acc.calls, 1) : null,
  }
}

function stampOf(value: unknown): { ts: string; ms: number } {
  const parsed = typeof value === "string" && value !== "" ? new Date(value) : new Date()
  if (Number.isFinite(parsed.getTime())) return { ts: parsed.toISOString(), ms: parsed.getTime() }
  const now = new Date()
  return { ts: now.toISOString(), ms: now.getTime() }
}

function uniqueId(): string {
  return `llm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function countOf(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function nullableCount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null
}

function numberOf(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function textOf(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

function clipText(value: unknown): string | null {
  const text = textOf(value)
  return text === null ? null : text.slice(0, 500)
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}
