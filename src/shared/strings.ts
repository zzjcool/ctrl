export function clipChars(text: string, max: number): string {
  const limit = Math.max(0, Math.floor(max))
  const points = Array.from(text)
  return points.length <= limit ? text : points.slice(0, limit).join("")
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function clip(text: string, max = 500): string {
  const flat = text.trim()
  return flat.length <= max ? flat : flat.slice(0, max)
}

export { oneLine } from "../kernel/text.ts"

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  return undefined
}

export function clampLimit(value: unknown, fallback: number, max: number): number {
  const parsed = finiteNumber(value)
  if (parsed === undefined) return fallback
  return Math.max(1, Math.min(Math.trunc(parsed), max))
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

type StampParts = [number, number, number, number, number, number]

function stampParts(date: Date, utc: boolean): StampParts {
  if (utc) {
    return [
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
    ]
  }
  return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()]
}

export function utcStamp(date: Date): string {
  const [year, month, day, hour, minute, second] = stampParts(date, true)
  return `${year}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}Z`
}

export function localStamp(date: Date): string {
  const [year, month, day, hour, minute, second] = stampParts(date, false)
  return `${year}${pad2(month)}${pad2(day)}-${pad2(hour)}${pad2(minute)}${pad2(second)}`
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text", "thinking"] as const

export function reasoningTextOf(value: unknown): string {
  if (!isRecord(value)) return ""
  for (const field of REASONING_FIELDS) {
    const text = value[field]
    if (typeof text === "string" && text !== "") return text
  }
  return ""
}
