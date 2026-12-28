import { attachNumeric } from "./status-digits.js"

export const MACHINE_METRICS_POLL_MS = 1000
export const MACHINE_METRICS_BACKOFF_MAX_MS = 8000
export const MACHINE_METRICS_UNAVAILABLE = "—"

export function metricBackoffMs(failures) {
  const count = Number.isFinite(failures) ? Math.floor(failures) : 0
  if (count <= 0) return 0
  return Math.min(MACHINE_METRICS_BACKOFF_MAX_MS, MACHINE_METRICS_POLL_MS * 2 ** Math.min(count, 3))
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value)
}

function boundedNumber(value, min, max) {
  if (!finiteNumber(value)) return null
  return Math.min(max, Math.max(min, value))
}

function textOrNull(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null
}

export function normalizeMachineMetrics(raw) {
  const value = raw !== null && typeof raw === "object" ? raw : {}
  const cpuPercent = boundedNumber(value.cpuPercent, 0, 100)
  const memUsedBytes = boundedNumber(value.memUsedBytes, 0, Number.MAX_SAFE_INTEGER)
  const memTotalBytes = boundedNumber(value.memTotalBytes, 0, Number.MAX_SAFE_INTEGER)
  const memPercent = boundedNumber(value.memPercent, 0, 100)
  const netRxBps = boundedNumber(value.netRxBps, 0, Number.MAX_SAFE_INTEGER)
  const netTxBps = boundedNumber(value.netTxBps, 0, Number.MAX_SAFE_INTEGER)
  const available = value.available === true
  return {
    available,
    sampledAt: textOrNull(value.sampledAt),
    cpuPercent,
    memUsedBytes,
    memTotalBytes,
    memPercent,
    netRxBps,
    netTxBps,
    error: textOrNull(value.error),
  }
}

export function unavailableMachineMetrics(error = "UNAVAILABLE") {
  return normalizeMachineMetrics({ available: false, error })
}

export function formatMetricPercent(value) {
  if (!finiteNumber(value)) return MACHINE_METRICS_UNAVAILABLE
  const clamped = Math.min(100, Math.max(0, value))
  return `${Math.round(clamped)}%`
}

export function formatMetricRate(bytesPerSec) {
  if (!finiteNumber(bytesPerSec) || bytesPerSec < 0) return MACHINE_METRICS_UNAVAILABLE
  if (bytesPerSec < 1024) {
    const bytes = Math.round(bytesPerSec)
    if (bytes < 1024) return `${bytes} B/s`
  }
  const kilobytes = bytesPerSec / 1024
  if (kilobytes < 999.5) return `${Math.round(kilobytes)} KB/s`
  return `${Math.round(bytesPerSec / (1024 * 1024))} MB/s`
}

export function formatMetricBytes(bytes) {
  if (!finiteNumber(bytes) || bytes < 0) return MACHINE_METRICS_UNAVAILABLE
  const gib = bytes / (1024 * 1024 * 1024)
  if (gib >= 1) return `${gib.toFixed(1)} GB`
  const mib = bytes / (1024 * 1024)
  if (mib >= 1) return `${Math.round(mib)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

export function machineMetricTexts(sample) {
  const parsed = sample === null || sample === undefined ? null : normalizeMachineMetrics(sample)
  const metrics = parsed && parsed.available ? parsed : null
  const cpu = formatMetricPercent(metrics ? metrics.cpuPercent : null)
  const mem = formatMetricPercent(metrics ? metrics.memPercent : null)
  const down = formatMetricRate(metrics ? metrics.netRxBps : null)
  const up = formatMetricRate(metrics ? metrics.netTxBps : null)
  let memDetail = mem
  if (metrics && metrics.memUsedBytes !== null && metrics.memTotalBytes !== null && metrics.memTotalBytes > 0) {
    memDetail = `${mem} · ${formatMetricBytes(metrics.memUsedBytes)}/${formatMetricBytes(metrics.memTotalBytes)}`
  }
  return { cpu, mem, down, up, memDetail }
}

export function createRollingMetricValue(kind) {
  if (typeof document === "undefined") return null
  const node = document.createElement("span")
  node.className = "machine-metric-value status-num"
  if (kind === "percent" || kind === "rate") node.dataset.metric = kind
  node.textContent = MACHINE_METRICS_UNAVAILABLE
  const controller = attachNumeric(node, { accessible: true })
  let current = MACHINE_METRICS_UNAVAILABLE
  return {
    node,
    update(text, ariaLabel) {
      const next = typeof text === "string" && text !== "" ? text : MACHINE_METRICS_UNAVAILABLE
      if (next !== current) {
        current = next
        if (controller) controller.update(next)
        else node.textContent = next
      }
      const label = typeof ariaLabel === "string" && ariaLabel !== "" ? ariaLabel : next
      if (typeof node.setAttribute === "function") node.setAttribute("aria-label", label)
    },
    disconnect() {
      if (controller) controller.disconnect()
    },
  }
}
