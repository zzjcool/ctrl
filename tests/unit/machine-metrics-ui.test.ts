import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  MACHINE_METRICS_BACKOFF_MAX_MS,
  MACHINE_METRICS_POLL_MS,
  formatMetricBytes,
  formatMetricPercent,
  formatMetricRate,
  machineMetricTexts,
  metricBackoffMs,
  normalizeMachineMetrics,
  unavailableMachineMetrics,
} from "../../src/web/public/machine-metrics.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
function publicText(name: string): string {
  return readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
}

test("metric polling is one second and failure backoff grows to a bounded ceiling", () => {
  assert.equal(MACHINE_METRICS_POLL_MS, 1000)
  assert.equal(MACHINE_METRICS_BACKOFF_MAX_MS, 8000)
  assert.equal(metricBackoffMs(0), 0)
  assert.equal(metricBackoffMs(-2), 0)
  assert.equal(metricBackoffMs(1), 2000)
  assert.equal(metricBackoffMs(2), 4000)
  assert.equal(metricBackoffMs(3), 8000)
  assert.equal(metricBackoffMs(9), 8000)
  assert.equal(metricBackoffMs(Number.NaN), 0)
})

test("metric percent formatting stays bounded and unavailable values use an em dash", () => {
  assert.equal(formatMetricPercent(0), "0%")
  assert.equal(formatMetricPercent(23.4), "23%")
  assert.equal(formatMetricPercent(99.5), "100%")
  assert.equal(formatMetricPercent(150), "100%")
  assert.equal(formatMetricPercent(-5), "0%")
  for (const invalid of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(formatMetricPercent(invalid), "—")
  }
})

test("metric rate formatting adapts units from B/s through KB/s to MB/s", () => {
  assert.equal(formatMetricRate(0), "0 B/s")
  assert.equal(formatMetricRate(512.4), "512 B/s")
  assert.equal(formatMetricRate(1023), "1023 B/s")
  assert.equal(formatMetricRate(1024), "1 KB/s")
  assert.equal(formatMetricRate(1024 * 500), "500 KB/s")
  assert.equal(formatMetricRate(1024 * 999), "999 KB/s")
  assert.equal(formatMetricRate(1024 * 1000), "1 MB/s")
  assert.equal(formatMetricRate(1024 * 1024 * 12), "12 MB/s")
  for (const invalid of [null, undefined, -1, Number.NaN]) {
    assert.equal(formatMetricRate(invalid), "—")
  }
})

test("metric bytes formatting and payload normalization clamp bad values", () => {
  assert.equal(formatMetricBytes(0), "0 KB")
  assert.equal(formatMetricBytes(2 * 1024 * 1024), "2 MB")
  assert.equal(formatMetricBytes(1.5 * 1024 * 1024 * 1024), "1.5 GB")
  assert.equal(formatMetricBytes(-1), "—")
  const normalized = normalizeMachineMetrics({
    available: true,
    cpuPercent: 150,
    memPercent: -3,
    memUsedBytes: 100,
    memTotalBytes: 200,
    netRxBps: 2048,
    netTxBps: 0,
    sampledAt: "2026-01-01T00:00:00.000Z",
    error: "  ",
  })
  assert.equal(normalized.cpuPercent, 100)
  assert.equal(normalized.memPercent, 0)
  assert.equal(normalized.netRxBps, 2048)
  assert.equal(normalized.netTxBps, 0)
  assert.equal(normalized.error, null)
  assert.equal(unavailableMachineMetrics("OFFLINE").available, false)
  assert.equal(unavailableMachineMetrics("OFFLINE").error, "OFFLINE")
})

