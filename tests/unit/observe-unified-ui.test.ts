import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { documentHandlersOf, element, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

process.env.TZ = "Asia/Shanghai"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const html = readFileSync(path.join(webDir, "index.html"), "utf8")
const hostSource = readFileSync(path.join(webDir, "observe-host.js"), "utf8")
const costSource = readFileSync(path.join(webDir, "observe-cost-chart.js"), "utf8")
const storeSource = readFileSync(path.join(webDir, "store.js"), "utf8")

const app = await loadApp()
const range = (await import(new URL("../../src/web/public/observe-range.js", import.meta.url).href)) as Record<string, any>
const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
const cost = (await import(new URL("../../src/web/public/observe-cost-chart.js", import.meta.url).href)) as Record<string, any>

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function isElement(value: unknown): value is FakeElement {
  return Boolean(value) && typeof value === "object" && typeof (value as FakeElement).className === "string"
}

function flat(value: unknown): string {
  if (!isElement(value)) return ""
  const parts = [typeof value.textContent === "string" ? value.textContent : ""]
  for (const child of Array.isArray(value.children) ? value.children : []) parts.push(flat(child))
  return parts.filter((part) => part !== "").join(" ").trim()
}

function textOf(id: string): string {
  return flat(node(id))
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve()
}

function rangeOf(requestPath: string): string {
  return new URL(requestPath, "http://127.0.0.1").searchParams.get("range") ?? ""
}

function click(button: FakeElement): void {
  for (const handler of (button.handlers.get("click") ?? []) as Array<(event: unknown) => void>) handler({ target: button })
}

function snapshotPayload(): Record<string, unknown> {
  return {
    generatedAt: "2026-05-04T12:00:00.000Z",
    days: 7,
    verdict: { level: "ok", items: [] },
    latency: null,
    memory: null,
    queue: null,
    anomalies: null,
    cost: {
      today: { calls: 1, promptTokens: 1000, completionTokens: 500, cachedTokens: 100, ms: 100 },
      yesterday: null,
      avg7d: null,
      days: [
        { date: "2026-01-01", calls: 1, promptTokens: 1000, completionTokens: 500, cachedTokens: 100 },
        { date: "2026-01-02", calls: 2, promptTokens: 2000, completionTokens: 800, cachedTokens: 200 },
      ],
      byKind: [{ kind: "wake", calls: 2, promptTokens: 2000, completionTokens: 800, cachedTokens: 200, ms: 200, cacheHitRate: 0.1 }],
      notes: ["snapshot note"],
    },
  }
}

function hostLivePayload(): Record<string, unknown> {
  return {
    generatedAt: "2026-05-04T12:30:00.000Z",
    sample: {
      at: "2026-05-04T12:30:00.000Z",
      cpu: { percent: 12.5, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 2_048, txBytesPerSec: 1_024 },
    },
    today: { focus: { done: 99, dropped: 9, active: 9 }, workers: { total: 99, running: 9, succeeded: 90, failed: 0, timeout: 0, killed: 0 } },
  }
}

function metricsFixture(key: string): Record<string, unknown> {
  const five = key === "5m"
  const quarter = key === "15m"
  const start = Date.parse(five ? "2026-05-04T11:51:00.000Z" : quarter ? "2026-05-04T11:45:00.000Z" : "2026-05-04T06:00:00.000Z")
  const step = five ? 60_000 : quarter ? 15_000 : 3_600_000
  const count = five ? 3 : 4
  const buckets: Array<Record<string, unknown>> = []
  const cpu: number[] = []
  const used: number[] = []
  const total: number[] = []
  const rx: number[] = []
  const tx: number[] = []
  for (let index = 0; index < count; index += 1) {
    const ts = start + (index + 1) * step
    buckets.push({ ts, at: new Date(ts).toISOString(), label: five ? `11:5${index + 1}` : quarter ? `11:45:${String((index + 1) * 15).padStart(2, "0")}` : `${8 + index}:00` })
    cpu.push(five ? 40 + index * 10 : quarter ? 30 + index * 5 : 10 + index * 5)
    used.push(2 * 1024 ** 3 + index * 1024 ** 3)
    total.push(8 * 1024 ** 3)
    rx.push(five ? 8000 + index * 1000 : quarter ? 3000 + index * 500 : 2000 + index * 1000)
    tx.push(five ? 4000 : 1000)
  }
  const defs: Array<[string, string, string, number[]]> = [
    ["host.cpu.percent", "CPU", "%", cpu],
    ["host.memory.percent", "内存", "%", used.map((value, index) => (value / (total[index] ?? 1)) * 100)],
    ["host.memory.used_bytes", "内存已用", "B", used],
    ["host.memory.total_bytes", "内存总量", "B", total],
    ["host.network.rx_bytes_per_sec", "网络收", "B/s", rx],
    ["host.network.tx_bytes_per_sec", "网络发", "B/s", tx],
    ["host.process.rss_bytes", "进程内存", "B", buckets.map(() => 256 * 1024 ** 2)],
  ]
  const series = defs.map(([seriesKey, label, unit, values]) => ({
    key: seriesKey,
    label,
    unit,
    dims: { source: "host" },
    points: buckets.map((bucket, index) => ({ ts: bucket.ts, value: values[index] ?? null })),
  }))
  const counts = five
    ? { date: "2026-05-04", timezone: "Asia/Shanghai", from: "", to: "", focus: { done: 3, dropped: 0, active: 1 }, workers: { total: 5, running: 1, succeeded: 4, failed: 0, timeout: 0, killed: 0 } }
    : quarter
      ? { date: "2026-05-04", timezone: "Asia/Shanghai", from: "", to: "", focus: { done: 5, dropped: 1, active: 2 }, workers: { total: 8, running: 1, succeeded: 7, failed: 0, timeout: 0, killed: 0 } }
      : { date: "2026-05-04", timezone: "Asia/Shanghai", from: "", to: "", focus: { done: 7, dropped: 2, active: 3 }, workers: { total: 12, running: 2, succeeded: 9, failed: 1, timeout: 0, killed: 0 } }
  return {
    generatedAt: "2026-05-04T12:30:00.000Z",
    range: key,
    timeZone: "Asia/Shanghai",
    bucket: five ? "1m" : quarter ? "15s" : "1h",
    bucketMs: step,
    from: new Date(start).toISOString(),
    to: new Date(start + (count + 1) * step).toISOString(),
    window: five || quarter
      ? { from: new Date(start + step).toISOString(), to: new Date(start + (count + 1) * step).toISOString() }
      : { from: new Date(start).toISOString(), to: new Date(start + count * step).toISOString() },
    buckets,
    series,
    counts,
  }
}

function costEntry(kind: string, calls: number, tokens: number, cached: number): Record<string, unknown> {
  return {
    kind,
    calls,
    promptTokens: tokens,
    completionTokens: Math.round(tokens / 2),
    cachedTokens: cached,
    tokens: Math.round(tokens * 1.5),
    trafficTokens: Math.round(tokens * 1.5),
    costUsd: calls * 0.01,
    ms: calls * 500,
    speedTps: calls * 100,
    ttftMs: 120,
    ttftSamples: calls,
  }
}

function costFixture(key: string): Record<string, unknown> {
  const five = key === "5m"
  const quarter = key === "15m"
  const start = Date.parse(five ? "2026-05-04T11:51:00.000Z" : quarter ? "2026-05-04T11:45:00.000Z" : "2026-05-04T06:00:00.000Z")
  const step = five ? 60_000 : quarter ? 15_000 : 3_600_000
  const calls = five ? [8, 9] : quarter ? [5, 6] : [2, 4, 6]
  const kinds = five
    ? [costEntry("worker", 8, 1000, 500), costEntry("scheduler", 9, 4000, 1000)]
    : [costEntry("wake", 5, 1000, 250), costEntry("turn", 7, 3000, 300)]
  const buckets = calls.map((amount, index) => {
    const ts = start + (index + 1) * step
    const entry = costEntry("", amount, amount * 1000, amount * 100)
    return {
      ...entry,
      ts,
      at: new Date(ts).toISOString(),
      label: five ? `11:5${index + 1}` : quarter ? `11:45:${String((index + 1) * 15).padStart(2, "0")}` : `${10 + index}:00`,
      kinds: [],
    }
  })
  const totalCalls = calls.reduce((sum, amount) => sum + amount, 0)
  return {
    generatedAt: "2026-05-04T12:30:00.000Z",
    range: key,
    bucket: five ? "1m" : quarter ? "15s" : "1h",
    bucketMs: step,
    from: new Date(start).toISOString(),
    to: new Date(start + (calls.length + 1) * step).toISOString(),
    timeZone: "Asia/Shanghai",
    breakdown: "none",
    pricing: { currency: "USD", unitTokens: 1_000_000, inputPerMillion: 0.15, outputPerMillion: 0.6, cachedPerMillion: 0.075, estimated: true },
    totals: costEntry("", totalCalls, totalCalls * 1000, totalCalls * 100),
    byKind: kinds,
    buckets,
    notes: ["cachedTokens 只在增量读取时上报"],
  }
}

function installResponder(): void {
  respondWith((call) => {
    if (call.path === "/api/v1/observe" || call.path.startsWith("/api/v1/observe?")) return reply(snapshotPayload())
    if (call.path === "/api/v1/host") return reply(hostLivePayload())
    if (call.path.startsWith("/api/v1/metrics/series")) {
      const series = metricsFixture(rangeOf(call.path))
      return reply(call.path.includes("host=1") ? { ...series, host: hostLivePayload() } : series)
    }
    if (call.path.startsWith("/api/v1/observe/cost")) return reply(costFixture(rangeOf(call.path)))
    return reply({}, 500)
  })
}

function assertOneTopRangeGroup(): void {
  const page = html.indexOf('data-work-page="observe"')
  const stack = html.indexOf('<div class="observe-stack">')
  const marker = html.indexOf('<div class="observe-page-range" id="observe-range" role="group" aria-label="观测时间范围"></div>')
  const hostCard = html.indexOf('<section class="ui-card observe-host-card" data-observe-module="host">')
  assert.ok(page > 0 && stack > page && marker > stack && marker < hostCard, "the single range group sits at the top of the observe stack before the host card")
  assert.equal((html.match(/id="observe-range"/g) ?? []).length, 1, "index.html declares the page range container once")
  assert.match(storeSource, /observeRange: document\.getElementById\("observe-range"\)/, "store.js registers the page range container")
  const buttons = node("observe-range").querySelectorAll(".observe-range-btn") as FakeElement[]
  assert.deepEqual(buttons.map((button) => button.textContent), ["5 分", "15 分", "1 小时", "今日", "7 天", "30 天"])
  assert.deepEqual(buttons.map((button) => button.getAttribute("title")), ["近 5 分钟", "近 15 分钟", "近 1 小时", "今日", "近 7 天", "近 30 天"])
  assert.equal(node("observe-host-machine").querySelectorAll(".observe-range-btn").length, 0, "the host card renders no internal range row")
  assert.equal(node("observe-cost-chart").querySelectorAll(".observe-range-btn").length, 0, "the cost card renders no internal range row")
  assert.doesNotMatch(hostSource, /buildHostRange|observe-range-btn|host\/history/, "observe-host.js keeps no internal range or legacy history row")
  assert.doesNotMatch(costSource, /observe-cost-ranges|observe-range-btn/, "observe-cost-chart.js keeps no internal range row")
}

function assertNoEstimateWording(): void {
  const files = readdirSync(webDir).filter((name) => name === "index.html" || name.startsWith("observe"))
  for (const file of files) {
    const source = readFileSync(path.join(webDir, file), "utf8")
    assert.equal(source.includes("估算"), false, `${file} must not show estimate wording`)
  }
}

function assertFifteenMinuteContent(): void {
  const buttons = node("observe-range").querySelectorAll(".observe-range-btn") as FakeElement[]
  assert.equal(range.OBSERVE_DEFAULT_RANGE, "15m")
  assert.deepEqual(range.OBSERVE_RANGES.map((entry: { key: string }) => entry.key), ["5m", "15m", "1h", "today", "7d", "30d"])
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "true", "false", "false", "false", "false"], "15m is pressed by default")
  assert.equal(host.hostTrend.range, "15m", "the host charts open on 15m")
  assert.equal(cost.costChartView.range, "15m", "the cost chart opens on 15m")
  const hostCanvas = node("observe-host-machine").querySelector(".observe-chart-canvas") as FakeElement
  assert.match(String(hostCanvas.getAttribute("aria-label")), /CPU · 近 15 分钟/, "the host chart title names 15 minutes")
  assert.equal(host.hostFrame(host.HOST_METRICS[0]).at.length, 4, "the 15m buckets stay on the line")
  assert.match(textOf("observe-host-today"), /近 15 分钟 Focus 解决 5/, "15m counts come from the metrics series")
  assert.match(textOf("observe-host-today"), /近 15 分钟 Worker 派单 8/, "15m worker counts come from the metrics series")
  assert.match(textOf("observe-host-today"), /成功 7 · 失败 0 · 超时 0 · 在跑 1/, "15m outcomes follow the metrics counts")
  assert.doesNotMatch(textOf("observe-host-today"), /99/, "the live host count snapshot does not override the ranged metrics counts")
  const costCanvas = node("observe-cost-chart").querySelector(".observe-chart-canvas") as FakeElement
  assert.match(String(costCanvas.getAttribute("aria-label")), /Token · 近 15 分钟/, "the cost chart title names 15 minutes")
  assert.match(flat(node("observe-chart")), /11:45/, "the cost trend uses the 15m range buckets")
  assert.match(flat(node("observe-kinds")), /唤醒 wake/, "the cost trend kinds use the 15m range by kind")
  assert.doesNotMatch(textOf("observe-cost-chart"), /估算/, "the cost status line carries no estimate wording")
}

