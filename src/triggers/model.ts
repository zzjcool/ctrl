import { focusChecksRefusal, normalizeFocusChecks } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { validateFocusStageList } from "../focus/stage.ts"
import { focusTitleProblem } from "../focus/service-helpers.ts"
import { resolveRoleRef } from "../focus/roles.ts"
import { getRemoteMachineFromDb } from "../machines/service-store.ts"
import { normalizeMachineId, roleAllowsMachine } from "../shared/role-machines.ts"
import { validateRemoteAbsolutePath } from "../shared/machine-types.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { TriggerRow, TriggerRunRow } from "../memory/store-triggers.ts"
import { nextTriggerRunAt, parseOnceInstant, parseTriggerSchedule, isValidTimeZone, resolveTimeZone } from "./schedule.ts"
import type { TriggerCatchUp, TriggerKind, TriggerOverlap, TriggerPrecheck, TriggerPrecheckOnError, TriggerRecord, TriggerRunRecord, TriggerRunStatus, TriggerTemplate, TriggerUsage, TriggerView } from "./types.ts"

export const TRIGGER_NAME_MAX = 120

export const TRIGGER_GRACE_DEFAULT_MS = 3_600_000

export const TRIGGER_GRACE_MAX_MS = 7 * 86_400_000

export const TRIGGER_MAX_RUNS_PER_DAY = 10_000

export const TRIGGER_MAX_CONSECUTIVE_FAILURES = 5

export const TRIGGER_MISSED_TOLERANCE_MS = 60_000

export const TRIGGER_ERROR_MAX = 500

export const TRIGGER_PRECHECK_COMMAND_MAX = 8000

export const TRIGGER_PRECHECK_TIMEOUT_DEFAULT_MS = 10_000

export const TRIGGER_PRECHECK_TIMEOUT_MIN_MS = 100

export const TRIGGER_PRECHECK_TIMEOUT_MAX_MS = 120_000

const PRECHECK_KEYS = ["command", "timeoutMs", "timeout_ms", "onError", "on_error"] as const

export class TriggerError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "TriggerError"
    this.status = status
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function field(input: Record<string, unknown>, snake: string, camel: string): unknown {
  return input[camel] !== undefined ? input[camel] : input[snake]
}

function textField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function requiredText(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new TriggerError(400, `${fieldName} must be a non-empty string`)
  return value.trim()
}

function optionalText(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new TriggerError(400, `${fieldName} must be a string`)
  return textField(value)
}

function boolField(value: unknown, fallback: boolean, fieldName: string): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "boolean") throw new TriggerError(400, `${fieldName} must be a boolean`)
  return value
}

function positiveIntField(value: unknown, fieldName: string, max?: number): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new TriggerError(400, `${fieldName} must be a positive integer`)
  }
  if (max !== undefined && value > max) throw new TriggerError(400, `${fieldName} must be <= ${max}`)
  return value
}

function normalizeChecks(value: unknown): FocusCheck[] {
  if (value === undefined || value === null) return []
  const problem = focusChecksRefusal(value)
  if (problem !== undefined) throw new TriggerError(400, problem)
  return normalizeFocusChecks(value) ?? []
}

function templateRemoteMachineReference(machine: string | undefined): string | undefined {
  if (machine === undefined || machine === "local" || machine === "本机") return undefined
  return machine
}

function validateTriggerCwd(machine: string | undefined, cwd: string | undefined): void {
  if (cwd === undefined) return
  if (templateRemoteMachineReference(machine) === undefined) return
  const problem = validateRemoteAbsolutePath(cwd)
  if (problem !== undefined) throw new TriggerError(400, `template.cwd invalid: ${problem}`)
}

