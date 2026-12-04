import { numberOf, toDate, absoluteTime, timeAgo, formatDuration } from "./time-format.js"

const DASH = "—"
const THOUSANDS = /\B(?=(\d{3})+(?!\d))/gu
const BYTE_UNITS = [
  ["GB", 1024 ** 3],
  ["MB", 1024 ** 2],
  ["KB", 1024],
]
const TICK_PERCENT = 62
const PERCENT = 100

function grouped(amount) {
  return String(Math.trunc(amount)).replace(THOUSANDS, ",")
}

function magnitude(amount, step) {
  return Math.abs(amount) >= step * 10 ? 0 : 1
}

function countText(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : grouped(amount)
}

function tokenText(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  const abs = Math.abs(amount)
  if (abs >= 1_000_000_000) return `${(amount / 1_000_000_000).toFixed(magnitude(amount, 1_000_000_000))}B`
  if (abs >= 1_000_000) return `${(amount / 1_000_000).toFixed(magnitude(amount, 1_000_000))}M`
  if (abs >= 1_000) return `${(amount / 1_000).toFixed(magnitude(amount, 1_000))}k`
  return grouped(amount)
}

function bytesText(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  for (const [unit, size] of BYTE_UNITS) {
    if (Math.abs(amount) >= size) return `${(amount / size).toFixed(1)}${unit}`
  }
  return `${Math.round(amount)}B`
}

function millisText(value) {
  const amount = numberOf(value)
  if (amount === null || amount < 0) return DASH
  return formatDuration(amount)
}

function ratioText(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  const percent = amount * PERCENT
  const held = percent > PERCENT ? PERCENT : percent < 0 ? 0 : percent
  return `${held.toFixed(1)}%`
}

function stampText(value) {
  const date = toDate(value)
  if (date === null) return DASH
  const text = absoluteTime(date)
  return text === "" ? DASH : text
}

function epochText(value) {
  const ms = numberOf(value)
  return ms === null ? DASH : stampText(ms)
}

function agoText(value) {
  if (value === null || value === undefined || value === "") return DASH
  const text = timeAgo(value)
  return text === "" ? DASH : text
}

function shareOf(part, whole) {
  const left = numberOf(part)
  const right = numberOf(whole)
  if (left === null || right === null || right <= 0) return null
  const ratio = left / right
  return ratio < 0 ? 0 : ratio > 1 ? 1 : ratio
}

function sharePercent(part, whole) {
  const ratio = shareOf(part, whole)
  return ratio === null ? 0 : Math.round(ratio * PERCENT * 10) / 10
}

function tickPercent(value, threshold) {
  const amount = numberOf(value)
  const limit = numberOf(threshold)
  if (amount === null || amount <= 0) return 0
  if (limit === null || limit <= 0) return PERCENT
  const percent = (amount / limit) * TICK_PERCENT
  return percent > PERCENT ? PERCENT : Math.round(percent * 10) / 10
}

function spanPercent(value, peak) {
  return sharePercent(value, peak)
}

const FORMATTERS = {
  integer: countText,
  tokens: tokenText,
  bytes: bytesText,
  ms: millisText,
  ratio: ratioText,
}

function formatMetric(value, kind) {
  const format = FORMATTERS[kind] ?? countText
  return format(value)
}

function metricKindOf(metric) {
  const text = String(metric ?? "")
  if (text.endsWith("Rate")) return "ratio"
  if (text.endsWith("Ms")) return "ms"
  return "integer"
}

function metricPairText(value, threshold, kind) {
  return `${formatMetric(value, kind)} / ${formatMetric(threshold, kind)}`
}

export {
  DASH,
  TICK_PERCENT,
  grouped,
  countText,
  tokenText,
  bytesText,
  millisText,
  ratioText,
  stampText,
  epochText,
  agoText,
  shareOf,
  sharePercent,
  spanPercent,
  tickPercent,
  formatMetric,
  metricKindOf,
  metricPairText,
}
