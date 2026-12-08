export type DurationStyle = "spaced" | "scaled"

const SECOND = 1_000
const MINUTE = 60_000
const HOUR_IN_SECONDS = 3_600

const pad2 = (value: number): string => String(value).padStart(2, "0")

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function spacedDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0
  if (total < MINUTE) return `${(total / SECOND).toFixed(1)}s`
  const seconds = Math.floor(total / SECOND)
  if (seconds < HOUR_IN_SECONDS) return `${Math.floor(seconds / 60)}m ${pad2(seconds % 60)}s`
  const minutes = Math.floor(seconds / 60)
  return `${Math.floor(minutes / 60)}h ${pad2(minutes % 60)}m`
}

function scaledDuration(ms: number): string {
  const abs = Math.abs(ms)
  if (abs >= MINUTE) return `${roundTo(ms / MINUTE, 1)}m`
  if (abs >= SECOND) return `${roundTo(ms / SECOND, 1)}s`
  return `${Math.round(ms)}ms`
}

export function formatDuration(ms: number, style: DurationStyle = "spaced"): string {
  return style === "scaled" ? scaledDuration(ms) : spacedDuration(ms)
}
