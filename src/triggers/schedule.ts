import type {
  CronTriggerSchedule,
  EveryTriggerSchedule,
  OnceTriggerSchedule,
  TriggerKind,
  TriggerSchedule,
  TriggerScheduleParseResult,
} from "./types.ts"

const SECOND_MS = 1_000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const MAX_EVERY_MS = 366 * DAY_MS
const CRON_SEARCH_DAYS = 366 * 8
const DST_SAMPLE_MS = 36 * HOUR_MS

const CRON_ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
}

const CRON_FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
]

const INTERVAL_PATTERN = /^every\s+(\d+)\s*(s|m|h|d)$/i
const STEP_PATTERN = /^\*\/(\d+)$/
const RANGE_PATTERN = /^(\d+)-(\d+)(?:\/(\d+))?$/
const ONCE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i

const INTERVAL_UNIT_MS: Record<string, number> = {
  s: SECOND_MS,
  m: MINUTE_MS,
  h: HOUR_MS,
  d: DAY_MS,
}

const validityZoneCache = new Map<string, boolean>()

const formatterCache = new Map<string, Intl.DateTimeFormat | null>()

function validZone(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const zone = value.trim()
  return isValidTimeZone(zone) ? zone : undefined
}

export function isValidTimeZone(value: string): boolean {
  if (typeof value !== "string") return false
  const zone = value.trim()
  if (zone === "") return false
  const cached = validityZoneCache.get(zone)
  if (cached !== undefined) return cached
  let valid = true
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
  } catch {
    valid = false
  }
  validityZoneCache.set(zone, valid)
  return valid
}

function machineTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof zone === "string" && zone.trim() !== "") return zone
  } catch {
    return "UTC"
  }
  return "UTC"
}

export function resolveTimeZone(triggerTz: string | null | undefined, globalTz: string): string {
  const trigger = validZone(triggerTz)
  if (trigger !== undefined) return trigger
  const global = validZone(globalTz)
  if (global !== undefined) return global
  return machineTimeZone()
}

function partsFormatter(timeZone: string): Intl.DateTimeFormat | undefined {
  const cached = formatterCache.get(timeZone)
  if (cached !== undefined) return cached ?? undefined
  let created: Intl.DateTimeFormat | null = null
  try {
    created = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
  } catch {
    created = null
  }
  formatterCache.set(timeZone, created)
  return created ?? undefined
}

function readPart(parts: Intl.DateTimeFormatPart[], type: string): number {
  for (const part of parts) {
    if (part.type === type) return Number.parseInt(part.value, 10)
  }
  return 0
}

function localPartsAt(timeZone: string, instantMs: number): number[] | undefined {
  const formatter = partsFormatter(timeZone)
  if (formatter === undefined) return undefined
  const parts = formatter.formatToParts(new Date(instantMs))
  const hourRaw = readPart(parts, "hour")
  const hour = hourRaw === 24 ? 0 : hourRaw
  return [
    readPart(parts, "year"),
    readPart(parts, "month"),
    readPart(parts, "day"),
    hour,
    readPart(parts, "minute"),
    readPart(parts, "second"),
  ]
}

function utcMs(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  return date.getTime()
}

function localWallMsAt(timeZone: string, instantSecMs: number): number | undefined {
  const parts = localPartsAt(timeZone, instantSecMs)
  if (parts === undefined) return undefined
  return utcMs(parts[0], parts[1], parts[2], parts[3], parts[4], parts[5])
}

function zoneOffsetMs(timeZone: string, instantSecMs: number): number | undefined {
  const wall = localWallMsAt(timeZone, instantSecMs)
  return wall === undefined ? undefined : wall - instantSecMs
}

function collectOffsets(timeZone: string, wallSec: number): number[] | undefined {
  const offsets = new Set<number>()
  for (const delta of [-DST_SAMPLE_MS, 0, DST_SAMPLE_MS]) {
    const offset = zoneOffsetMs(timeZone, wallSec + delta)
    if (offset === undefined) return undefined
    offsets.add(offset)
  }
  return [...offsets].sort((a, b) => a - b)
}

