import type { MemoryDb } from "../memory/store-sqlite.ts"
import { recordUsage } from "../memory/usage.ts"
import type { FocusActorEvent } from "../ports/focus-actor.ts"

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
    recordUsage(this.db, {
      kind: "focus_actor",
      jobId: `focus:${focusId}:${event.at}:${event.seq}`,
      model: model ?? null,
      promptTokens,
      completionTokens: tokenField(event.data, nested, "completionTokens", "completion_tokens"),
      cachedTokens,
      ms,
      ok: true,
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
