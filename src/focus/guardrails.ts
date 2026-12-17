import { evaluateFocusBudget } from "../kernel/focus/actor-state.ts"
import type { FocusBudgetInput, FocusBudgetVerdict } from "../kernel/focus/actor-state.ts"
import { ALL_BILLABLE_USAGE_KINDS, todayBillableTokens as sumBillableTokens, todayTokens as sumTokens } from "../memory/usage.ts"
import type { UsageMoment } from "../memory/usage.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import {
  DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS,
  DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS,
} from "../settings/defaults.ts"

export { ALL_BILLABLE_USAGE_KINDS }
export { todayBillableTokens, todayBillableTokensByKind, todayTokens, todayTokensByKind } from "../memory/usage.ts"
export type { BillableUsageKind } from "../memory/usage.ts"

export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS

export const DEFAULT_MAX_PER_FOCUS_SUBAGENTS = DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS

export interface SubagentLimits {
  maxConcurrent?: number
  maxPerFocus?: number
}

export interface SubagentScopeOptions {
  maxConcurrent?: number
  maxPerFocus?: number
  limits?: () => SubagentLimits | undefined
}

export type SubagentScopeRefusal = "global_concurrency" | "focus_concurrency" | "job_owned_elsewhere" | "invalid_scope"

export type SubagentSlotVerdict =
  | { ok: true }
  | { ok: false; code: SubagentScopeRefusal; reason: string }

export class SubagentScopeGuard {
  private readonly fixedMaxConcurrent: number
  private readonly fixedMaxPerFocus: number
  private readonly limits: (() => SubagentLimits | undefined) | undefined
  private readonly active = new Map<string, Set<string>>()
  private readonly jobFocus = new Map<string, string>()