function assertTodayContent(): void {
  const buttons = node("observe-range").querySelectorAll(".observe-range-btn") as FakeElement[]
  assert.deepEqual(range.OBSERVE_RANGES.map((entry: { key: string }) => entry.key), ["5m", "15m", "1h", "today", "7d", "30d"])
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "false", "false", "true", "false", "false"], "today is pressed by default")
  assert.equal(host.hostTrend.range, "today", "the host charts open on today")
  assert.equal(cost.costChartView.range, "today", "the cost chart opens on today")
  const hostCanvas = node("observe-host-machine").querySelector(".observe-chart-canvas") as FakeElement
  assert.match(String(hostCanvas.getAttribute("aria-label")), /CPU · 今日/, "the host chart title names today")
  assert.deepEqual(host.hostFrame(host.HOST_METRICS[0]).window, { from: Date.parse("2026-05-04T06:00:00.000Z"), to: Date.parse("2026-05-04T10:00:00.000Z") }, "today keeps the payload's fixed x domain instead of stretching to the live sample")
  assert.match(textOf("observe-host-today"), /今日 Focus 解决 7/, "today counts come from the metrics series")
  assert.match(textOf("observe-host-today"), /今日 Worker 派单 12/, "today worker counts come from the metrics series")
  assert.doesNotMatch(textOf("observe-host-today"), /99/, "the live host count snapshot does not override the ranged metrics counts")
  const costCanvas = node("observe-cost-chart").querySelector(".observe-chart-canvas") as FakeElement
  assert.match(String(costCanvas.getAttribute("aria-label")), /Token · 今日/, "the cost chart title names today")
  assert.match(flat(node("observe-chart")), /12:00/, "the cost trend uses the today range buckets")
  assert.match(flat(node("observe-kinds")), /唤醒 wake/, "the cost trend kinds use the today range by kind")
  assert.doesNotMatch(textOf("observe-cost-chart"), /估算/, "the cost status line carries no estimate wording")
}