function gapTransitionMs(timeZone: string, times: number[]): number | undefined {
  const lowStart = times[0]
  const highStart = times[times.length - 1]
  if (lowStart === undefined || highStart === undefined || highStart <= lowStart) return undefined
  const startOffset = zoneOffsetMs(timeZone, lowStart)
  if (startOffset === undefined) return undefined
  let low = lowStart
  let high = highStart
  while (high - low > SECOND_MS) {
    const step = Math.floor((high - low) / (2 * SECOND_MS)) * SECOND_MS
    const mid = low + Math.max(SECOND_MS, step)
    const offset = zoneOffsetMs(timeZone, mid)
    if (offset === undefined) return undefined
    if (offset === startOffset) low = mid
    else high = mid
  }
  return high
}

function resolveLocalWallMs(timeZone: string, wallMs: number): number | undefined {
  const wallSec = Math.floor(wallMs / SECOND_MS) * SECOND_MS
  const extra = wallMs - wallSec
  const offsets = collectOffsets(timeZone, wallSec)
  if (offsets === undefined || offsets.length === 0) return undefined
  const exact: number[] = []
  for (const offset of offsets) {
    const candidate = wallSec - offset
    if (zoneOffsetMs(timeZone, candidate) === offset) exact.push(candidate)
  }
  if (exact.length > 0) return Math.min(...exact) + extra
  const times = offsets.map((offset) => wallSec - offset).sort((a, b) => a - b)
  const transition = gapTransitionMs(timeZone, times)
  return transition === undefined ? undefined : transition + extra
}

function rangeOf(from: number, to: number): number[] {
  const out: number[] = []
  for (let value = from; value <= to; value += 1) out.push(value)
  return out
}

function parseCronPart(raw: string, field: { min: number; max: number }): number[] | undefined {
  if (raw === "") return undefined
  if (raw === "*") return rangeOf(field.min, field.max)
  const stepMatch = STEP_PATTERN.exec(raw)
  if (stepMatch !== null) {
    const size = Number(stepMatch[1])
    if (!Number.isSafeInteger(size) || size <= 0) return undefined
    return rangeOf(field.min, field.max).filter((value) => (value - field.min) % size === 0)
  }
  const rangeMatch = RANGE_PATTERN.exec(raw)
  if (rangeMatch !== null) {
    const from = Number(rangeMatch[1])
    const to = Number(rangeMatch[2])
    const size = rangeMatch[3] === undefined ? 1 : Number(rangeMatch[3])
    if (!Number.isSafeInteger(size) || size <= 0 || from > to) return undefined
    if (from < field.min || to > field.max) return undefined
    return rangeOf(from, to).filter((value) => (value - from) % size === 0)
  }
  if (!/^\d+$/.test(raw)) return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < field.min || value > field.max) return undefined
  return [value]
}

function parseCronField(raw: string, field: { min: number; max: number }): number[] | undefined {
  if (raw === "") return undefined
  const out = new Set<number>()
  for (const part of raw.split(",")) {
    const values = parseCronPart(part.trim(), field)
    if (values === undefined) return undefined
    for (const value of values) out.add(value)
  }
  if (out.size === 0) return undefined
  return [...out].sort((a, b) => a - b)
}

function buildCronSpec(parts: string[]): CronTriggerSchedule | undefined {
  const parsed: number[][] = []
  for (let index = 0; index < 5; index += 1) {
    const values = parseCronField(parts[index] ?? "", CRON_FIELDS[index] ?? { min: 0, max: 0 })
    if (values === undefined) return undefined
    parsed.push(values)
  }
  const weekdays = [...new Set((parsed[4] ?? []).map((value) => (value === 7 ? 0 : value)))].sort((a, b) => a - b)
  return {
    kind: "cron",
    minutes: parsed[0] ?? [],
    hours: parsed[1] ?? [],
    days: parsed[2] ?? [],
    months: parsed[3] ?? [],
    weekdays,
    anyDays: parts[2] === "*",
    anyWeekdays: parts[4] === "*",
  }
}

