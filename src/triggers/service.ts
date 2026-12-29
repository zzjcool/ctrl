import { randomUUID } from "node:crypto"
import {
  countTriggerCreatedRunsBetween,
  deleteTriggerRow,
  findLiveFocusByTriggerRow,
  insertTriggerRow,
  insertTriggerRunRow,
  listDueTriggerRows,
  listInterruptedTriggerRunRows,
  listTriggerRowRuns,
  listTriggerRows,
  readTriggerRow,
  readTriggerRunByScheduled,
  readTriggerRunRow,
  triggerUsageSummaryRow,
  updateTriggerRow,
  updateTriggerRunRow,
} from "../memory/store-triggers.ts"
import type { TriggerRow, TriggerRunRow } from "../memory/store-triggers.ts"
import { withMemorySavepoint } from "../memory/store-sqlite.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { resolveFocusMachine } from "../focus/machine-runtime.ts"
import { resolveRoleRef } from "../focus/roles.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import { nextTriggerRunAt, nextTriggerRuns, parseOnceInstant, parseTriggerSchedule, resolveTimeZone } from "./schedule.ts"
import type { TriggerCatchUp, TriggerKind, TriggerOverlap, TriggerRecord, TriggerRunRecord, TriggerRunStatus } from "./types.ts"
import type { TriggerNotice, TriggerProcessSummary, TriggerRunOutcome, TriggerService, TriggerServiceDeps, TriggerViewWithTimezone } from "./service-types.ts"
import {
  TRIGGER_GRACE_DEFAULT_MS,
  TRIGGER_MAX_CONSECUTIVE_FAILURES,
  TRIGGER_MISSED_TOLERANCE_MS,
  TriggerError,
  clipTriggerError,
  emptyUsage,
  localDayRange,
  mergeTriggerTemplatePatch,
  normalizeTriggerTemplate,
  parseCatchUp,
  parseGraceMs,
  parseMaxRunsPerDay,
  parseNotifyFailures,
  parseOverlap,
  parseTriggerKind,
  parseTriggerTemplateJson,
  runRecordFromRow,
  tableRecordFromRow,
  triggerViewOf,
  validateScheduleExpr,
  validateTimezone,
  validateTriggerName,
} from "./model.ts"
import { boolInput, inputRecord, textInput } from "./service-input.ts"
import { executeTriggerPrecheck, formatPrecheckFailure, formatPrecheckWarning, formatPrecheckSkipReason } from "./precheck.ts"
import {
  buildTemplateInput,
  nextRunIsoFor,
  nowIsoOf,
  oncePreviewIso,
  parseMs,
  recordPrecheckFailure,
  recordPrecheckSkip,
  recordScheduleFailure,
  templateJson,
} from "./service-support.ts"
import type { ClaimOutcome } from "./service-support.ts"

const MAX_PROCESS_BATCH = 200

const DUE_BATCH_LIMIT = 50

function isPaused(deps: TriggerServiceDeps): boolean {
  try {
    return deps.isPaused?.() === true
  } catch {
    return false
  }
}

function globalTimeZoneOf(deps: TriggerServiceDeps): string {
  try {
    return deps.getGlobalTimeZone()
  } catch {
    return ""
  }
}


function effectiveTzFor(timezone: string | null, deps: TriggerServiceDeps): string {
  return resolveTimeZone(timezone, globalTimeZoneOf(deps))
}

function validateExprForInput(kind: TriggerKind, exprRaw: unknown, timezone: string): string {
  return validateScheduleExpr(kind, exprRaw, timezone)
}

function nextRunFor(kind: TriggerKind, expr: string, timezone: string, nowMs: number, includePastOnce = true): string | null {
  return nextRunIsoFor(kind, expr, timezone, nowMs, parseOnceInstant, nextTriggerRunAt, includePastOnce)
}

class TriggerServiceImpl implements TriggerService {
  private readonly deps: TriggerServiceDeps
  private readonly db: MemoryDb
  private tail: Promise<unknown> = Promise.resolve()

  constructor(deps: TriggerServiceDeps) {
    this.deps = deps
    this.db = deps.db
  }

  private nowMs(): number {
    const now = this.deps.now?.() ?? new Date()
    return now instanceof Date ? now.getTime() : Number(now)
  }

