import { cacheRateOf, focusUsageSummary, recordLlmRequest } from "../memory/llm-requests.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { recordUsage } from "../memory/usage.ts"
import { readFocusTriggerIdRow } from "../memory/store-focus-actor.ts"
import { emptyFocusActorUsage } from "../ports/focus-actor.ts"
import type { FocusActorEvent, FocusActorUsage, FocusActorUsageAgent, FocusActorUsageModel } from "../ports/focus-actor.ts"

export class FocusUsageRecorder {
  private readonly db: MemoryDb
  private readonly stepStartMs = new Map<string, number>()
  private readonly compactionStartMs = new Map<string, number>()

  constructor(db: MemoryDb) {
    this.db = db
  }

  reset(focusId: string): void {
    this.stepStartMs.delete(focusId)
    this.compactionStartMs.delete(focusId)
  }

  clear(): void {
    this.stepStartMs.clear()
    this.compactionStartMs.clear()
  }

  record(focusId: string, event: FocusActorEvent): void {
    if (event.kind === "turn_start") {
      this.markStep(focusId, event)
      return
    }
    if (event.kind === "progress" && event.data.phase === "step_start") {
      this.markStep(focusId, event)
      return
    }
    if (event.kind === "progress" && event.data.phase === "compaction_start") {
      this.markCompaction(focusId, event)
      return
    }
    if (event.kind === "usage") {
      this.recordUsageEvent(focusId, event)
      return
    }
    if (event.kind === "turn_end" || event.kind === "error" || event.kind === "hibernated") {
      this.stepStartMs.delete(focusId)
      this.compactionStartMs.delete(focusId)
    }
  }

  private recordUsageEvent(focusId: string, event: FocusActorEvent): void {
    const compaction = event.data.source === "compaction"
    const starts = compaction ? this.compactionStartMs : this.stepStartMs
    const startedAt = starts.get(focusId)
    starts.delete(focusId)
    const endedAt = eventTimeMs(event)
    const elapsed = startedAt === undefined || endedAt === undefined ? 0 : endedAt - startedAt
    const ms = Number.isFinite(elapsed) && elapsed > 0 ? Math.trunc(elapsed) : 0
    const nested = asRecord(event.data.usage)
    const model = textField(event.data.model) ?? textField(nested?.model)
    const cachedTokens = tokenField(event.data, nested, "cachedTokens", "cached_tokens")
    const promptTokens = Math.max(tokenField(event.data, nested, "promptTokens", "prompt_tokens"), cachedTokens)
    const completionTokens = tokenField(event.data, nested, "completionTokens", "completion_tokens")
    const jobId = `focus:${focusId}:${event.at}:${event.seq}`
    const triggerId = readFocusTriggerIdRow(this.db, focusId)
    recordUsage(this.db, {
      kind: "focus_actor",
      jobId,
      model: model ?? null,
      promptTokens,
      completionTokens,
      cachedTokens,
      ms,
      ok: true,
      ...(triggerId === undefined ? {} : { triggerId }),
    })
    recordLlmRequest(this.db, {
      id: `llm:focus:${focusId}:${event.at}:${event.seq}`,
      ts: event.at,
      kind: compaction ? "focus_compaction" : "focus_actor",
      agentKind: compaction ? "compaction" : "focus",
      focusId,
      jobId,
      model: model ?? null,
      provider: textField(event.data.provider) ?? "pi",
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      cachedTokens,
      thoughtTokens: tokenField(event.data, nested, "thoughtTokens", "thought_tokens"),
      durationMs: ms,
      ttftMs: null,
      ok: event.data.ok !== false,
      error: textField(event.data.error) ?? null,
      ...(triggerId === undefined ? {} : { triggerId }),
    })
  }

  private markStep(focusId: string, event: FocusActorEvent): void {
    const at = eventTimeMs(event)
    if (at === undefined) this.stepStartMs.delete(focusId)
    else this.stepStartMs.set(focusId, at)
  }

  private markCompaction(focusId: string, event: FocusActorEvent): void {
    const at = eventTimeMs(event)
    if (at === undefined) this.compactionStartMs.delete(focusId)
    else this.compactionStartMs.set(focusId, at)
  }
}

function eventTimeMs(event: FocusActorEvent): number | undefined {
  const parsed = Date.parse(event.at)
  return Number.isFinite(parsed) ? parsed : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function textField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function tokenCountOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return undefined
}