function parseCron(raw: string): { spec: CronTriggerSchedule; expr: string } | undefined {
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  const alias = CRON_ALIASES[lower]
  if (alias !== undefined) {
    const spec = buildCronSpec(alias.split(" "))
    return spec === undefined ? undefined : { spec, expr: lower }
  }
  const parts = trimmed.split(/\s+/).filter((part) => part !== "")
  if (parts.length !== 5) return undefined
  const spec = buildCronSpec(parts)
  return spec === undefined ? undefined : { spec, expr: parts.join(" ") }
}

function parseEvery(raw: string): { spec: EveryTriggerSchedule; expr: string } | undefined {
  const match = INTERVAL_PATTERN.exec(raw.trim())
  if (match === null) return undefined
  const amount = Number(match[1])
  const unit = (match[2] ?? "").toLowerCase()
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined
  const everyMs = amount * (INTERVAL_UNIT_MS[unit] ?? 0)
  if (!Number.isFinite(everyMs) || everyMs < SECOND_MS || everyMs > MAX_EVERY_MS) return undefined
  return { spec: { kind: "every", everyMs }, expr: `every ${amount}${unit}` }
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30
  return 31
}

function parseOffsetMs(raw: string): number | undefined {
  if (raw === "Z" || raw === "z") return 0
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(raw)
  if (match === null) return undefined
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) return undefined
  const total = (hours * 60 + minutes) * MINUTE_MS
  return match[1] === "+" ? total : -total
}

function parseOnceWall(raw: string): { wallMs: number; offsetMs?: number } | undefined {
  const match = ONCE_PATTERN.exec(raw.trim())
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  const millis = match[7] === undefined ? 0 : Number(match[7].padEnd(3, "0"))
  if (year < 1 || year > 9999 || month < 1 || month > 12) return undefined
  if (day < 1 || day > daysInMonth(year, month)) return undefined
  if (hour > 23 || minute > 59 || second > 59) return undefined
  const wallMs = utcMs(year, month, day, hour, minute, second, millis)
  const zoneRaw = match[8]
  if (zoneRaw === undefined) return { wallMs }
  const offsetMs = parseOffsetMs(zoneRaw)
  if (offsetMs === undefined) return undefined
  return { wallMs, offsetMs }
}

export function parseOnceInstant(expr: string, timeZone: string): number | undefined {
  if (typeof expr !== "string") return undefined
  const zone = validZone(timeZone)
  if (zone === undefined) return undefined
  const info = parseOnceWall(expr)
  if (info === undefined) return undefined
  if (info.offsetMs !== undefined) {
    const instant = info.wallMs - info.offsetMs
    return Number.isFinite(instant) ? instant : undefined
  }
  return resolveLocalWallMs(zone, info.wallMs)
}

function parseOnce(raw: string, timeZone: string): { spec: OnceTriggerSchedule; expr: string } | undefined {
  const instant = parseOnceInstant(raw, timeZone)
  if (instant === undefined) return undefined
  return { spec: { kind: "once", atMs: instant }, expr: new Date(instant).toISOString() }
}

export function normalizeTriggerExpr(kind: TriggerKind, expr: string, timeZone = "UTC"): string | undefined {
  const parsed = parseTriggerSchedule(kind, expr, timeZone)
  return parsed.ok ? parsed.expr : undefined
}

export function parseTriggerSchedule(kind: TriggerKind, expr: string, timeZone: string): TriggerScheduleParseResult {
  if (kind !== "cron" && kind !== "every" && kind !== "once") {
    return { ok: false, error: `invalid trigger kind: ${String(kind)}` }
  }
  const zone = validZone(timeZone)
  if (zone === undefined) return { ok: false, error: `invalid timezone: ${String(timeZone)}` }
  if (typeof expr !== "string" || expr.trim() === "") {
    return { ok: false, error: `invalid ${kind} expression: empty` }
  }
  if (kind === "cron") {
    const parsed = parseCron(expr)
    if (parsed === undefined) return { ok: false, error: `invalid cron expression: ${expr.trim()}` }
    return { ok: true, spec: parsed.spec, expr: parsed.expr }
  }
  if (kind === "every") {
    const parsed = parseEvery(expr)
    if (parsed === undefined) {
      return { ok: false, error: `invalid every expression: ${expr.trim()} (expected every N s|m|h|d with 1s..366d)` }
    }
    return { ok: true, spec: parsed.spec, expr: parsed.expr }
  }
  const parsed = parseOnce(expr, zone)
  if (parsed === undefined) return { ok: false, error: `invalid once datetime: ${expr.trim()}` }
  return { ok: true, spec: parsed.spec, expr: parsed.expr }
}