function resolveTriggerMachine(
  db: MemoryDb,
  raw: string,
  role: ReturnType<typeof resolveRoleRef>,
): string {
  const normalized = normalizeMachineId(raw)
  if (normalized === undefined) throw new TriggerError(400, "template.machine must be a non-empty string")
  if (normalized === "local") return normalized
  const machine = getRemoteMachineFromDb(db, normalized)
  if (machine === undefined) throw new TriggerError(400, `machine not found: ${raw}`)
  if (role === undefined) throw new TriggerError(400, "template.machine requires template.role with machine access")
  if (!roleAllowsMachine(role, machine)) {
    throw new TriggerError(400, `role ${role.name} is not allowed to use machine ${machine.name}`)
  }
  return machine.id
}

export function parseTriggerPrecheck(value: unknown): TriggerPrecheck | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string") {
    if (value.trim() === "") return undefined
    throw new TriggerError(400, "template.precheck must be an object {command, timeoutMs?, onError?}")
  }
  const input = recordOf(value)
  if (input === undefined) throw new TriggerError(400, "template.precheck must be an object {command, timeoutMs?, onError?}")
  const extra = Object.keys(input).filter((key) => !(PRECHECK_KEYS as readonly string[]).includes(key) && input[key] !== undefined)
  if (extra.length > 0) throw new TriggerError(400, `template.precheck has unexpected field(s): ${extra.join(", ")}`)
  const commandRaw = input.command
  if (typeof commandRaw !== "string") throw new TriggerError(400, "template.precheck.command must be a non-empty string")
  const command = commandRaw.trim()
  if (command === "") return undefined
  if (Array.from(command).length > TRIGGER_PRECHECK_COMMAND_MAX) {
    throw new TriggerError(400, `template.precheck.command must be <= ${TRIGGER_PRECHECK_COMMAND_MAX} characters`)
  }
  const timeoutRaw = input.timeoutMs !== undefined ? input.timeoutMs : input.timeout_ms
  let timeoutMs: number | undefined
  if (timeoutRaw !== undefined && timeoutRaw !== null && timeoutRaw !== "") {
    if (typeof timeoutRaw !== "number" || !Number.isInteger(timeoutRaw)) {
      throw new TriggerError(400, "template.precheck.timeoutMs must be an integer")
    }
    if (timeoutRaw < TRIGGER_PRECHECK_TIMEOUT_MIN_MS || timeoutRaw > TRIGGER_PRECHECK_TIMEOUT_MAX_MS) {
      throw new TriggerError(400, `template.precheck.timeoutMs must be between ${TRIGGER_PRECHECK_TIMEOUT_MIN_MS} and ${TRIGGER_PRECHECK_TIMEOUT_MAX_MS}`)
    }
    timeoutMs = timeoutRaw
  }
  const onErrorRaw = input.onError !== undefined ? input.onError : input.on_error
  let onError: TriggerPrecheckOnError | undefined
  if (onErrorRaw !== undefined && onErrorRaw !== null && onErrorRaw !== "") {
    if (onErrorRaw !== "run" && onErrorRaw !== "fail") throw new TriggerError(400, "template.precheck.onError must be one of run, fail")
    onError = onErrorRaw
  }
  return {
    command,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(onError === undefined ? {} : { onError }),
  }
}

function parseStoredPrecheck(value: unknown): TriggerPrecheck | undefined {
  try {
    return parseTriggerPrecheck(value)
  } catch {
    return undefined
  }
}