  private locked<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  listTriggers(): TriggerViewWithTimezone[] {
    const records = listTriggerRows(this.db).map((row) => this.viewOfRow(row))
    records.sort((left, right) => {
      const a = left.nextRunAt === null ? "9999" : left.nextRunAt
      const b = right.nextRunAt === null ? "9999" : right.nextRunAt
      return a.localeCompare(b) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
    })
    return records
  }

  getTrigger(id: string): { item: TriggerViewWithTimezone; runs: TriggerRunRecord[] } {
    const row = this.requireRow(id)
    return { item: this.viewOfRow(row), runs: this.runsOf(id, 50) }
  }

  listRuns(id: string, limit = 50): TriggerRunRecord[] {
    this.requireRow(id)
    return this.runsOf(id, limit)
  }

  private runsOf(id: string, limit: number): TriggerRunRecord[] {
    const capped = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.trunc(limit))) : 50
    return listTriggerRowRuns(this.db, id, capped).map(runRecordFromRow)
  }

  private viewOfRow(row: TriggerRow): TriggerViewWithTimezone {
    const record = tableRecordFromRow(row, globalTimeZoneOf(this.deps), this.db)
    const raw = triggerUsageSummaryRow(this.db, row.id)
    const usage = raw === undefined
      ? emptyUsage()
      : {
          calls: raw.calls,
          promptTokens: raw.prompt_tokens,
          completionTokens: raw.completion_tokens,
          totalTokens: raw.prompt_tokens + raw.completion_tokens,
        }
    return triggerViewOf(record, usage)
  }

  private requireRow(id: string): TriggerRow {
    const row = readTriggerRow(this.db, id)
    if (row === undefined) throw new TriggerError(404, "trigger not found")
    return row
  }

  private async validateRemoteTemplate(template: TriggerRecord["template"]): Promise<void> {
    const role = template.role === undefined ? undefined : resolveRoleRef(this.db, template.role)
    try {
      await resolveFocusMachine(
        {
          ...(template.machine === undefined ? {} : { machine: template.machine }),
          ...(template.cwd === undefined ? {} : { cwd: template.cwd }),
          ...(template.repo === undefined ? {} : { repo: template.repo }),
        },
        role,
        this.deps.ctrlRoot,
        this.db,
      )
    } catch (error) {
      if (error instanceof TriggerError) throw error
      throw new TriggerError(400, error instanceof Error ? error.message : String(error))
    }
  }

  async createTrigger(raw: unknown, createdBy: string): Promise<TriggerViewWithTimezone> {
    return await this.locked(async () => {
      const input = inputRecord(raw)
      const nowMs = this.nowMs()
      const nowIso = nowIsoOf(nowMs)
      const name = validateTriggerName(input.name)
      const kind = parseTriggerKind(input.kind)
      const timezone = validateTimezone(textInput(input.timezone))
      const effective = effectiveTzFor(timezone, this.deps)
      const expr = validateExprForInput(kind, input.expr, effective)
      const template = normalizeTriggerTemplate(this.db, input.template)
      await this.validateRemoteTemplate(template)
      const overlap = parseOverlap(input.overlap ?? input.overlapMode ?? "skip")
      const catchUp = parseCatchUp(input.catch_up ?? input.catchUp ?? "skip")
      const graceMs = parseGraceMs(input.grace_ms ?? input.graceMs, catchUp)
      const maxRunsPerDay = parseMaxRunsPerDay(input.max_runs_per_day ?? input.maxRunsPerDay)
      const notifyFailures = parseNotifyFailures(input.notify_failures ?? input.notifyFailures, true)
      const enabled = boolInput(input.enabled, true, "enabled")
      const nextRunAt = this.initialNext(kind, expr, effective, nowMs)
      const row = this.newRow({
        name,
        kind,
        expr,
        timezone,
        enabled,
        template,
        overlap,
        catchUp,
        graceMs,
        maxRunsPerDay,
        notifyFailures,
        nextRunAt,
        createdBy,
        nowIso,
      })
      insertTriggerRow(this.db, row)
      this.changed()
      return this.viewOfRow(row)
    })
  }

  private initialNext(kind: TriggerKind, expr: string, timezone: string, nowMs: number): string | null {
    if (kind === "once") {
      const next = nextRunFor(kind, expr, timezone, nowMs)
      if (next === null) throw new TriggerError(400, "invalid once time")
      return next
    }
    const next = nextRunFor(kind, expr, timezone, nowMs)
    if (next === null) throw new TriggerError(400, "schedule has no next run time")
    return next
  }

  private newRow(input: {
    name: string
    kind: TriggerKind
    expr: string
    timezone: string | null
    enabled: boolean
    template: TriggerRecord["template"]
    overlap: TriggerOverlap
    catchUp: TriggerCatchUp
    graceMs: number | null
    maxRunsPerDay: number | null
    notifyFailures: boolean
    nextRunAt: string | null
    createdBy: string
    nowIso: string
  }): TriggerRow {
    return {
      id: `trg-${randomUUID()}`,
      name: input.name,
      kind: input.kind,
      expr: input.expr,
      timezone: input.timezone,
      enabled: input.enabled ? 1 : 0,
      template_json: templateJson(input.template),
      overlap: input.overlap,
      catch_up: input.catchUp,
      grace_ms: input.graceMs,
      max_runs_per_day: input.maxRunsPerDay,
      notify_failures: input.notifyFailures ? 1 : 0,
      next_run_at: input.nextRunAt,
      last_run_at: null,
      last_status: null,
      last_error: null,
      failure_streak: 0,
      created_by: input.createdBy,
      created_at: input.nowIso,
      updated_at: input.nowIso,
    }
  }

  async updateTrigger(id: string, raw: unknown): Promise<TriggerViewWithTimezone> {
    return await this.locked(async () => {
      const existing = this.requireRow(id)
      const record = tableRecordFromRow(existing, globalTimeZoneOf(this.deps), this.db)
      const input = inputRecord(raw)
      const nowMs = this.nowMs()
      const nowIso = nowIsoOf(nowMs)
      const name = input.name !== undefined ? validateTriggerName(input.name) : existing.name
      const kind = input.kind !== undefined ? parseTriggerKind(input.kind) : record.kind
      const timezone = input.timezone !== undefined ? validateTimezone(textInput(input.timezone)) : existing.timezone
      const effective = effectiveTzFor(timezone, this.deps)
      const exprRaw = input.expr !== undefined ? input.expr : existing.expr
      const expr = validateExprForInput(kind, exprRaw, effective)
      const template = input.template === undefined ? record.template : mergeTriggerTemplatePatch(this.db, record.template, input.template)
      await this.validateRemoteTemplate(template)
      const overlap = input.overlap !== undefined ? parseOverlap(input.overlap) : record.overlap
      const catchUp = input.catch_up !== undefined || input.catchUp !== undefined
        ? parseCatchUp(input.catch_up ?? input.catchUp)
        : record.catchUp
      const graceRaw = input.grace_ms !== undefined || input.graceMs !== undefined ? input.grace_ms ?? input.graceMs : record.graceMs
      const graceMs = parseGraceMs(graceRaw, catchUp)
      const maxRunsPerDay = input.max_runs_per_day !== undefined || input.maxRunsPerDay !== undefined
        ? parseMaxRunsPerDay(input.max_runs_per_day ?? input.maxRunsPerDay)
        : record.maxRunsPerDay
      const notifyFailures = input.notify_failures !== undefined || input.notifyFailures !== undefined
        ? parseNotifyFailures(input.notify_failures ?? input.notifyFailures, record.notifyFailures)
        : record.notifyFailures
      const enabled = input.enabled !== undefined ? boolInput(input.enabled, record.enabled, "enabled") : record.enabled
      const scheduleChanged = kind !== record.kind || expr !== record.expr || timezone !== record.timezone
      const resumed = enabled && !record.enabled
      let nextRunAt = existing.next_run_at
      if (scheduleChanged || (resumed && kind !== "once")) {
        nextRunAt = nextRunFor(kind, expr, effective, nowMs, kind === "once" && !scheduleChanged)
        if (nextRunAt === null && kind !== "once") throw new TriggerError(400, "schedule has no next run time")
      }
      if (kind === "once" && nextRunAt === null) {
        const computed = nextRunFor(kind, expr, effective, nowMs)
        if (computed === null) throw new TriggerError(400, "invalid once time")
        nextRunAt = computed
      }
      const nextRow: TriggerRow = {
        ...existing,
        name,
        kind,
        expr,
        timezone,
        enabled: enabled ? 1 : 0,
        template_json: templateJson(template),
        overlap,
        catch_up: catchUp,
        grace_ms: graceMs,
        max_runs_per_day: maxRunsPerDay,
        notify_failures: notifyFailures ? 1 : 0,
        next_run_at: nextRunAt,
        failure_streak: resumed ? 0 : existing.failure_streak,
        updated_at: nowIso,
      }
      updateTriggerRow(this.db, nextRow)
      this.changed()
      return this.viewOfRow(nextRow)
    })
  }

  async deleteTrigger(id: string): Promise<void> {
    await this.locked(() => {
      this.requireRow(id)
      deleteTriggerRow(this.db, id)
      this.changed()
    })
  }

  async pauseTrigger(id: string): Promise<TriggerViewWithTimezone> {
    return await this.locked(() => {
      const existing = this.requireRow(id)
      const row: TriggerRow = { ...existing, enabled: 0, updated_at: nowIsoOf(this.nowMs()) }
      updateTriggerRow(this.db, row)
      this.changed()
      return this.viewOfRow(row)
    })
  }

  async resumeTrigger(id: string): Promise<TriggerViewWithTimezone> {
    return await this.locked(() => {
      const existing = this.requireRow(id)
      const record = tableRecordFromRow(existing, globalTimeZoneOf(this.deps), this.db)
      const nowMs = this.nowMs()
      const timezone = effectiveTzFor(existing.timezone, this.deps)
      let nextRunAt = existing.next_run_at
      if (record.kind !== "once") {
        nextRunAt = nextRunFor(record.kind, record.expr, timezone, nowMs)
        if (nextRunAt === null) throw new TriggerError(409, "schedule has no next run time")
      }
      const row: TriggerRow = { ...existing, enabled: 1, next_run_at: nextRunAt, failure_streak: 0, updated_at: nowIsoOf(nowMs) }
      updateTriggerRow(this.db, row)
      this.changed()
      return this.viewOfRow(row)
    })
  }

  async runNow(id: string): Promise<{ outcome: "created" | "skipped" | "failed"; item: TriggerViewWithTimezone; run: TriggerRunRecord }> {
    return await this.locked(async () => {
      if (isPaused(this.deps)) throw new TriggerError(409, "triggers are paused")
      const row = this.requireRow(id)
      const nowMs = this.nowMs()
      let slotMs = nowMs
      let slotIso = nowIsoOf(slotMs)
      while (readTriggerRunByScheduled(this.db, id, slotIso) !== undefined) {
        slotMs += 1
        slotIso = nowIsoOf(slotMs)
      }
      const claimed = await this.executeRow(row, slotMs, nowMs, true)
      if (claimed === undefined) throw new TriggerError(409, "trigger changed while running")
      const run = runRecordFromRow(readTriggerRunRow(this.db, claimed.run.id) ?? claimed.run)
      const item = this.viewOfRow(this.requireRow(id))
      const outcome = claimed.outcome === "missed" ? "skipped" : claimed.outcome
      return { outcome, item, run }
    })
  }

  preview(raw: unknown): { timezone: string; expr: string; nextRuns: string[] } {
    const input = inputRecord(raw)
    const kind = parseTriggerKind(input.kind)
    const timezone = effectiveTzFor(validateTimezone(textInput(input.timezone)), this.deps)
    const parsed = parseTriggerSchedule(kind, typeof input.expr === "string" ? input.expr.trim() : "", timezone)
    if (!parsed.ok) throw new TriggerError(400, parsed.error)
    const countRaw = input.count
    const count = typeof countRaw === "number" && Number.isFinite(countRaw) ? Math.min(10, Math.max(1, Math.trunc(countRaw))) : 3
    const nowMs = this.nowMs()
    const nextRuns = kind === "once"
      ? oncePreview(parsed.expr, timezone, nowMs, count)
      : nextTriggerRuns(kind, parsed.expr, timezone, nowMs, count).map(nowIsoOf)
    return { timezone, expr: parsed.expr, nextRuns }
  }

  async processDue(nowMs?: number): Promise<TriggerProcessSummary> {
    return await this.locked(async () => {
      const summary = { processed: 0, created: 0, skipped: 0, failed: 0, missed: 0 }
      if (isPaused(this.deps)) return summary
      const now = nowMs ?? this.nowMs()
      const nowIso = nowIsoOf(now)
      for (let round = 0; round < MAX_PROCESS_BATCH; round += 1) {
        const due = listDueTriggerRows(this.db, nowIso, DUE_BATCH_LIMIT)
        if (due.length === 0) break
        let any = false
        for (const row of due) {
          if (summary.processed >= MAX_PROCESS_BATCH) break
          const dueMs = parseMs(row.next_run_at)
          if (dueMs === undefined || dueMs > now) continue
          const fresh = readTriggerRow(this.db, row.id)
          if (fresh === undefined || fresh.enabled === 0 || fresh.next_run_at !== row.next_run_at) continue
          any = true
          summary.processed += 1
          const claimed = await this.executeRow(fresh, dueMs, now, false)
          if (claimed === undefined) continue
          summary[claimed.outcome] += 1
        }
        if (!any) break
      }
      return summary
    })
  }

  nextDueAt(): number | null {
    let earliest: number | null = null
    for (const row of listTriggerRows(this.db)) {
      if (row.enabled === 0) continue
      const ms = parseMs(row.next_run_at)
      if (ms === undefined) continue
      if (earliest === null || ms < earliest) earliest = ms
    }
    return earliest
  }

  async recoverInterrupted(nowMs?: number): Promise<number> {
    return await this.locked(() => {
      const now = nowMs ?? this.nowMs()
      const nowIso = nowIsoOf(now)
      let count = 0
      for (const run of listInterruptedTriggerRunRows(this.db)) {
        const claimedMs = parseMs(run.claimed_at) ?? now
        updateTriggerRunRow(this.db, {
          id: run.id,
          status: "failed",
          error: "interrupted before focus creation",
          finished_at: nowIso,
          duration_ms: Math.max(0, now - claimedMs),
        })
        const trigger = readTriggerRow(this.db, run.trigger_id)
        if (trigger !== undefined && trigger.last_status === "created") {
          const next = {
            ...trigger,
            last_status: "failed",
            last_error: "interrupted before focus creation",
            updated_at: nowIso,
          }
          updateTriggerRow(this.db, next)
        }
        count += 1
      }
      return count
    })
  }

  private async executeRow(row: TriggerRow, slotMs: number, nowMs: number, manual: boolean): Promise<ClaimOutcome | undefined> {
    const record = tableRecordFromRow(row, globalTimeZoneOf(this.deps), this.db)
    const timezone = record.effectiveTimezone
    const parsed = parseTriggerSchedule(record.kind, record.expr, timezone)
    const slotIso = nowIsoOf(slotMs)
    const nowIso = nowIsoOf(nowMs)
    if (!parsed.ok) {
      return recordScheduleFailure(this.db, row, slotMs, nowMs, manual, parsed.error, (notice) => this.emitNotice(notice))
    }
    const decision = this.decisionFor(record, slotMs, nowMs, manual, slotIso)
    const nextAt = manual ? row.next_run_at : this.nextAfter(record, timezone, nowMs, row)
    const precheck = await this.precheckRunFor(row, record, decision, slotIso, nowIso, nextAt, manual)
    if (precheck.skip !== undefined) return precheck.skip
    const claim = this.claim(row, record, decision, slotIso, nowIso, nextAt, manual)
    if (claim === undefined) return undefined
    this.emitNotice(claim.notice)
    if (claim.outcome !== "created") return claim
    return await this.openFocusForClaim(claim, record, slotIso, precheck.warning)
  }

  private async precheckRunFor(
    row: TriggerRow,
    record: TriggerRecord,
    decision: { outcome: "run" | "missed"; reason: string | null },
    slotIso: string,
    nowIso: string,
    nextAt: string | null,
    manual: boolean,
  ): Promise<{ warning?: string; skip?: ClaimOutcome }> {
    const precheck = record.template.precheck
    if (decision.outcome !== "run" || precheck === undefined) return {}
    if (this.dailyLimitHit(record, slotIso, nowIso) !== null || this.overlapHit(record)) return {}
    const outcome = await executeTriggerPrecheck({
      db: this.db,
      ctrlRoot: this.deps.ctrlRoot,
      ...(this.deps.workspace === undefined ? {} : { workspace: this.deps.workspace }),
      template: record.template,
      precheck,
    })
    if (outcome.decision === "skip") {
      const skipReason = formatPrecheckSkipReason(outcome.reason ?? "precheck_skip")
      const skipped = recordPrecheckSkip(this.db, row, record, Date.parse(slotIso), Date.parse(nowIso), nextAt, manual, skipReason, outcome.durationMs)
      if (skipped !== undefined) this.log(`trigger ${row.id} precheck skipped: ${outcome.reason ?? "precheck_skip"}`)
      return { skip: skipped }
    }
    if (outcome.decision === "error") {
      const failure = formatPrecheckFailure(outcome.message ?? "unknown error")
      if (precheck.onError === "fail") {
        const failed = recordPrecheckFailure(this.db, row, record, Date.parse(slotIso), Date.parse(nowIso), nextAt, manual, failure, outcome.durationMs, (notice) => this.emitNotice(notice))
        return { skip: failed }
      }
      const warning = formatPrecheckWarning(outcome.message ?? "unknown error")
      this.log(`trigger ${row.id} ${clipTriggerError(warning)}; running anyway`)
      return { ...(warning === undefined ? {} : { warning }) }
    }
    return {}
  }

  private decisionFor(record: TriggerRecord, slotMs: number, nowMs: number, manual: boolean, slotIso: string): { outcome: "run" | "missed"; reason: string | null } {
    if (manual) return { outcome: "run", reason: null }
    const late = nowMs - slotMs
    if (record.catchUp === "once_within") {
      const grace = record.graceMs ?? TRIGGER_GRACE_DEFAULT_MS
      if (late <= grace) return { outcome: "run", reason: null }
      return { outcome: "missed", reason: `missed ${Math.round(late / 1000)}s beyond grace window` }
    }
    if (late <= TRIGGER_MISSED_TOLERANCE_MS) return { outcome: "run", reason: null }
    return { outcome: "missed", reason: `missed schedule slot ${slotIso}` }
  }

  private nextAfter(record: TriggerRecord, timezone: string, nowMs: number, row: TriggerRow): string | null {
    if (record.kind === "once") return null
    const next = nextTriggerRunAt(record.kind, record.expr, timezone, nowMs)
    if (next !== undefined) return nowIsoOf(next)
    this.log(`trigger ${row.id} has no next run time; disabling`)
    return null
  }

  private claim(
    row: TriggerRow,
    record: TriggerRecord,
    decision: { outcome: "run" | "missed"; reason: string | null },
    slotIso: string,
    nowIso: string,
    nextAt: string | null,
    manual: boolean,
  ): ClaimOutcome | undefined {
    return withMemorySavepoint(this.db, "trigger_claim", () => {
      const fresh = readTriggerRow(this.db, row.id)
      if (fresh === undefined) return undefined
      if (!manual && (fresh.enabled === 0 || fresh.next_run_at !== row.next_run_at)) return undefined
      if (readTriggerRunByScheduled(this.db, row.id, slotIso) !== undefined) return undefined
      let outcome: "run" | "missed" | "skipped" = decision.outcome
      let skipReason: string | null = decision.reason
      if (outcome === "run") {
        const limitHit = this.dailyLimitHit(record, slotIso, nowIso)
        if (limitHit !== null) {
          outcome = "skipped"
          skipReason = limitHit
        } else if (this.overlapHit(record)) {
          outcome = "skipped"
          skipReason = "overlap"
        }
      }
      const runStatus: TriggerRunStatus = outcome === "run" ? "created" : outcome === "missed" ? "missed" : "skipped"
      const run: TriggerRunRow = {
        id: `trn-${randomUUID()}`,
        trigger_id: row.id,
        scheduled_for: slotIso,
        claimed_at: nowIso,
        finished_at: outcome === "run" ? null : nowIso,
        focus_id: null,
        status: runStatus,
        skip_reason: outcome === "run" ? null : skipReason,
        error: outcome === "missed" ? skipReason : null,
        duration_ms: 0,
        manual: manual ? 1 : 0,
      }
      insertTriggerRunRow(this.db, run)
      const streakBefore = fresh.failure_streak
      const incrementStreak = !manual && outcome !== "run"
      const streak = incrementStreak ? streakBefore + 1 : streakBefore
      const autoPaused = incrementStreak && streak >= TRIGGER_MAX_CONSECUTIVE_FAILURES
      const onceDisable = !manual && (record.kind === "once" || nextAt === null)
      const nextRow: TriggerRow = {
        ...fresh,
        enabled: autoPaused || onceDisable ? 0 : fresh.enabled,
        next_run_at: manual ? fresh.next_run_at : nextAt,
        last_run_at: nowIso,
        last_status: runStatus,
        last_error: outcome === "run" ? null : skipReason,
        failure_streak: incrementStreak ? streak : fresh.failure_streak,
        updated_at: nowIso,
      }
      updateTriggerRow(this.db, nextRow)
      const notice = outcome === "run" ? undefined : this.noticeForOutcome(record, outcome, skipReason, autoPaused, streak)
      return { run, trigger: nextRow, outcome: outcome === "run" ? "created" : outcome === "missed" ? "missed" : "skipped", notice, previousStreak: streakBefore }
    })
  }

  private dailyLimitHit(record: TriggerRecord, slotIso: string, nowIso: string): string | null {
    if (record.maxRunsPerDay === null) return null
    const nowMs = Date.parse(nowIso)
    const range = localDayRange(nowMs, record.effectiveTimezone)
    const count = countTriggerCreatedRunsBetween(this.db, record.id, nowIsoOf(range.startMs), nowIsoOf(range.endMs))
    if (count < record.maxRunsPerDay) return null
    return `daily_limit:${range.dayKey}`
  }

  private overlapHit(record: TriggerRecord): boolean {
    if (record.overlap !== "skip") return false
    return findLiveFocusByTriggerRow(this.db, record.id) !== undefined
  }

  private noticeForOutcome(record: TriggerRecord, outcome: "missed" | "skipped", reason: string | null, autoPaused: boolean, streak: number): TriggerNotice | undefined {
    if (!record.notifyFailures) return undefined
    const baseKey = `trigger:${record.id}:run:${nowIsoOf(this.nowMs())}`
    if (autoPaused) {
      return {
        triggerId: record.id,
        triggerName: record.name,
        kind: "auto_paused",
        summary: `连续 ${streak} 次未成功，已自动暂停（最近原因：${reason ?? outcome}）`,
        dedupeKey: `${baseKey}:paused`,
      }
    }
    if (reason === "overlap") return undefined
    if (outcome === "missed") {
      return { triggerId: record.id, triggerName: record.name, kind: "missed", summary: `错过计划触发：${reason ?? "missed"}`, dedupeKey: `${baseKey}:missed` }
    }
    if (reason?.startsWith("daily_limit:") === true) {
      const day = reason.slice("daily_limit:".length)
      return {
        triggerId: record.id,
        triggerName: record.name,
        kind: "daily_limit",
        summary: `达到每日运行上限，已跳过（${day}）`,
        dedupeKey: `trigger:${record.id}:limit:${day}`,
      }
    }
    return undefined
  }

  private async openFocusForClaim(claim: ClaimOutcome, record: TriggerRecord, slotIso: string, precheckWarning?: string): Promise<ClaimOutcome> {
    const startedMs = this.nowMs()
    try {
      const template = parseTemplateFromRow(this.db, record.template)
      const note = this.triggerSource(claim.trigger, record)
      const focus = await this.deps.openFocus({
        ...buildTemplateInput(template),
        key: `trigger:${record.id}:${slotIso}`,
        ...note,
      })
      const finishedMs = this.nowMs()
      const finishedIso = nowIsoOf(finishedMs)
      const warning = precheckWarning === undefined ? undefined : clipTriggerError(precheckWarning)
      this.finishRun(claim.run.id, {
        focus_id: focus.id,
        status: "created",
        finished_at: finishedIso,
        duration_ms: Math.max(0, finishedMs - startedMs),
        ...(warning === undefined ? {} : { error: warning }),
      })
      const latest = readTriggerRow(this.db, record.id)
      if (latest !== undefined) {
        updateTriggerRow(this.db, {
          ...latest,
          last_run_at: finishedIso,
          last_status: "created",
          last_error: null,
          failure_streak: 0,
          updated_at: finishedIso,
        })
      }
      claim.outcome = "created"
      claim.run = { ...claim.run, focus_id: focus.id, status: "created", finished_at: finishedIso, duration_ms: Math.max(0, finishedMs - startedMs), ...(warning === undefined ? {} : { error: warning }) }
      return claim
    } catch (error) {
      return this.failRun(claim, record, startedMs, error)
    }
  }

  private triggerSource(row: TriggerRow, record: TriggerRecord): { triggerId: string; triggerName: string } {
    return { triggerId: row.id, triggerName: record.name }
  }

  private failRun(claim: ClaimOutcome, record: TriggerRecord, startedMs: number, error: unknown): ClaimOutcome {
    const finishedMs = this.nowMs()
    const finishedIso = nowIsoOf(finishedMs)
    const message = clipTriggerError(error)
    this.finishRun(claim.run.id, {
      status: "failed",
      error: message,
      finished_at: finishedIso,
      duration_ms: Math.max(0, finishedMs - startedMs),
    })
    const latest = readTriggerRow(this.db, record.id)
    let autoPaused = false
    let streak = claim.previousStreak + 1
    if (latest !== undefined) {
      autoPaused = latest.enabled !== 0 && streak >= TRIGGER_MAX_CONSECUTIVE_FAILURES
      streak = latest.failure_streak + 1
      autoPaused = autoPaused || streak >= TRIGGER_MAX_CONSECUTIVE_FAILURES
      const nextRow: TriggerRow = {
        ...latest,
        enabled: autoPaused ? 0 : latest.enabled,
        last_run_at: finishedIso,
        last_status: "failed",
        last_error: message,
        failure_streak: streak,
        updated_at: finishedIso,
      }
      updateTriggerRow(this.db, nextRow)
    }
    claim.outcome = "failed"
    claim.run = { ...claim.run, status: "failed", error: message, finished_at: finishedIso, duration_ms: Math.max(0, finishedMs - startedMs) }
    if (record.notifyFailures) {
      this.emitNotice({
        triggerId: record.id,
        triggerName: record.name,
        kind: "failed",
        summary: `运行失败：${message}`,
        dedupeKey: `trigger:${record.id}:run:${claim.run.id}:failed`,
      })
      if (autoPaused) {
        this.emitNotice({
          triggerId: record.id,
          triggerName: record.name,
          kind: "auto_paused",
          summary: `连续 ${streak} 次未成功，已自动暂停；最近错误：${message}`,
          dedupeKey: `trigger:${record.id}:run:${claim.run.id}:paused`,
        })
      }
    }
    return claim
  }

  private finishRun(id: string, patch: { status?: string; focus_id?: string; error?: string; skip_reason?: string; finished_at?: string; duration_ms?: number }): void {
    updateTriggerRunRow(this.db, { id, ...patch })
  }

  private emitNotice(notice: TriggerNotice | undefined): void {
    if (notice === undefined) return
    try {
      this.deps.notify?.(notice)
    } catch (error) {
      this.log(`trigger notice failed: ${clipTriggerError(error)}`)
    }
  }

  private changed(): void {
    try {
      this.deps.onChange?.()
    } catch {}
  }

  private log(line: string): void {
    this.deps.log?.(line)
  }
}

function parseTemplateFromRow(db: MemoryDb, template: TriggerRecord["template"]): TriggerRecord["template"] {
  return normalizeTriggerTemplate(db, template)
}

function oncePreview(expr: string, timezone: string, nowMs: number, count: number): string[] {
  return oncePreviewIso(expr, timezone, nowMs, count, parseOnceInstant)
}

export function createTriggerService(deps: TriggerServiceDeps): TriggerService {
  return new TriggerServiceImpl(deps)
}

export { TRIGGER_GRACE_DEFAULT_MS, TRIGGER_MAX_CONSECUTIVE_FAILURES, TRIGGER_MISSED_TOLERANCE_MS }