function assertFiveMinuteContent(): void {
  const buttons = node("observe-range").querySelectorAll(".observe-range-btn") as FakeElement[]
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["true", "false", "false", "false", "false", "false"], "5m is the only pressed range")
  assert.equal(host.hostTrend.range, "5m", "the host charts switched to 5m")
  assert.equal(cost.costChartView.range, "5m", "the cost chart switched to 5m")
  const hostCanvas = node("observe-host-machine").querySelector(".observe-chart-canvas") as FakeElement
  assert.match(String(hostCanvas.getAttribute("aria-label")), /CPU · 近 5 分钟/, "the host chart title names five minutes")
  assert.deepEqual(host.hostFrame(host.HOST_METRICS[0]).window, { from: Date.parse("2026-05-04T11:52:00.000Z"), to: Date.parse("2026-05-04T11:55:00.000Z") }, "the host axis keeps the server's bucket aligned window, not a live sample timestamp")
  assert.equal(host.hostFrame(host.HOST_METRICS[0]).at.length, 3, "the three server buckets stay on the line without a client side duplicate point")
  assert.match(textOf("observe-host-today"), /近 5 分钟 Focus 解决 3/, "the focus label and number follow the range")
  assert.match(textOf("observe-host-today"), /近 5 分钟 Worker 派单 5/, "the worker label and number follow the range")
  assert.match(textOf("observe-host-today"), /成功 4 · 失败 0 · 超时 0 · 在跑 1/, "the outcomes follow the ranged metrics counts")
  const costCanvas = node("observe-cost-chart").querySelector(".observe-chart-canvas") as FakeElement
  assert.match(String(costCanvas.getAttribute("aria-label")), /Token · 近 5 分钟/, "the cost chart title names five minutes")
  assert.match(String(costCanvas.getAttribute("aria-label")), /最高 14k/, "the cost chart data follows the 5m fixture")
  assert.match(flat(node("observe-chart")), /11:52/, "the cost trend uses the 5m range bucket labels")
  assert.match(flat(node("observe-kinds")), /子任务 worker/, "the cost trend kinds use the 5m byKind fixture")
  assert.match(flat(node("observe-kinds")), /命中 50\.0%/, "byKind cache hit rate is computed from tokens")
  assert.doesNotMatch(flat(node("observe-chart")), /2026-01-02/, "the snapshot fallback days are replaced by the series buckets")
}

