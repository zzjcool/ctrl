export const SCHEDULE_MINUTE_MS = 60_000

export const SCHEDULE_DAY_MS = 24 * 60 * 60 * 1000

export const SCHEDULE_ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
}

export const SCHEDULE_SEARCH_DAYS = 366 * 8

export const SCHEDULE_MAX_INTERVAL_MS = 366 * SCHEDULE_DAY_MS

export interface CronSchedule {
  kind: "cron"
  minutes: number[]
  hours: number[]
  days: number[]
  months: number[]
  weekdays: number[]
  anyDays: boolean
  anyWeekdays: boolean
}

export interface IntervalSchedule {
  kind: "interval"
  everyMs: number
}

export type ScheduleSpec = CronSchedule | IntervalSchedule

export interface CronField {
  min: number
  max: number
}

export const CRON_FIELDS: CronField[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
]

const INTERVAL_PATTERN = /^every\s+(\d+)\s*(s|m|h|d)$/i

const INTERVAL_UNIT_MS: Record<string, number> = {
  s: 1000,
  m: SCHEDULE_MINUTE_MS,
  h: 60 * SCHEDULE_MINUTE_MS,
  d: SCHEDULE_DAY_MS,
}

const STEP_PATTERN = /^\*\/(\d+)$/

const RANGE_PATTERN = /^(\d+)-(\d+)(?:\/(\d+))?$/

export function parseCronField(raw: string, field: CronField): number[] | undefined {
  const parts = raw.split(",")
  const out: number[] = []
  for (const part of parts) {
    const values = parseCronPart(part.trim(), field)
    if (values === undefined) return undefined
    for (const value of values) {
      if (!out.includes(value)) out.push(value)
    }
  }
  if (out.length === 0) return undefined
  return out.sort((a, b) => a - b)
}

function parseCronPart(raw: string, field: CronField): number[] | undefined {
  if (raw === "") return undefined
  if (raw === "*") return rangeOf(field.min, field.max)
  const step = STEP_PATTERN.exec(raw)
  if (step !== null) {
    const size = Number(step[1])
    if (size <= 0) return undefined
    return rangeOf(field.min, field.max).filter((value) => (value - field.min) % size === 0)
  }
  const span = RANGE_PATTERN.exec(raw)
  if (span !== null) {
    const from = Number(span[1])
    const to = Number(span[2])
    const size = span[3] === undefined ? 1 : Number(span[3])
    if (size <= 0 || from > to) return undefined
    if (from < field.min || to > field.max) return undefined
    return rangeOf(from, to).filter((value) => (value - from) % size === 0)
  }
  if (!/^\d+$/.test(raw)) return undefined
  const value = Number(raw)
  if (value < field.min || value > field.max) return undefined
  return [value]
}

function rangeOf(from: number, to: number): number[] {
  const out: number[] = []
  for (let value = from; value <= to; value += 1) out.push(value)
  return out
}

export function parseInterval(raw: string): IntervalSchedule | undefined {
  const match = INTERVAL_PATTERN.exec(raw.trim())
  if (match === null) return undefined
  const amount = Number(match[1])
  const unit = (match[2] ?? "").toLowerCase()
  const everyMs = amount * (INTERVAL_UNIT_MS[unit] ?? 0)
  if (!Number.isFinite(everyMs) || everyMs < 1000 || everyMs > SCHEDULE_MAX_INTERVAL_MS) return undefined
  return { kind: "interval", everyMs }
}

export function parseCron(raw: string): CronSchedule | undefined {
  const text = SCHEDULE_ALIASES[raw.trim().toLowerCase()] ?? raw.trim()
  const parts = text.split(/\s+/).filter((part) => part !== "")
  if (parts.length !== 5) return undefined
  const parsed: number[][] = []
  for (let index = 0; index < parts.length; index += 1) {
    const values = parseCronField(parts[index] as string, CRON_FIELDS[index] as CronField)
    if (values === undefined) return undefined
    parsed.push(values)
  }
  const weekdays = [...new Set(parsed[4].map((value) => (value === 7 ? 0 : value)))].sort((a, b) => a - b)
  return {
    kind: "cron",
    minutes: parsed[0],
    hours: parsed[1],
    days: parsed[2],
    months: parsed[3],
    weekdays,
    anyDays: (parts[2] as string) === "*",
    anyWeekdays: (parts[4] as string) === "*",
  }
}

export function parseSchedule(raw: unknown): ScheduleSpec | undefined {
  if (typeof raw !== "string") return undefined
  const text = raw.trim()
  if (text === "") return undefined
  if (INTERVAL_PATTERN.test(text)) return parseInterval(text)
  return parseCron(text)
}

export function isValidSchedule(raw: unknown): boolean {
  return parseSchedule(raw) !== undefined
}

function cronDayMatches(spec: CronSchedule, day: Date): boolean {
  if (!spec.months.includes(day.getUTCMonth() + 1)) return false
  const dom = spec.days.includes(day.getUTCDate())
  const dow = spec.weekdays.includes(day.getUTCDay())
  if (spec.anyDays && spec.anyWeekdays) return true
  if (spec.anyDays) return dow
  if (spec.anyWeekdays) return dom
  return dom || dow
}

function nextCronAt(spec: CronSchedule, afterMs: number): number | undefined {
  const startOfMinute = Math.floor(afterMs / SCHEDULE_MINUTE_MS) * SCHEDULE_MINUTE_MS
  const floor = startOfMinute + SCHEDULE_MINUTE_MS
  const midnight = Math.floor(floor / SCHEDULE_DAY_MS) * SCHEDULE_DAY_MS
  for (let offset = 0; offset <= SCHEDULE_SEARCH_DAYS; offset += 1) {
    const dayStart = midnight + offset * SCHEDULE_DAY_MS
    const day = new Date(dayStart)
    if (!cronDayMatches(spec, day)) continue
    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const at = dayStart + hour * 60 * SCHEDULE_MINUTE_MS + minute * SCHEDULE_MINUTE_MS
        if (at >= floor) return at
      }
    }
  }
  return undefined
}

export function nextScheduleAt(spec: ScheduleSpec | string, afterMs: number = Date.now()): number | undefined {
  const parsed = typeof spec === "string" ? parseSchedule(spec) : spec
  if (parsed === undefined) return undefined
  if (!Number.isFinite(afterMs)) return undefined
  if (parsed.kind === "interval") return afterMs + parsed.everyMs
  return nextCronAt(parsed, afterMs)
}