  constructor(options: SubagentScopeOptions | number = {}, perFocus?: number) {
    if (typeof options === "number") {
      this.fixedMaxConcurrent = positiveLimit(options, DEFAULT_MAX_CONCURRENT_SUBAGENTS)
      this.fixedMaxPerFocus = positiveLimit(perFocus ?? options, DEFAULT_MAX_PER_FOCUS_SUBAGENTS)
      this.limits = undefined
      return
    }
    this.fixedMaxConcurrent = positiveLimit(options.maxConcurrent, DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    this.fixedMaxPerFocus = positiveLimit(options.maxPerFocus, DEFAULT_MAX_PER_FOCUS_SUBAGENTS)
    this.limits = options.limits
  }

  get maxConcurrent(): number {
    const live = this.limits?.()
    return live === undefined
      ? this.fixedMaxConcurrent
      : positiveLimit(live.maxConcurrent, this.fixedMaxConcurrent)
  }

  get maxPerFocus(): number {
    const live = this.limits?.()
    return live === undefined
      ? this.fixedMaxPerFocus
      : positiveLimit(live.maxPerFocus, this.fixedMaxPerFocus)
  }

  activeCount(focusId?: string): number {
    if (focusId !== undefined) return this.active.get(focusId)?.size ?? 0
    let total = 0
    for (const jobs of this.active.values()) total += jobs.size
    return total
  }

  activeJobIds(focusId?: string): string[] {
    if (focusId !== undefined) return [...(this.active.get(focusId) ?? new Set<string>())].sort()
    return [...this.jobFocus.keys()].sort()
  }

  ownerOf(jobId: string): string | undefined {
    return this.jobFocus.get(jobId)
  }

  ownsSubagent(focusId: string, jobId: string): boolean {
    return this.jobFocus.get(jobId) === focusId
  }

  assertOwnsSubagent(focusId: string, jobId: string): void {
    if (this.ownsSubagent(focusId, jobId)) return
    const owner = this.jobFocus.get(jobId)
    if (owner === undefined) {
      throw new Error(`subagent ${jobId} is not owned by focus ${focusId}`)
    }
    throw new Error(`subagent ${jobId} belongs to focus ${owner}, not focus ${focusId}`)
  }

  checkSlot(focusId: string): SubagentSlotVerdict {
    return this.checkSlots(focusId, 1)
  }

  checkSlots(focusId: string, requested: number): SubagentSlotVerdict {
    const need = Math.max(1, Math.trunc(Number.isFinite(requested) ? requested : 1))
    const total = this.activeCount()
    const globalLimit = this.maxConcurrent
    if (globalLimit > 0 && total + need > globalLimit) {
      const base =
        need === 1
          ? `global subagent concurrency limit reached: ${total}/${globalLimit} slots busy`
          : `global subagent concurrency limit reached: ${total}/${globalLimit} slots busy, ${need} requested`
      return {
        ok: false,
        code: "global_concurrency",
        reason: `${base} — 先 subagent_wait 等已有 worker 释放槽位，或把批次拆小（少派几个）再试`,
      }
    }
    const own = this.activeCount(focusId)
    const focusLimit = this.maxPerFocus
    if (focusLimit > 0 && own + need > focusLimit) {
      const base =
        need === 1
          ? `focus ${focusId} subagent limit reached: ${own}/${focusLimit} slots busy`
          : `focus ${focusId} subagent limit reached: ${own}/${focusLimit} slots busy, ${need} requested`
      return {
        ok: false,
        code: "focus_concurrency",
        reason: `${base} — 先 subagent_wait 等已有 worker 释放槽位，或把 dispatch_workers 的批次拆小（少派几个）再试`,
      }
    }
    return { ok: true }
  }

  track(focusId: string, jobId: string): SubagentSlotVerdict {
    if (focusId.trim() === "" || jobId.trim() === "") {
      return { ok: false, code: "invalid_scope", reason: "focusId and jobId must be non-empty" }
    }
    const owner = this.jobFocus.get(jobId)
    if (owner !== undefined) {
      if (owner === focusId) return { ok: true }
      return {
        ok: false,
        code: "job_owned_elsewhere",
        reason: `subagent ${jobId} belongs to focus ${owner}, not focus ${focusId}`,
      }
    }
    const jobs = this.active.get(focusId) ?? new Set<string>()
    jobs.add(jobId)
    this.active.set(focusId, jobs)
    this.jobFocus.set(jobId, focusId)
    return { ok: true }
  }

  acquire(focusId: string, jobId: string): SubagentSlotVerdict {
    if (focusId.trim() === "" || jobId.trim() === "") {
      return { ok: false, code: "invalid_scope", reason: "focusId and jobId must be non-empty" }
    }
    const owner = this.jobFocus.get(jobId)
    if (owner !== undefined) {
      if (owner === focusId) return { ok: true }
      return {
        ok: false,
        code: "job_owned_elsewhere",
        reason: `subagent ${jobId} belongs to focus ${owner}, not focus ${focusId}`,
      }
    }
    const slot = this.checkSlot(focusId)
    if (!slot.ok) return slot
    const jobs = this.active.get(focusId) ?? new Set<string>()
    jobs.add(jobId)
    this.active.set(focusId, jobs)
    this.jobFocus.set(jobId, focusId)
    return { ok: true }
  }

  release(focusId: string, jobId: string): boolean {
    if (!this.ownsSubagent(focusId, jobId)) return false
    this.jobFocus.delete(jobId)
    const jobs = this.active.get(focusId)
    jobs?.delete(jobId)
    if (jobs !== undefined && jobs.size === 0) this.active.delete(focusId)
    return true
  }

  releaseJob(jobId: string): boolean {
    const owner = this.jobFocus.get(jobId)
    if (owner === undefined) return false
    return this.release(owner, jobId)
  }

  clear(focusId?: string): void {
    if (focusId === undefined) {
      this.active.clear()
      this.jobFocus.clear()
      return
    }
    for (const jobId of this.activeJobIds(focusId)) this.jobFocus.delete(jobId)
    this.active.delete(focusId)
  }
}

export interface FocusBudgetCheckInput extends FocusBudgetInput {
  focusId: string
}

export interface FocusGuardrailOptions extends SubagentScopeOptions {
  db?: MemoryDb
  now?: () => Date
  timeZone?: string
  maxTokens?: number
  maxSteps?: number
  globalMaxTokens?: number
  scopes?: SubagentScopeGuard
}

export interface AllScopeTokenUsage {
  total: number
  billable: number
}

export function allScopeTodayTokens(db: MemoryDb, moment: UsageMoment = {}): AllScopeTokenUsage {
  return {
    total: sumTokens(db, moment),
    billable: sumBillableTokens(db, moment),
  }
}

export class FocusGuardrails {
  readonly scopes: SubagentScopeGuard