test("metric texts render rolling strings and ignore numbers on unavailable samples", () => {
  const texts = machineMetricTexts({
    available: true,
    cpuPercent: 23.4,
    memPercent: 45.6,
    memUsedBytes: 60 * 1024,
    memTotalBytes: 100 * 1024,
    netRxBps: 1024 * 1024 * 2,
    netTxBps: 1024 * 30,
  })
  assert.equal(texts.cpu, "23%")
  assert.equal(texts.mem, "46%")
  assert.equal(texts.memDetail, "46% · 60 KB/100 KB")
  assert.equal(texts.down, "2 MB/s")
  assert.equal(texts.up, "30 KB/s")
  const hidden = machineMetricTexts({ available: false, cpuPercent: 50, memPercent: 50, netRxBps: 100, netTxBps: 100 })
  assert.deepEqual({ cpu: hidden.cpu, mem: hidden.mem, down: hidden.down, up: hidden.up }, { cpu: "—", mem: "—", down: "—", up: "—" })
  const loading = machineMetricTexts(null)
  assert.equal(loading.cpu, "—")
  assert.equal(loading.down, "—")
})

test("machine cards reuse the status numeric rolling effect with fixed widths and reduced motion", () => {
  const metrics = publicText("machine-metrics.js")
  const cards = publicText("machines.js")
  const css = publicText("machine-metrics.css")
  const status = publicText("status-digits.js")
  assert.match(metrics, /import \{ attachNumeric \} from "\.\/status-digits\.js"/)
  assert.match(metrics, /export const MACHINE_METRICS_POLL_MS = 1000/)
  assert.match(metrics, /export function metricBackoffMs\(failures\)/)
  assert.match(cards, /metricGroup\("cpu", "machines\.cpu", "percent"\)/)
  assert.match(cards, /metricGroup\("down", "machines\.net-down", "rate"\)/)
  assert.match(cards, /machinesPanelVisible/)
  assert.match(cards, /visibilitychange/)
  assert.match(cards, /MACHINE_METRICS_POLL_MS/)
  assert.match(cards, /metricInflight\.has\(machine\.id\)/)
  assert.match(cards, /metricBackoffMs\(failures\)/)
  assert.match(cards, /dataset\.metricsStale = "true"/)
  assert.match(css, /data-metrics-stale="true"/)
  assert.match(css, /\.machine-metric-value\[data-metric="percent"\]\s*\{[^}]*width:\s*calc\(4ch\)/)
  assert.match(css, /\.machine-metric-value\[data-metric="rate"\]\s*\{[^}]*width:\s*calc\(8ch \+ 4px\)/)
  assert.match(css, /\.machine-metric-value \.num-part \.num-cell\.is-rolling\s*\{[^}]*mask-image:\s*linear-gradient\(to bottom, transparent 0%, currentColor 30%, currentColor 70%, transparent 100%\)/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.machine-metric-value \.num-part \.num-cell\.is-rolling\s*\{[^}]*-webkit-mask-image:\s*none[\s\S]*?mask-image:\s*none/)
  assert.match(status, /text\.endsWith\("%"\)/)
})

test("machine detail audit keeps full data behind a default three-row collapse toggle", () => {
  const detail = publicText("machines-detail.js")
  assert.match(detail, /const AUDIT_DEFAULT_VISIBLE = 3/)
  assert.match(detail, /audit\.items\.slice\(0, AUDIT_DEFAULT_VISIBLE\)/)
  assert.match(detail, /machineAuditPath\(id, limit, offset\)/)
  assert.match(detail, /params\.set\("offset"/)
  assert.match(detail, /toggle\.setAttribute\("aria-controls", "machine-audit-list"\)/)
  assert.match(detail, /toggle\.setAttribute\("aria-expanded", expanded \? "true" : "false"\)/)
  assert.match(detail, /createVirtualList\(\{[\s\S]*?threshold: AUDIT_VIRTUAL_THRESHOLD/)
  assert.match(detail, /t\("machines\.show-all-audit-0", \[audit\.total\]\)/)
  assert.match(detail, /t\("machines\.collapse-audit"\)/)
  assert.match(detail, /restoreAuditFocus/)
})