export function normalizeTriggerTemplate(db: MemoryDb, raw: unknown): TriggerTemplate {
  const input = recordOf(raw)
  if (input === undefined) throw new TriggerError(400, "template must be an object")
  const title = requiredText(input.title, "template.title")
  const titleProblem = focusTitleProblem(title)
  if (titleProblem !== undefined) throw new TriggerError(400, titleProblem)
  const goal = requiredText(input.goal, "template.goal")
  const stagesRaw = input.stages
  if (!Array.isArray(stagesRaw)) throw new TriggerError(400, "template.stages must be an array of 2-6 short names")
  const stagesChecked = validateFocusStageList(stagesRaw)
  if (!stagesChecked.ok) throw new TriggerError(400, stagesChecked.error)
  const role = optionalText(input.role, "template.role")
  const resolvedRole = role === undefined ? undefined : resolveRoleRef(db, role)
  if (role !== undefined && resolvedRole === undefined) throw new TriggerError(400, `role not found: ${role}`)
  const machineRaw = optionalText(field(input, "machine", "machine"), "template.machine")
  const machine = machineRaw === undefined ? undefined : resolveTriggerMachine(db, machineRaw, resolvedRole)
  const repo = optionalText(field(input, "repo", "repo"), "template.repo")
  const cwd = optionalText(field(input, "cwd", "cwd"), "template.cwd")
  validateTriggerCwd(machine, cwd)
  const checks = normalizeChecks(input.checks)
  const deployRaw = field(input, "deploy_required", "deployRequired")
  const deployRequired = boolField(deployRaw, false, "template.deploy_required")
  const tokenBudget = positiveIntField(field(input, "token_budget", "tokenBudget"), "template.token_budget")
  const maxSteps = positiveIntField(field(input, "max_steps", "maxSteps"), "template.max_steps")
  const precheck = parseTriggerPrecheck(input.precheck)
  return {
    title,
    goal,
    stages: stagesChecked.values,
    ...(role === undefined ? {} : { role }),
    ...(machine === undefined ? {} : { machine }),
    ...(repo === undefined ? {} : { repo }),
    ...(cwd === undefined ? {} : { cwd }),
    checks,
    deployRequired,
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(precheck === undefined ? {} : { precheck }),
  }
}

export function parseTriggerTemplateJson(db: MemoryDb, raw: string): TriggerTemplate {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new TriggerError(500, "trigger template is corrupted")
  }
  const input = recordOf(parsed)
  if (input === undefined) throw new TriggerError(500, "trigger template is corrupted")
  return normalizeStoredTemplate(input)
}

function normalizeStoredTemplate(input: Record<string, unknown>): TriggerTemplate {
  const stages = Array.isArray(input.stages) ? input.stages.filter((entry): entry is string => typeof entry === "string") : []
  const checks = normalizeFocusChecks(input.checks) ?? []
  const tokenBudget = typeof input.tokenBudget === "number" ? input.tokenBudget : undefined
  const maxSteps = typeof input.maxSteps === "number" ? input.maxSteps : undefined
  const precheck = parseStoredPrecheck(input.precheck)
  return {
    title: typeof input.title === "string" ? input.title : "",
    goal: typeof input.goal === "string" ? input.goal : "",
    stages,
    ...(typeof input.role === "string" ? { role: input.role } : {}),
    ...(typeof input.machine === "string" ? { machine: input.machine } : {}),
    ...(typeof input.repo === "string" ? { repo: input.repo } : {}),
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
    checks,
    deployRequired: input.deployRequired === true,
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(precheck === undefined ? {} : { precheck }),
  }
}

export function mergeTriggerTemplatePatch(db: MemoryDb, existing: TriggerTemplate, patch: unknown): TriggerTemplate {
  const input = recordOf(patch)
  if (input === undefined) return normalizeTriggerTemplate(db, patch)
  const merged: Record<string, unknown> = {
    title: existing.title,
    goal: existing.goal,
    stages: existing.stages,
    ...(existing.role === undefined ? {} : { role: existing.role }),
    ...(existing.machine === undefined ? {} : { machine: existing.machine }),
    ...(existing.repo === undefined ? {} : { repo: existing.repo }),
    ...(existing.cwd === undefined ? {} : { cwd: existing.cwd }),
    checks: existing.checks,
    deployRequired: existing.deployRequired,
    ...(existing.tokenBudget === undefined ? {} : { tokenBudget: existing.tokenBudget }),
    ...(existing.maxSteps === undefined ? {} : { maxSteps: existing.maxSteps }),
    ...(existing.precheck === undefined ? {} : { precheck: existing.precheck }),
  }
  const aliases: Readonly<Record<string, string>> = {
    title: "title",
    goal: "goal",
    stages: "stages",
    role: "role",
    machine: "machine",
    repo: "repo",
    cwd: "cwd",
    checks: "checks",
    deployRequired: "deployRequired",
    deploy_required: "deployRequired",
    tokenBudget: "tokenBudget",
    token_budget: "tokenBudget",
    maxSteps: "maxSteps",
    max_steps: "maxSteps",
    precheck: "precheck",
  }
  for (const [key, value] of Object.entries(input)) {
    const target = aliases[key]
    if (target !== undefined) merged[target] = value
  }
  return normalizeTriggerTemplate(db, merged)
}

