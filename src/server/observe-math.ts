export const HIT_RATE_CEILING = 1

export function count(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Math.max(0, Number.parseInt(value.trim(), 10))
  }
  return 0
}

export function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function ratioOrNull(part: number, total: number, digits = 4): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return null
  return roundTo(part / total, digits)
}

export function clampHitRate(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return roundTo(Math.min(raw, HIT_RATE_CEILING), 4)
}

export function localDate(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, "0")
  const day = String(at.getDate()).padStart(2, "0")
  return `${at.getFullYear()}-${month}-${day}`
}

export function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString() : null
}

export function compactCount(value: number): string {
  if (!Number.isFinite(value)) return "—"
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${roundTo(value / 1e9, 1)}B`
  if (abs >= 1e6) return `${roundTo(value / 1e6, 1)}M`
  if (abs >= 1e3) return `${roundTo(value / 1e3, 1)}k`
  return String(Math.round(value))
}

export function msText(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—"
  const abs = Math.abs(value)
  if (abs >= 60_000) return `${roundTo(value / 60_000, 1)}m`
  if (abs >= 1_000) return `${roundTo(value / 1_000, 1)}s`
  return `${Math.round(value)}ms`
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