function tokenField(
  outer: Record<string, unknown>,
  nested: Record<string, unknown> | undefined,
  key: string,
  nestedKey: string,
): number {
  for (const source of [outer, nested]) {
    if (source === undefined) continue
    const value = tokenCountOf(source[key]) ?? tokenCountOf(source[nestedKey])
    if (value !== undefined) return value
  }
  return 0
}

export function completeFocusActorUsage(
  usage: FocusActorUsage,
  focusId: string = "",
  model?: string | null,
): FocusActorUsage {
  void focusId
  const calls = count(usage.calls)
  const promptTokens = count(usage.promptTokens)
  const completionTokens = count(usage.completionTokens)
  const cachedTokens = count(usage.cachedTokens)
  const steps = count(usage.steps)
  const thoughtTokens = usage.thoughtTokens === undefined ? 0 : count(usage.thoughtTokens)
  const totalTokens = usage.totalTokens === undefined ? promptTokens + completionTokens : count(usage.totalTokens)
  const cacheRate = usage.cacheRate === undefined ? cacheRateOf(cachedTokens, promptTokens) : usage.cacheRate
  const durationMs = usage.durationMs === undefined ? 0 : count(usage.durationMs)
  const avgMs = usage.avgMs !== undefined ? usage.avgMs : calls > 0 ? round(durationMs / calls) : null
  const ttftMs = usage.ttftMs === undefined ? null : usage.ttftMs
  const okCalls = usage.okCalls === undefined ? calls : count(usage.okCalls)
  const errorCalls = usage.errorCalls === undefined ? 0 : count(usage.errorCalls)
  const byAgent =
    usage.byAgent !== undefined && usage.byAgent.length > 0
      ? usage.byAgent
      : calls > 0
        ? [agentUsageOf({ calls, promptTokens, completionTokens, cachedTokens, cacheRate, thoughtTokens, totalTokens, durationMs, avgMs, ttftMs, okCalls, errorCalls })]
        : []
  const models =
    usage.models !== undefined && usage.models.length > 0
      ? usage.models
      : calls > 0
        ? [modelUsageOf(model, { calls, promptTokens, completionTokens, cachedTokens, cacheRate, durationMs, avgMs })]
        : []
  return {
    calls,
    promptTokens,
    completionTokens,
    cachedTokens,
    steps,
    cacheRate,
    thoughtTokens,
    totalTokens,
    durationMs,
    avgMs,
    ttftMs,
    okCalls,
    errorCalls,
    byAgent,
    models,
  }
}

export function focusViewUsage(db: MemoryDb, focusId: string, liveUsage?: FocusActorUsage): FocusActorUsage {
  const live = liveUsage ?? emptyFocusActorUsage()
  const summary = focusUsageSummary(db, focusId)
  const steps = Math.max(summary.steps, count(live.steps))
  if (summary.calls > 0) return { ...summary, steps }
  return completeFocusActorUsage({ ...live, steps }, focusId)
}

interface AgentUsageInput {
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
  okCalls: number
  errorCalls: number
}

interface ModelUsageInput {
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheRate: number
  durationMs: number
  avgMs: number | null
}

function agentUsageOf(input: AgentUsageInput): FocusActorUsageAgent {
  return {
    agentKind: "focus",
    calls: input.calls,
    promptTokens: input.promptTokens,
    completionTokens: input.completionTokens,
    cachedTokens: input.cachedTokens,
    cacheRate: input.cacheRate,
    thoughtTokens: input.thoughtTokens,
    totalTokens: input.totalTokens,
    durationMs: input.durationMs,
    avgMs: input.avgMs,
    ttftMs: input.ttftMs,
    ttftSamples: input.ttftMs === null ? 0 : 1,
    okCalls: input.okCalls,
    errorCalls: input.errorCalls,
  }
}

function modelUsageOf(model: string | null | undefined, input: ModelUsageInput): FocusActorUsageModel {
  const label = typeof model === "string" && model.trim() !== "" ? model.trim() : "unknown"
  return {
    model: label,
    calls: input.calls,
    promptTokens: input.promptTokens,
    completionTokens: input.completionTokens,
    cachedTokens: input.cachedTokens,
    cacheRate: input.cacheRate,
    durationMs: input.durationMs,
    avgMs: input.avgMs,
  }
}

function count(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}