export function parseTriggerKind(value: unknown): TriggerKind {
  if (value === "cron" || value === "every" || value === "once") return value
  throw new TriggerError(400, "kind must be one of cron, every, once")
}

export function parseOverlap(value: unknown, fallback: TriggerOverlap = "skip"): TriggerOverlap {
  if (value === undefined || value === null || value === "") return fallback
  if (value === "skip" || value === "allow") return value
  throw new TriggerError(400, "overlap must be one of skip, allow")
}

export function parseCatchUp(value: unknown, fallback: TriggerCatchUp = "skip"): TriggerCatchUp {
  if (value === undefined || value === null || value === "") return fallback
  if (value === "skip" || value === "once_within") return value
  throw new TriggerError(400, "catch_up must be one of skip, once_within")
}

export function parseGraceMs(value: unknown, catchUp: TriggerCatchUp): number | null {
  if (catchUp !== "once_within") return null
  const parsed = positiveIntField(value, "grace_ms", TRIGGER_GRACE_MAX_MS) ?? TRIGGER_GRACE_DEFAULT_MS
  if (parsed < 1000) throw new TriggerError(400, "grace_ms must be >= 1000")
  return parsed
}

export function parseMaxRunsPerDay(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null
  return positiveIntField(typeof value === "string" ? Number(value) : value, "max_runs_per_day", TRIGGER_MAX_RUNS_PER_DAY) ?? null
}

export function parseNotifyFailures(value: unknown, fallback = true): boolean {
  return boolField(value, fallback, "notify_failures")
}

export function validateTriggerName(value: unknown): string {
  const name = requiredText(value, "name")
  if (Array.from(name).length > TRIGGER_NAME_MAX) throw new TriggerError(400, `name must be <= ${TRIGGER_NAME_MAX} characters`)
  return name
}

export function validateTimezone(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") throw new TriggerError(400, "timezone must be an IANA time zone string")
  const trimmed = value.trim()
  if (trimmed === "") return null
  if (!isValidTimeZone(trimmed)) throw new TriggerError(400, `invalid timezone: ${trimmed}`)
  return trimmed
}

export function validateScheduleExpr(kind: TriggerKind, expr: unknown, timezone: string): string {
  if (typeof expr !== "string" || expr.trim() === "") throw new TriggerError(400, "expr must be a non-empty string")
  const parsed = parseTriggerSchedule(kind, expr.trim(), timezone)
  if (!parsed.ok) throw new TriggerError(400, parsed.error)
  return parsed.expr
}

export function effectiveTimezone(row: Pick<TriggerRow, "timezone">, globalTz: string): string {
  return resolveTimeZone(row.timezone, globalTz)
}

export function tableRecordFromRow(row: TriggerRow, globalTz: string, db: MemoryDb): TriggerRecord {
  const template = parseTriggerTemplateJson(db, row.template_json)
  return {
    id: row.id,
    name: row.name,
    kind: parseTriggerKind(row.kind),
    expr: row.expr,
    timezone: row.timezone,
    enabled: row.enabled !== 0,
    template,
    overlap: row.overlap === "allow" ? "allow" : "skip",
    catchUp: row.catch_up === "once_within" ? "once_within" : "skip",
    graceMs: row.grace_ms,
    maxRunsPerDay: row.max_runs_per_day,
    notifyFailures: row.notify_failures !== 0,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: isRunStatus(row.last_status) ? row.last_status : null,
    lastError: row.last_error,
    failureStreak: row.failure_streak,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    effectiveTimezone: effectiveTimezone(row, globalTz),
  }
}

function isRunStatus(value: unknown): value is TriggerRunStatus {
  return value === "created" || value === "skipped" || value === "failed" || value === "missed"
}

