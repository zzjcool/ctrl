const MIN_HEIGHT = 1
const DEFAULT_OVERSCAN = 6
const DEFAULT_ESTIMATE = 64

export function finite(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

export function buildLayout(heights, gap = 0) {
  const count = Array.isArray(heights) ? heights.length : 0
  const offsets = new Array(count + 1)
  offsets[0] = 0
  let total = 0
  for (let index = 0; index < count; index += 1) {
    offsets[index] = total
    total += Math.max(MIN_HEIGHT, finite(heights[index], MIN_HEIGHT))
    if (index < count - 1) total += Math.max(0, gap)
  }
  offsets[count] = total
  return { offsets, total }
}

export function indexAt(offsets, value, count) {
  if (value <= 0) return 0
  if (value >= offsets[count]) return Math.max(0, count - 1)
  let low = 0
  let high = count - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (offsets[middle] <= value) low = middle
    else high = middle - 1
  }
  return low
}

export function rangeFor(offsets, startPx, endPx) {
  const count = Array.isArray(offsets) ? offsets.length - 1 : 0
  if (count <= 0) return { start: 0, end: 0 }
  const total = offsets[count]
  if (endPx < 0 || startPx > total) return { start: 0, end: 0 }
  const start = indexAt(offsets, Math.max(0, startPx), count)
  const endIndex = indexAt(offsets, clamp(endPx, 0, total), count)
  return { start, end: Math.min(count, Math.max(start + 1, endIndex + 1)) }
}

export function resolveOverscan(overscan, info, count) {
  let before = DEFAULT_OVERSCAN
  let after = DEFAULT_OVERSCAN
  if (typeof overscan === "number" && Number.isFinite(overscan)) {
    before = Math.max(0, Math.floor(overscan))
    after = before
  } else if (typeof overscan === "function") {
    const result = overscan(info)
    if (typeof result === "number" && Number.isFinite(result)) {
      before = Math.max(0, Math.floor(result))
      after = before
    } else if (result && typeof result === "object") {
      before = Math.max(0, Math.floor(finite(result.before, 0)))
      after = Math.max(0, Math.floor(finite(result.after, before)))
    }
  }
  return { start: Math.max(0, info.start - before), end: Math.min(count, info.end + after) }
}

export { DEFAULT_OVERSCAN, DEFAULT_ESTIMATE }
