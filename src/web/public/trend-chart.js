import { numberOf } from "./time-format.js"
import { DASH, bytesText, stampText } from "./format.js"

const CHART_TREND_EMPTY = "没有采样"
const CHART_TREND_THIN = "只有一个采样点，曲线要两个点才成形"
const CHART_TREND_DOT = 2
const CHART_TREND_WIDTH = 1.5
const CHART_TREND_SNAP = 4
const CHART_TREND_CURVE = "monotone"
const CHART_TREND_BUDGET = 1 / 3
const CHART_TREND_FLOOR = 64
const CHART_TREND_TICKS = 6

function percentTick(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  return `${Number.isInteger(amount) ? amount : amount.toFixed(1)}%`
}

function rateTick(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : `${bytesText(amount)}/s`
}

function bytesTick(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : bytesText(amount)
}

function trendTick(kind) {
  if (kind === "bytes") return rateTick
  return kind === "size" ? bytesTick : percentTick
}

function timeMs(at) {
  const ms = Date.parse(String(at ?? ""))
  return Number.isFinite(ms) ? ms : null
}

function trendWindow(frame) {
  const from = numberOf(frame.window?.from)
  const to = numberOf(frame.window?.to)
  if (from !== null && to !== null && to > from) return { from, to }
  const stamps = frame.at.map(timeMs).filter((ms) => ms !== null)
  const end = stamps.length === 0 ? null : stamps[stamps.length - 1]
  return end === null ? null : { from: Math.min(stamps[0], end - 1), to: end }
}

function trendNearest(item, _index, items) {
  const caret = Number(item?.chart?.tooltip?._eventPosition?.x)
  const distance = (entry) => Math.abs(Number(entry?.element?.x) - caret)
  return Number.isFinite(caret) && distance(item) <= Math.min(...items.map(distance)) + 0.001
}

function trendColor(p, count, index) {
  return count === 1 ? p.barStrong : p.series[index % p.series.length]
}

function trendBudget(width) {
  const safe = numberOf(width)
  if (safe === null || safe <= 0) return 0
  return Math.max(CHART_TREND_FLOOR, Math.round(safe * CHART_TREND_BUDGET))
}

function traceSpan(points, spanMs) {
  const given = numberOf(spanMs)
  if (given !== null && given > 0) return given
  let first = null
  let last = null
  for (const point of points) {
    if (point === null || point === undefined || point.x === null || !Number.isFinite(point.x)) continue
    if (first === null || point.x < first) first = point.x
    if (last === null || point.x > last) last = point.x
  }
  return first === null || last === null || !(last > first) ? 0 : last - first
}

function reduceTrace(points, budget, spanMs, originMs) {
  if (budget <= 0 || points.length <= budget) return points
  const span = traceSpan(points, spanMs)
  if (!(span > 0)) return points
  let origin = originMs === null || originMs === undefined ? Number.NaN : Number(originMs)
  if (!Number.isFinite(origin)) {
    for (const point of points) {
      if (point === null || point === undefined || !Number.isFinite(point.x)) continue
      if (!Number.isFinite(origin) || point.x < origin) origin = point.x
    }
  }
  if (!Number.isFinite(origin)) return points
  const bucketMs = span / budget
  const out = []
  let bucket = null
  let first = null
  for (const point of points) {
    if (point === null || point === undefined || point.x === null || point.y === null || !Number.isFinite(point.x)) {
      if (first !== null) out.push(first)
      bucket = null
      first = null
      out.push(point)
      continue
    }
    const key = Math.floor((point.x - origin) / bucketMs)
    if (bucket === null) {
      bucket = key
      first = point
      continue
    }
    if (key !== bucket) {
      out.push(first)
      bucket = key
      first = point
    }
  }
  if (first !== null) out.push(first)
  const last = points[points.length - 1]
  if (last !== null && last !== undefined && last.x !== null && last.y !== null) {
    const tail = out[out.length - 1]
    if (tail === undefined || tail.x !== last.x) out.push(last)
  }
  return out
}