export function runRecordFromRow(row: TriggerRunRow): TriggerRunRecord {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    scheduledFor: row.scheduled_for,
    claimedAt: row.claimed_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    status: isRunStatus(row.status) ? row.status : "failed",
    focusId: row.focus_id,
    skipReason: row.skip_reason,
    error: row.error,
    manual: row.manual !== 0,
  }
}

export function emptyUsage(): TriggerUsage {
  return { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
}

export function triggerViewOf(record: TriggerRecord, usage?: TriggerUsage): TriggerView & { effectiveTimezone: string; timezoneInherited: boolean } {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    expr: record.expr,
    timezone: record.effectiveTimezone,
    effectiveTimezone: record.effectiveTimezone,
    timezoneInherited: record.timezone === null || record.timezone === "",
    enabled: record.enabled,
    template: record.template,
    overlap: record.overlap,
    catchUp: record.catchUp,
    graceMs: record.graceMs,
    maxRunsPerDay: record.maxRunsPerDay,
    notifyFailures: record.notifyFailures,
    nextRunAt: record.nextRunAt,
    lastRunAt: record.lastRunAt,
    lastStatus: record.lastStatus,
    lastError: record.lastError,
    failureStreak: record.failureStreak,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    usage: usage ?? emptyUsage(),
  }
}

export function clipTriggerError(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value)
  const single = text.replace(/\s+/gu, " ").trim()
  if (Array.from(single).length <= TRIGGER_ERROR_MAX) return single
  return `${Array.from(single).slice(0, TRIGGER_ERROR_MAX - 1).join("")}…`
}

export function computeInitialNextRunAt(kind: TriggerKind, expr: string, timezone: string, nowMs: number): string | null {
  const parsed = parseTriggerSchedule(kind, expr, timezone)
  if (!parsed.ok) return null
  if (kind === "once") {
    const instant = parseOnceInstant(parsed.expr, timezone)
    return instant === undefined ? null : new Date(instant).toISOString()
  }
  const next = nextRepeatingMs(kind, parsed.expr, timezone, nowMs)
  return next === undefined ? null : new Date(next).toISOString()
}

function nextRepeatingMs(kind: TriggerKind, expr: string, timezone: string, afterMs: number): number | undefined {
  const parsed = parseTriggerSchedule(kind, expr, timezone)
  if (!parsed.ok) return undefined
  if (kind === "once") {
    const instant = parseOnceInstant(parsed.expr, timezone)
    return instant !== undefined && instant > afterMs ? instant : undefined
  }
  const next = parseNextFrom(kind, parsed.expr, timezone, afterMs)
  return next
}

function parseNextFrom(kind: TriggerKind, expr: string, timezone: string, afterMs: number): number | undefined {
  return nextTriggerRunAt(kind, expr, timezone, afterMs)
}

export function localDayRange(nowMs: number, timezone: string): { startMs: number; endMs: number; dayKey: string } {
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" })
  const parts = formatter.formatToParts(new Date(nowMs))
  const year = Number(parts.find((part) => part.type === "year")?.value ?? "1970")
  const month = Number(parts.find((part) => part.type === "month")?.value ?? "1")
  const day = Number(parts.find((part) => part.type === "day")?.value ?? "1")
  const dayKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  const startMs = localMidnightMs(year, month, day, timezone)
  const nextDate = new Date(Date.UTC(year, month - 1, day) + 86_400_000)
  const endMs = localMidnightMs(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate(), timezone)
  return { startMs, endMs: Math.max(startMs + 60_000, endMs), dayKey }
}

function localMidnightMs(year: number, month: number, day: number, timezone: string): number {
  const stamp = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T00:00:00`
  const instant = parseOnceInstant(stamp, timezone)
  return instant ?? Date.UTC(year, month - 1, day)
}

export function triggerRowScheduleView(record: TriggerRecord): { kind: TriggerKind; expr: string; timezone: string } {
  return { kind: record.kind, expr: record.expr, timezone: record.effectiveTimezone }
}

export function sanitizeActorText(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "unknown"
}
