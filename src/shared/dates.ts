const zoneDayFormatters = new Map<string, Intl.DateTimeFormat | null>()

const zonePartsFormatters = new Map<string, Intl.DateTimeFormat | null>()

const OFFSET_ZONE = /^[+-]\d{2}(:?\d{2}){0,2}$/

function zoneName(timeZone: string | undefined): string {
  if (typeof timeZone !== "string") return ""
  const zone = timeZone.trim()
  return OFFSET_ZONE.test(zone) ? "" : zone
}

function dayFormatter(timeZone: string): Intl.DateTimeFormat | undefined {
  const cached = zoneDayFormatters.get(timeZone)
  if (cached !== undefined) return cached ?? undefined
  let created: Intl.DateTimeFormat | null = null
  try {
    created = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
  } catch {
    created = null
  }
  zoneDayFormatters.set(timeZone, created)
  return created ?? undefined
}

function partsFormatter(timeZone: string): Intl.DateTimeFormat | undefined {
  const cached = zonePartsFormatters.get(timeZone)
  if (cached !== undefined) return cached ?? undefined
  let created: Intl.DateTimeFormat | null = null
  try {
    created = new Intl.DateTimeFormat("en-CA", {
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
  zonePartsFormatters.set(timeZone, created)
  return created ?? undefined
}

function machineDateKey(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, "0")
  const day = String(at.getDate()).padStart(2, "0")
  return `${at.getFullYear()}-${month}-${day}`
}

export function dateKey(at: Date, timeZone?: string): string {
  const zone = zoneName(timeZone)
  if (zone === "") return machineDateKey(at)
  const formatter = dayFormatter(zone)
  return formatter === undefined ? machineDateKey(at) : formatter.format(at)
}

export function shiftDateKey(key: string, offset: number): string {
  const [year, month, day] = key.split("-").map((part) => Number.parseInt(part, 10))
  const at = new Date(Date.UTC(year, month - 1, day + offset))
  if (!Number.isFinite(at.getTime())) return key
  const shiftedMonth = String(at.getUTCMonth() + 1).padStart(2, "0")
  const shiftedDay = String(at.getUTCDate()).padStart(2, "0")
  return `${at.getUTCFullYear()}-${shiftedMonth}-${shiftedDay}`
}

export function dateKeyRange(now: Date, days: number, timeZone?: string): string[] {
  const today = dateKey(now, timeZone)
  const keys: string[] = []
  for (let offset = days - 1; offset >= 0; offset -= 1) keys.push(shiftDateKey(today, -offset))
  return keys
}

function zoneWallMs(at: Date, timeZone: string): number | undefined {
  const formatter = partsFormatter(timeZone)
  if (formatter === undefined) return undefined
  const parts = formatter.formatToParts(at)
  const read = (type: string): number => {
    const part = parts.find((entry) => entry.type === type)
    return part === undefined ? 0 : Number.parseInt(part.value, 10)
  }
  return Date.UTC(read("year"), read("month") - 1, read("day"), read("hour"), read("minute"), read("second"))
}

export function dayStartInstant(key: string, timeZone?: string): Date {
  const zone = zoneName(timeZone)
  const [year, month, day] = key.split("-").map((part) => Number.parseInt(part, 10))
  if (zone === "") return new Date(year, month - 1, day)
  const wall = Date.UTC(year, month - 1, day)
  let instant = wall
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const base = Math.floor(instant / 1000) * 1000
    const seen = zoneWallMs(new Date(base), zone)
    if (seen === undefined) return new Date(year, month - 1, day)
    const next = wall - (seen - base)
    if (next === instant) break
    instant = next
  }
  return new Date(instant)
}