function trendAxis(p, tick, frame) {
  const floor = Number.isFinite(frame.min) ? frame.min : undefined
  const ceiling = Number.isFinite(frame.max) ? frame.max : undefined
  const step = Number.isFinite(frame.step) ? frame.step : undefined
  return {
    display: true,
    grid: { color: p.grid, drawTicks: false },
    border: { display: false },
    ticks: {
      color: p.axis,
      callback: tick,
      autoSkip: false,
      maxTicksLimit: CHART_TREND_TICKS,
      ...(step === undefined ? {} : { stepSize: step }),
    },
    ...(floor === undefined ? {} : { min: floor }),
    ...(ceiling === undefined ? {} : { max: ceiling }),
  }
}

function trendLegendOf(lines, p) {
  if (lines.length < 2) return []
  return lines.map((line, index) => ({ name: line.name, shape: "rule", color: trendColor(p, lines.length, index) }))
}

function trendSpecOf(frame, width, p, options) {
  const tick = trendTick(frame.kind)
  const window = trendWindow(frame)
  const budget = trendBudget(width)
  const spanMs = window === null ? null : window.to - window.from
  const read = frame.lines.map((line) => line.values.map((value) => numberOf(value)))
  const lines = frame.lines.map((line, index) => ({
    label: line.name,
    data: reduceTrace(read[index].map((value, position) => ({ x: timeMs(frame.at[position]), y: value })), budget, spanMs, window === null ? null : window.from),
    borderColor: trendColor(p, frame.lines.length, index),
    borderWidth: CHART_TREND_WIDTH,
    borderCapStyle: "round",
    borderJoinStyle: "round",
    cubicInterpolationMode: CHART_TREND_CURVE,
    pointRadius: 0,
    pointHoverRadius: CHART_TREND_DOT,
    pointHoverBorderWidth: 0,
    pointHitRadius: CHART_TREND_SNAP,
    spanGaps: false,
    fill: false,
  }))
  const latest = Array.isArray(frame.latest)
    ? frame.latest.map((value) => numberOf(value))
    : read.map((values) => (values.length === 0 ? null : values[values.length - 1]))
  const empty = read.every((values) => values.every((value) => value === null))
  const thin = !empty && read.every((values) => values.filter((value) => value !== null).length < 2)
  for (const line of lines) {
    line.pointBackgroundColor = line.pointBorderColor = line.borderColor
    line.pointHoverBackgroundColor = line.pointHoverBorderColor = line.borderColor
  }
  const now = latest.map((value) => (value === null ? DASH : tick(value))).join(" · ")
  const label = empty ? `折线图：${frame.title}，${CHART_TREND_EMPTY}` : thin ? `折线图：${frame.title}，最近 ${now}，${CHART_TREND_THIN}` : `折线图：${frame.title}，最近 ${now}`
  return {
    type: "line",
    size: "flat",
    label,
    empty,
    thin,
    legend: trendLegendOf(frame.lines, p),
    data: { datasets: lines },
    options: {
      ...options(p, {
        title: (items) => (items.length === 0 ? "" : stampText(items[0].parsed.x)),
        label: (item) => {
          const value = numberOf(item.parsed.y)
          return value === null ? `${item.dataset.label} ${DASH}` : `${item.dataset.label} ${tick(value)}`
        },
      }, trendNearest),
      interaction: { mode: "x", intersect: false },
      scales: {
        x: { type: "linear", display: false, ...(window === null ? {} : { min: window.from, max: window.to }) },
        y: trendAxis(p, tick, frame),
      },
    },
  }
}

export {
  CHART_TREND_EMPTY,
  CHART_TREND_THIN,
  CHART_TREND_DOT,
  CHART_TREND_WIDTH,
  CHART_TREND_SNAP,
  CHART_TREND_CURVE,
  CHART_TREND_BUDGET,
  CHART_TREND_FLOOR,
  CHART_TREND_TICKS,
  percentTick,
  rateTick,
  bytesTick,
  trendTick,
  timeMs,
  trendWindow,
  trendNearest,
  trendColor,
  trendBudget,
  traceSpan,
  reduceTrace,
  trendAxis,
  trendLegendOf,
  trendSpecOf,
}
