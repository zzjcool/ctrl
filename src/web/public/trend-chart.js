import { t, onLocaleChange } from "./i18n.js"
import { numberOf } from "./time-format.js"
import { DASH, bytesText, stampText } from "./format.js"

let CHART_TREND_EMPTY = t("charts.no-samples")
onLocaleChange(() => { CHART_TREND_EMPTY = t("charts.no-samples") })
let CHART_TREND_THIN = t("charts.only-one-data-point-a-line-needs-at-least-tw")
onLocaleChange(() => { CHART_TREND_THIN = t("charts.only-one-data-point-a-line-needs-at-least-tw") })
const CHART_TREND_DOT = 2
const CHART_TREND_WIDTH = 1.5
const CHART_TREND_SNAP = 4
const CHART_TREND_CURVE = "monotone"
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

function trendSpecOf(frame, _width, p, options) {
  const tick = trendTick(frame.kind)
  const window = trendWindow(frame)
  const lines = frame.lines.map((line, index) => ({
    label: line.name,
    data: frame.at.map((at, position) => ({ x: timeMs(at), y: numberOf(line.values[position]) })),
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
    : frame.lines.map((line) => {
        const values = line.values.map((value) => numberOf(value))
        return values.length === 0 ? null : values[values.length - 1]
      })
  const read = frame.lines.map((line) => line.values.map((value) => numberOf(value)))
  const empty = read.every((values) => values.every((value) => value === null))
  const thin = !empty && read.every((values) => values.filter((value) => value !== null).length < 2)
  for (const line of lines) {
    line.pointBackgroundColor = line.pointBorderColor = line.borderColor
    line.pointHoverBackgroundColor = line.pointHoverBorderColor = line.borderColor
  }
  const now = latest.map((value) => (value === null ? DASH : tick(value))).join(" · ")
  const label = empty ? t("charts.line-chart-0-1", [frame.title, CHART_TREND_EMPTY]) : thin ? t("charts.line-chart-0-latest-1-2", [frame.title, now, CHART_TREND_THIN]) : t("charts.line-chart-0-last-1", [frame.title, now])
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
        x: {
          type: "time",
          display: false,
          ...(window === null ? {} : { min: window.from, max: window.to }),
          time: { tooltipFormat: "yyyy-MM-dd HH:mm:ss" },
        },
        y: trendAxis(p, tick, frame),
      },
    },
  }
}

export { CHART_TREND_EMPTY, CHART_TREND_THIN, CHART_TREND_DOT, CHART_TREND_WIDTH, CHART_TREND_SNAP, percentTick, rateTick, trendLegendOf, trendSpecOf }