function rangeRequests(): string[] {
  return requests.map((call) => call.path)
}

test("the observe page has one top range group, six options and no estimate wording", () => {
  assertOneTopRangeGroup()
  assertNoEstimateWording()
  assert.equal(range.observeRangeOf("unknown").key, "15m", "an unknown key falls back to 15m")
  assert.equal(host.HOST_DEFAULT_RANGE, "15m")
  assert.equal(host.HOST_RANGES, range.OBSERVE_RANGES, "host reuses the unified range table")
  assert.equal(cost.COST_DEFAULT_RANGE, "15m")
  assert.equal(cost.COST_RANGES, range.OBSERVE_RANGES, "cost reuses the unified range table")
})

test("the observe page opens on the last 15 minutes of host metrics, counts, cost series and cost trend", async () => {
  installResponder()
  resetRequests()
  app.startObserve()
  assert.equal(rangeRequests().filter((item) => item === "/api/v1/observe" || item.startsWith("/api/v1/observe?")).length, 0, "the observe snapshot waits for the host first screen")
  tick(300)
  await settle()
  assertFifteenMinuteContent()
  const paths = rangeRequests()
  const hostSeries = paths.filter((item) => item.startsWith("/api/v1/metrics/series") && item.includes("range=15m") && item.includes("series=host"))
  assert.equal(hostSeries.length, 1, "opening the page asks one combined host request")
  assert.ok(hostSeries[0].includes("host=1"), "the host request opts into the live sample and today counts")
  assert.ok(paths.some((item) => item.startsWith("/api/v1/observe/cost") && item.includes("range=15m") && item.includes("breakdown=none")), "opening the page asks the cost series for 15m")
  app.stopObserve()
})