  get scopeGuard(): SubagentScopeGuard {
    return this.scopes
  }
  private readonly db: MemoryDb | undefined
  private readonly now: (() => Date) | undefined
  private readonly timeZone: string | undefined
  private readonly defaultMaxTokens: number | undefined
  private readonly defaultMaxSteps: number | undefined
  private readonly defaultGlobalMaxTokens: number | undefined

  constructor(options: FocusGuardrailOptions | number = {}, perFocus?: number) {
    if (typeof options === "number") {
      this.scopes = new SubagentScopeGuard(options, perFocus)
      this.db = undefined
      this.now = undefined
      this.timeZone = undefined
      this.defaultMaxTokens = undefined
      this.defaultMaxSteps = undefined
      this.defaultGlobalMaxTokens = undefined
      return
    }
    this.scopes =
      options.scopes ??
      new SubagentScopeGuard({
        ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
        ...(options.maxPerFocus === undefined ? {} : { maxPerFocus: options.maxPerFocus }),
      })
    this.db = options.db
    this.now = options.now
    this.timeZone = options.timeZone
    this.defaultMaxTokens = options.maxTokens
    this.defaultMaxSteps = options.maxSteps
    this.defaultGlobalMaxTokens = options.globalMaxTokens
  }

  checkBudget(input: FocusBudgetCheckInput): FocusBudgetVerdict {
    return evaluateFocusBudget({
      usedTokens: input.usedTokens,
      usedSteps: input.usedSteps,
      maxTokens: input.maxTokens ?? this.defaultMaxTokens,
      maxSteps: input.maxSteps ?? this.defaultMaxSteps,
      globalUsedTokens: input.globalUsedTokens ?? 0,
      globalMaxTokens: input.globalMaxTokens ?? this.defaultGlobalMaxTokens,
    })
  }

  todayTokens(first?: MemoryDb | UsageMoment, second?: UsageMoment): number {
    const { db, moment } = this.resolve(first, second)
    return db === undefined ? 0 : sumTokens(db, moment)
  }

  todayBillableTokens(first?: MemoryDb | UsageMoment, second?: UsageMoment): number {
    const { db, moment } = this.resolve(first, second)
    return db === undefined ? 0 : sumBillableTokens(db, moment)
  }

  todayUsage(first?: MemoryDb | UsageMoment, second?: UsageMoment): AllScopeTokenUsage {
    const { db, moment } = this.resolve(first, second)
    return db === undefined ? { total: 0, billable: 0 } : allScopeTodayTokens(db, moment)
  }

  private resolve(first?: MemoryDb | UsageMoment, second?: UsageMoment): { db?: MemoryDb; moment: UsageMoment } {
    const firstIsDb = first !== undefined && typeof (first as MemoryDb).prepare === "function"
    const db = firstIsDb ? (first as MemoryDb) : this.db
    const provided = firstIsDb ? second : (first as UsageMoment | undefined) ?? second
    const moment: UsageMoment = {
      ...(provided?.now === undefined ? (this.now === undefined ? {} : { now: this.now() }) : { now: provided.now }),
      ...(provided?.timeZone === undefined ? (this.timeZone === undefined ? {} : { timeZone: this.timeZone }) : { timeZone: provided.timeZone }),
    }
    return db === undefined ? { moment } : { db, moment }
  }
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.trunc(value))
}