function cronDateMatches(spec: CronTriggerSchedule, year: number, month: number, day: number): boolean {
  if (!spec.months.includes(month)) return false
  const dom = spec.days.includes(day)
  const dow = spec.weekdays.includes(new Date(utcMs(year, month, day)).getUTCDay())
  if (spec.anyDays && spec.anyWeekdays) return true
  if (spec.anyDays) return dow
  if (spec.anyWeekdays) return dom
  return dom || dow
}

function cronDayNext(
  spec: CronTriggerSchedule,
  timeZone: string,
  year: number,
  month: number,
  day: number,
  afterMs: number,
): number | undefined {
  for (const hour of spec.hours) {
    for (const minute of spec.minutes) {
      const instant = resolveLocalWallMs(timeZone, utcMs(year, month, day, hour, minute))
      if (instant !== undefined && instant > afterMs) return instant
    }
  }
  return undefined
}

function nextCronAfter(spec: CronTriggerSchedule, timeZone: string, afterMs: number): number | undefined {
  const local = localPartsAt(timeZone, afterMs)
  if (local === undefined) return undefined
  const baseDayMs = utcMs(local[0], local[1], local[2])
  for (let offset = 0; offset <= CRON_SEARCH_DAYS; offset += 1) {
    const date = new Date(baseDayMs + offset * DAY_MS)
    const year = date.getUTCFullYear()
    const month = date.getUTCMonth() + 1
    const day = date.getUTCDate()
    if (!cronDateMatches(spec, year, month, day)) continue
    const instant = cronDayNext(spec, timeZone, year, month, day, afterMs)
    if (instant !== undefined) return instant
  }
  return undefined
}

export function nextTriggerRunAt(
  kind: TriggerKind,
  expr: string,
  timeZone: string,
  afterMs: number,
): number | undefined {
  if (!Number.isFinite(afterMs)) return undefined
  const zone = validZone(timeZone)
  if (zone === undefined) return undefined
  if (typeof expr !== "string") return undefined
  if (kind === "cron") {
    const parsed = parseCron(expr)
    return parsed === undefined ? undefined : nextCronAfter(parsed.spec, zone, afterMs)
  }
  if (kind === "every") {
    const parsed = parseEvery(expr)
    if (parsed === undefined) return undefined
    const next = afterMs + parsed.spec.everyMs
    return Number.isFinite(next) ? next : undefined
  }
  if (kind === "once") {
    const instant = parseOnceInstant(expr, zone)
    return instant === undefined ? undefined : instant
  }
  return undefined
}

export function nextTriggerAfter(
  kind: TriggerKind,
  expr: string,
  timeZone: string,
  afterMs: number,
): number | undefined {
  return nextTriggerRunAt(kind, expr, timeZone, afterMs)
}

export function nextTriggerRuns(
  kind: TriggerKind,
  expr: string,
  timeZone: string,
  afterMs: number,
  count = 3,
): number[] {
  if (!Number.isFinite(afterMs) || !Number.isFinite(count) || count <= 0) return []
  const limit = Math.floor(count)
  if (limit < 1) return []
  if (kind === "once") {
    const instant = nextTriggerRunAt(kind, expr, timeZone, afterMs)
    return instant !== undefined && instant > afterMs ? [instant] : []
  }
  const runs: number[] = []
  let cursor = afterMs
  for (let index = 0; index < limit; index += 1) {
    const next = nextTriggerRunAt(kind, expr, timeZone, cursor)
    if (next === undefined || next <= cursor) break
    runs.push(next)
    cursor = next
  }
  return runs
}

export type { CronTriggerSchedule, EveryTriggerSchedule, OnceTriggerSchedule, TriggerKind, TriggerSchedule }