test("hiding the page pauses observe polling and coming back refreshes once", async () => {
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  doc.visibilityState = "visible"
  installResponder()
  resetRequests()
  app.startObserve()
  tick(300)
  await settle()
  const reads = (): number => requests.filter((call) => call.path === "/api/v1/observe" || call.path.startsWith("/api/v1/observe?")).length
  const opened = reads()
  assert.equal(opened, 1, "the open page reads the full observe snapshot once")
  doc.visibilityState = "hidden"
  for (const handler of documentHandlersOf("visibilitychange")) handler()
  tick(90_000)
  await settle()
  assert.equal(reads(), opened, "a hidden tab asks no snapshot again")
  doc.visibilityState = "visible"
  for (const handler of documentHandlersOf("visibilitychange")) handler()
  await settle()
  assert.equal(reads(), opened + 1, "coming back refreshes the snapshot once")
  app.stopObserve()
})

test("clicking 5m and then today refreshes host curves, counts, cost chart and cost trend together", async () => {
  if (app.observeView.loaded !== true) {
    installResponder()
    app.startObserve()
    tick(300)
    await settle()
  }
  installResponder()
  resetRequests()
  const buttons = node("observe-range").querySelectorAll(".observe-range-btn") as FakeElement[]
  click(buttons[0] as FakeElement)
  await settle()
  assertFiveMinuteContent()
  const fivePaths = rangeRequests()
  assert.ok(fivePaths.some((item) => item.startsWith("/api/v1/metrics/series") && item.includes("range=5m")), "the 5m click asks host metrics for 5m")
  assert.ok(fivePaths.some((item) => item.startsWith("/api/v1/observe/cost") && item.includes("range=5m") && item.includes("breakdown=none")), "the 5m click asks cost series for 5m")
  resetRequests()
  click(buttons[3] as FakeElement)
  await settle()
  assertTodayContent()
  const todayPaths = rangeRequests()
  assert.ok(todayPaths.some((item) => item.startsWith("/api/v1/metrics/series") && item.includes("range=today")), "the today click asks host metrics for today")
  assert.ok(todayPaths.some((item) => item.startsWith("/api/v1/observe/cost") && item.includes("range=today")), "the today click asks cost series for today")
  app.stopObserve()
})

test("a failed cost series keeps the observe snapshot cost trend as the fallback", async () => {
  respondWith((call) => {
    if (call.path === "/api/v1/observe" || call.path.startsWith("/api/v1/observe?")) return reply(snapshotPayload())
    if (call.path === "/api/v1/host") return reply(hostLivePayload())
    if (call.path.startsWith("/api/v1/metrics/series")) {
      const series = metricsFixture(rangeOf(call.path))
      return reply(call.path.includes("host=1") ? { ...series, host: hostLivePayload() } : series)
    }
    return reply({ error: "cost is down" }, 500)
  })
  const buttons = node("observe-range").querySelectorAll(".observe-range-btn") as FakeElement[]
  const target = host.hostTrend.range === "5m" ? buttons[3] : buttons[0]
  click(target as FakeElement)
  await settle()
  assert.equal(cost.costChartView.data, null, "the failed cost request leaves no series data behind")
  assert.equal(cost.costChartView.error, true, "the cost chart marks the failure")
  const trend = flat(node("observe-chart"))
  assert.match(trend, /2026-01-02/, "the snapshot days remain when the series request fails")
  assert.match(flat(node("observe-kinds")), /唤醒 wake/, "the snapshot byKind remains when the series request fails")
  app.stopObserve()
})
