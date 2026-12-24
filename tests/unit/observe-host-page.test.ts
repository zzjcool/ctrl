import assert from "node:assert/strict"
import { test } from "node:test"
import { documentHandlersOf, element, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

process.env.TZ = "Asia/Shanghai"

const app = await loadApp()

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
  return parts
    .filter((part) => part !== "")
    .join(" ")
    .trim()
}

function textOf(id: string): string {
  return flat(node(id))
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

function hostPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: "2026-05-01T06:30:00.000Z",
    sample: {
      at: "2026-05-01T06:30:00.000Z",
      cpu: { percent: 12.5, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 2_048, txBytesPerSec: 1_024 },
    },
    today: { focus: { done: 7, dropped: 2, active: 3 }, workers: { total: 12, running: 2, succeeded: 9, failed: 1, timeout: 0, killed: 0 } },
    ...overrides,
  }
}

function seriesFromPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const sample = payload.sample as Record<string, unknown> | null | undefined
  const points = sample && typeof sample.at === "string" ? [sample as Record<string, unknown>] : []
  const series = hostSeries(points, "today")
  return { ...series, counts: payload.today ?? null }
}

async function paintHost(payload: Record<string, unknown>): Promise<void> {
  respondWith((call) => {
    if (call.path === "/api/v1/host") return reply(payload)
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(seriesFromPayload(payload))
    return reply({}, 500)
  })
  resetRequests()
  app.startHostLive()
  await settle()
}

test("the host card refreshes every second and turns missing readings into dashes", async () => {
  await paintHost(hostPayload())
  assert.match(String(node("observe-host-stamp").textContent), /^每 1 秒 · /, "the stamp names the one second cadence")
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "cpu is its number, its unit and the core count")
  assert.match(textOf("observe-host-machine"), /内存 25\.0% 2\.0 GB \/ 8\.0 GB/, "memory leads with its percent and keeps used over total beside it")
  assert.match(textOf("observe-host-machine"), /网络 2\.0 KB\/s 发 1\.0 KB\/s/, "the network is a rate with its unit, and the send rate beside it")
  assert.match(textOf("observe-host-today"), /近 15 分钟 Focus 解决 7/, "the default 15m done count is on the card")
  assert.match(textOf("observe-host-today"), /已放弃 2 · 进行中 3/, "dropped and active are stated apart")
  assert.match(textOf("observe-host-today"), /近 15 分钟 Worker 派单 12/, "the default 15m dispatch count is on the card")
  assert.match(textOf("observe-host-today"), /成功 9 · 失败 1 · 超时 0 · 在跑 2/, "the dispatch outcomes are stated apart")
  const first = textOf("observe-host-machine")

  const secondPayload = hostPayload({
    generatedAt: "2026-05-01T06:30:01.000Z",
    sample: {
      at: "2026-05-01T06:30:01.000Z",
      cpu: { percent: 33.3, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 4_096, txBytesPerSec: 1_024 },
    },
  })
  const firstSample = (hostPayload() as any).sample
  respondWith((call) => {
    if (call.path === "/api/v1/host") return reply(secondPayload)
    if (call.path.startsWith("/api/v1/metrics/series")) {
      const series = hostSeries([firstSample, (secondPayload as any).sample], "today")
      return reply({ ...series, counts: secondPayload.today })
    }
    return reply({}, 500)
  })
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, 2, "the timer asked again")
  assert.match(textOf("observe-host-machine"), /CPU 33\.3%/, "one tick later the number moved")
  assert.notEqual(textOf("observe-host-machine"), first, "the card is live, not a snapshot")

  respondWith((call) => (call.path === "/api/v1/host" ? reply({ generatedAt: "x", sample: null, today: null }) : reply({}, 500)))
  tick(app.HOST_POLL_MS)
  await settle()
  assert.match(textOf("observe-host-machine"), /CPU —/, "an unread cpu is a dash")
  assert.match(textOf("observe-host-today"), /近 15 分钟 Focus 解决 —/, "an unread count is a dash, never a zero")
  app.stopHostLive()
  tick(300_000)
  await settle()
  assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, 3, "closing the page stops the host poll")
})

test("opening the observe page keeps the live host card mounted instead of covering it with a skeleton", async () => {
  const saved = { loaded: app.observeView.loaded, error: app.observeView.error, data: app.observeView.data }
  app.observeView.loaded = false
  app.observeView.error = false
  app.observeView.data = null
  respondWith((call) => (call.path === "/api/v1/host" ? reply(hostPayload()) : reply({}, 500)))
  resetRequests()
  app.startObserve()
  const machine = node("observe-host-machine")
  assert.equal(machine.querySelectorAll(".observe-metric").length, 3, "the three cards are mounted while the observe snapshot is still loading")
  assert.equal(machine.querySelectorAll(".observe-chart-canvas").length, 3, "the live chart canvases stay mounted while loading")
  assert.equal(machine.querySelectorAll(".skeleton-lines").length, 0, "the loading skeleton never replaces the live card: a chart block that leaves the document loses its canvas and never comes back")
  await settle()
  assert.equal(machine.querySelectorAll(".observe-metric").length, 3, "and the same three cards are still there once the snapshot lands")
  assert.equal(machine.querySelectorAll(".observe-chart-canvas").length, 3, "and their canvases never left the document")
  app.stopObserve()
  app.observeView.loaded = saved.loaded
  app.observeView.error = saved.error
  app.observeView.data = saved.data
})

test("cpu, memory and the network are three stacked cards, each with its own reading and its own line", async () => {
  await paintHost(hostPayload())
  const metrics = node("observe-host-machine").querySelectorAll(".observe-metric") as FakeElement[]
  assert.equal(metrics.length, 3, "one card per metric")
  const heads = metrics.map((metric) => (metric.children[0] as FakeElement).children[0] as FakeElement)
  assert.deepEqual(heads.map((label) => label.textContent), ["CPU", "内存", "网络"], "in the order the readings read")
  const canvases = node("observe-host-machine").querySelectorAll(".observe-chart-canvas") as FakeElement[]
  assert.deepEqual(
    canvases.map((canvas) => canvas.getAttribute("aria-label")),
    [
      "折线图：CPU · 近 15 分钟，最近 12.5%，只有一个采样点，曲线要两个点才成形",
      "折线图：内存 · 近 15 分钟，最近 25%，只有一个采样点，曲线要两个点才成形",
      "折线图：网络 · 近 15 分钟，最近 2.0 KB/s · 1.0 KB/s，只有一个采样点，曲线要两个点才成形"
    ],
    "each line names its metric, its window, and the reading it ends on; the first reading is a dot and says why",
  )
  assert.deepEqual(metrics.map((metric) => metric.querySelector(".observe-chart")?.dataset.state), ["thin", "thin", "thin"], "one sample is a stated thin state, not a blank plot")
  assert.deepEqual(node("observe-host-machine").querySelectorAll(".observe-chart-note").map((note) => note.textContent), ["只有一个采样点，曲线要两个点才成形", "只有一个采样点，曲线要两个点才成形", "只有一个采样点，曲线要两个点才成形"])
  assert.equal(canvases.every((canvas) => canvas.getAttribute("role") === "img"), true, "one canvas is one image to a screen reader")
  assert.deepEqual(metrics[2].querySelectorAll(".observe-legend-item").map(flat), ["收", "发"], "the two network lines are named, and their numbers are already in the header row")
  assert.equal(metrics[0].querySelectorAll(".observe-legend-item").length, 0, "a single line needs no legend")
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "the number stays: the line gives the trend, the row gives the now")

  const secondPayload = hostPayload({
    generatedAt: "2026-05-01T06:30:01.000Z",
    sample: {
      at: "2026-05-01T06:30:01.000Z",
      cpu: { percent: 33.3, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 4_096, txBytesPerSec: 1_024 },
    },
  })
  const firstSample = (hostPayload() as any).sample
  respondWith((call) => {
    if (call.path === "/api/v1/host") return reply(secondPayload)
    if (call.path.startsWith("/api/v1/metrics/series")) {
      const series = hostSeries([firstSample, (secondPayload as any).sample], "today")
      return reply({ ...series, counts: secondPayload.today })
    }
    return reply({}, 500)
  })
  tick(app.HOST_POLL_MS)
  await settle()
  assert.match(String(canvases[0].getAttribute("aria-label")), /最近 33\.3%/, "the line follows the next sample")
  assert.match(String(canvases[2].getAttribute("aria-label")), /最近 4\.0 KB\/s/, "and so does the rate")
  assert.deepEqual(metrics.map((metric) => metric.querySelector(".observe-chart")?.dataset.state), [undefined, undefined, undefined], "two readings are a line, so the thin sentence leaves")
  assert.match(textOf("observe-host-machine"), /CPU 33\.3%/, "the number beside the line moved with it")
  assert.equal(node("observe-host-machine").querySelectorAll(".observe-chart-note").length, 0, "and its sentence is gone with it")

  respondWith((call) => {
    if (call.path === "/api/v1/host") return reply({ generatedAt: "x", sample: null, today: null })
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(hostSeries([], "today"))
    return reply({}, 500)
  })
  tick(app.HOST_POLL_MS)
  await settle()
  assert.deepEqual(metrics.map((metric) => metric.querySelector(".observe-chart")?.dataset.state), ["empty", "empty", "empty"], "a broken stream is an empty chart, never a line at zero")
  assert.deepEqual(node("observe-host-machine").querySelectorAll(".observe-chart-note").map((note) => note.textContent), ["没有采样", "没有采样", "没有采样"])
  assert.match(textOf("observe-host-machine"), /CPU —/, "and the reading above it is a dash")
  app.stopHostLive()
})

test("a day with no worker dispatch says so instead of listing zero outcomes", async () => {
  await paintHost(hostPayload({ today: { focus: { done: 4, dropped: 1, active: 1 }, workers: { total: 0, running: 0, succeeded: 0, failed: 0, timeout: 0, killed: 0 } } }))
  assert.match(textOf("observe-host-today"), /近 15 分钟 Worker 派单 0/, "the count is still shown")
  assert.match(textOf("observe-host-today"), /范围内无派单/, "and the note explains the empty window instead of listing zero outcomes")
  assert.doesNotMatch(textOf("observe-host-today"), /成功 0/, "no outcome breakdown when nothing was dispatched")
  app.stopHostLive()
})

test("the server series fills the ring, caps at the full hour and never duplicates a timestamp", async () => {
  const target = new URL("../../src/web/public/observe-host.js", import.meta.url).href
  const host = (await import(target)) as Record<string, any>
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const points = Array.from({ length: host.HOST_TREND_POINTS + 15 }, (_value, index) => ({
    at: new Date(base + index * 1_000).toISOString(),
    cpu: { percent: index, cores: 8 },
    memory: { usedBytes: null, totalBytes: 1_000, percent: null },
    network: { rxBytesPerSec: index * 2, txBytesPerSec: null },
  }))
  const payload = { ...hostSeries(points, "today"), bucketMs: 1_000 }
  respondWith((call) => {
    if (call.path === "/api/v1/host") return reply(livePayload())
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(payload)
    return reply({}, 500)
  })
  resetRequests()
  app.startHostLive()
  await settle()
  assert.equal(host.hostTrend.points.length, host.HOST_TREND_POINTS, "the ring holds one hour of seconds, not one more")
  assert.equal(host.hostTrend.points[0].cpu, 15, "the oldest fifteen samples left the window")
  assert.equal(host.hostTrend.points[host.HOST_TREND_POINTS - 1].cpu, host.HOST_TREND_POINTS + 14, "and the newest is the server's newest bucket")
  const held = host.hostTrend.points.map((point: { at: string }) => point.at)
  await host.loadHostSeries()
  assert.deepEqual(host.hostTrend.points.map((point: { at: string }) => point.at), held, "refreshing the same series never duplicates or reorders a timestamp")
  app.stopHostLive()
  host.hostTrend.points = []
})

test("the range control windows the hour by timestamp: the default 15m, then 5m, 1h and today", async () => {
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  host.hostTrend.points = []
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  assert.equal(host.HOST_DEFAULT_RANGE, "15m", "15m is what a fresh page shows")
  assert.deepEqual(host.HOST_RANGES.map((range: { label: string }) => range.label), ["5 分", "15 分", "1 小时", "今日", "7 天", "30 天"])
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const points = Array.from({ length: 3_600 }, (_value, index) => ({
    at: new Date(base + index * 1_000).toISOString(),
    cpu: index,
    memoryUsed: null,
    memoryTotal: 1_000,
    rx: index,
    tx: null,
  }))
  const five = host.hostWindowPoints(points, "5m")
  const fifteen = host.hostWindowPoints(points, "15m")
  const hour = host.hostWindowPoints(points, "1h")
  assert.equal(five.length, 300, "five minutes is the last 300 seconds")
  assert.equal(fifteen.length, 900, "fifteen minutes is the last 900 seconds")
  assert.equal(hour.length, 3_600, "the whole hour stays")
  assert.equal(five[0].cpu, 3_300, "the 5m window starts where the hour stops being recent")
  assert.equal(five[299].cpu, 3_599, "and ends on the newest point")
  assert.equal(fifteen[0].cpu, 2_700, "the 15m window starts 900 seconds back")
  assert.equal(hour[0].cpu, 0, "the hour keeps its oldest point")
  assert.equal(host.hostWindowPoints(points, "nope").length, 900, "an unknown key falls back to the default 15m window")
  assert.deepEqual(host.hostWindowPoints([...points.slice(-10), { at: null, cpu: null }], "5m").map((point: { at: string | null }) => point.at), [null], "a failed newest frame keeps its empty state")
  assert.deepEqual(host.hostWindowPoints(points.map(() => ({ at: null })), "5m").length, 1, "an untimed ring holds one failed frame")
  assert.deepEqual(host.hostWindowPoints([], "5m"), [], "no samples is no line")
})

test("a short history keeps the whole chosen range on the axis and draws only from the right", async () => {
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  host.hostTrend.points = Array.from({ length: 541 }, (_value, index) => ({ at: new Date(base + index * 1_000).toISOString(), cpu: index, memoryUsed: 1, memoryTotal: 1_000, rx: index, tx: null }))
  host.setHostRange("1h")
  const newest = base + 540_000
  assert.deepEqual(host.hostWindowBounds(host.hostTrend.points, "1h"), { from: newest - 3_600_000, to: newest }, "the window is the chosen hour even though only nine minutes arrived")
  const hour = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(hour.window, { from: newest - 3_600_000, to: newest }, "the frame carries the fixed hour the chart must draw")
  assert.equal(hour.at.length, 541, "all nine minutes of samples stay")
  assert.equal(Date.parse(hour.at[0]), base, "the oldest sample keeps its own instant")
  assert.equal(Date.parse(hour.at[540]), newest, "and the newest is the right edge")
  assert.equal((Date.parse(hour.at[0]) - hour.window.from) / 3_600_000, 51 / 60, "nine minutes of samples leave the left fifty one minutes empty")
  assert.equal((hour.window.to - hour.window.from) / 3_600_000, 1, "the axis is still one hour wide")
  assert.deepEqual(host.hostFrame(host.HOST_METRICS[1]).window, hour.window, "memory takes the same window")
  assert.deepEqual(host.hostFrame(host.HOST_METRICS[2]).window, hour.window, "and so does the network")
  host.setHostRange("5m")
  const five = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(five.window, { from: newest - 300_000, to: newest }, "five minutes is a fixed five minute window too")
  assert.equal(five.at.length, 300, "the last five minutes of the nine remain")
  assert.equal(Date.parse(five.at[0]), newest - 299_000, "and the full window starts right at the left edge")
  host.hostTrend.points = [{ at: new Date(newest).toISOString(), cpu: 5, memoryUsed: null, memoryTotal: 1_000, rx: null, tx: null }]
  host.setHostRange("1h")
  const one = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(one.at, [new Date(newest).toISOString()], "one sample is still one point")
  assert.deepEqual(one.window, { from: newest - 3_600_000, to: newest }, "inside the fixed hour")
  host.hostTrend.points = []
  const none = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(none.window, { from: null, to: null }, "no samples leave no window")
  assert.deepEqual(none.at, [], "and no line")
  host.hostTrend.points = [{ at: new Date(newest - 120_000).toISOString(), cpu: 9, memoryUsed: null, memoryTotal: 1_000, rx: 10, tx: null }, { at: new Date(newest).toISOString(), cpu: 11, memoryUsed: 500, memoryTotal: 1_000, rx: 20, tx: 5 }]
  host.hostTrend.range = "15m"
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  const short = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(short.window, { from: newest - 900_000, to: newest }, "a short buffer still keeps the full 15 minute axis")
  assert.equal(short.at.length, 2, "and draws the samples it has without failing")
  assert.deepEqual(short.lines[0].values, [9, 11], "the available readings are painted")
  host.hostTrend.points = []
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.range = host.HOST_DEFAULT_RANGE
})

test("the host axis keeps the server bucket window fixed and never rewrites closed points", async () => {
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const point = (second: number, cpu: number) => ({
    at: new Date(base + second * 1_000).toISOString(),
    cpu,
    memoryUsed: null,
    memoryTotal: 1_000,
    rx: null,
    tx: null,
  })
  host.hostTrend.points = []
  host.hostTrend.rateBounds = {}
  host.hostTrend.range = "5m"
  host.hostTrend.window = { from: base, to: base + 300_000 }
  host.hostTrend.windowRange = "5m"
  host.hostTrend.points = [0, 1, 2, 3].map((second) => point(second, 10 + second))
  const first = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(first.window, { from: base, to: base + 300_000 }, "the chart uses the server's bucket aligned window")
  assert.equal(first.at.length, 4, "every second sample stays on the line")
  const closed = new Map(first.at.map((at: string, index: number) => [at, first.lines[0].values[index]]))
  host.hostTrend.points.push(point(4, 14))
  const second = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(second.window, { from: base, to: base + 300_000 }, "adding a sample never moves the x window")
  for (const [at, value] of closed) {
    const index = second.at.indexOf(at)
    assert.ok(index >= 0, "the previous timestamp stays inside the window")
    assert.equal(second.lines[0].values[index], value, `the closed point at ${at} was rewritten`)
  }
  host.hostTrend.range = "today"
  host.hostTrend.window = { from: base, to: base + 300_000 }
  host.hostTrend.windowRange = "today"
  host.hostTrend.points = [point(60, 10), point(120, 12)]
  assert.deepEqual(host.hostFrame(host.HOST_METRICS[0]).window, { from: base, to: base + 300_000 }, "today keeps its fixed midnight-anchored domain")
  const fixed = host.hostFrame(host.HOST_METRICS[0])
  host.hostTrend.points.push(point(180, 14))
  assert.deepEqual(host.hostFrame(host.HOST_METRICS[0]).window, fixed.window, "another server bucket never expands today's x domain")
  const laterFixed = host.hostFrame(host.HOST_METRICS[0])
  const beforeValues = new Map(fixed.at.map((at: string, index: number) => [at, fixed.lines[0].values[index]]))
  for (const [at, value] of beforeValues) assert.equal(laterFixed.lines[0].values[laterFixed.at.indexOf(at)], value, "today's closed points stay unchanged")
  host.hostTrend.range = "5m"
  host.hostTrend.window = { from: base, to: base + 300_000 }
  host.hostTrend.windowRange = "5m"
  host.hostTrend.points = Array.from({ length: 300 }, (_value, second) => point(second, 10))
  assert.equal(host.hostFrame(host.HOST_METRICS[0]).at.length, 300, "a full five minute window holds 300 one second samples")
  host.hostTrend.points.push(point(300, 10))
  const dense = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual(dense.window, { from: base, to: base + 300_000 }, "the bucket aligned window stays stable while the server drops the old edge")
  assert.equal(dense.at.length, 300, "a sample outside the exclusive window end is not drawn twice")
  host.hostTrend.points = []
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.range = host.HOST_DEFAULT_RANGE
})

test("reloading today's server series moves only the open five minute bucket and never grows the buffer per second", async () => {
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  const base = Date.parse("2026-12-17T00:00:00.000Z")
  const saved = { points: host.hostTrend.points, range: host.hostTrend.range, window: host.hostTrend.window, windowRange: host.hostTrend.windowRange, bucketMs: host.hostTrend.bucketMs }
  const stock = (ms: number, cpu: number) => ({ at: new Date(ms).toISOString(), cpu, memoryUsed: null, memoryTotal: 1_000, rx: null, tx: null })
  const payload = (points: Array<Record<string, unknown>>, bucketMs: number, window: { from: number; to: number }) => ({
    ...hostSeries(points.map((point) => ({ at: point.at, cpu: { percent: point.cpu, cores: 8 }, memory: { usedBytes: null, totalBytes: 1_000, percent: null }, network: { rxBytesPerSec: null, txBytesPerSec: null } })), "today"),
    bucketMs,
    window: { from: new Date(window.from).toISOString(), to: new Date(window.to).toISOString() },
  })
  host.hostTrend.range = "today"
  host.hostTrend.window = { from: base, to: base + 86_400_000 }
  host.hostTrend.windowRange = "today"
  host.hostTrend.bucketMs = 300_000
  host.hostTrend.points = [stock(base, 10), stock(base + 300_000, 20)]
  let current = [stock(base, 10), stock(base + 300_000, 30)]
  respondWith((call) => {
    if (call.path === "/api/v1/host") return reply(livePayload())
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(payload(current, 300_000, { from: base, to: base + 86_400_000 }))
    return reply({}, 500)
  })
  await host.loadHostSeries()
  assert.equal(host.hostTrend.points.length, 2, "the server series keeps one bucket per five minutes")
  assert.equal(host.hostTrend.points[0].cpu, 10, "the closed bucket keeps its server value")
  assert.equal(host.hostTrend.points[1].cpu, 30, "the open bucket takes the latest server sample")
  current = [stock(base, 10), stock(base + 300_000, 31)]
  await host.loadHostSeries()
  assert.equal(host.hostTrend.points.length, 2, "another refresh never adds a duplicate open bucket")
  assert.equal(host.hostTrend.points[0].cpu, 10, "closed buckets still hold their server value")
  assert.equal(host.hostTrend.points[1].cpu, 31, "only the open bucket moved")
  current = [stock(base, 10), stock(base + 300_000, 31), stock(base + 600_000, 50)]
  await host.loadHostSeries()
  assert.equal(host.hostTrend.points.length, 3, "crossing into the next five minute bucket adds exactly one server bucket")
  assert.equal(host.hostTrend.points[2].cpu, 50, "the new open bucket starts on the new sample")
  Object.assign(host.hostTrend, saved)
})

test("cpu and memory both keep a fixed 0 to 100 percent axis, while the network frames its own peak", async () => {
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const gigabyte = 1024 ** 3
  const points = Array.from({ length: 60 }, (_value, index) => ({
    at: new Date(base + index * 1_000).toISOString(),
    cpu: 8 + (index % 5),
    memoryUsed: 38 * gigabyte + index * 0.05 * gigabyte,
    memoryTotal: 64 * gigabyte,
    rx: 10_000 + (index % 7) * 1_000,
    tx: 200_000 + (index === 40 ? 400_000 : 0),
  }))
  host.hostTrend.points = points
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.range = "5m"
  const cpu = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual([cpu.min, cpu.max, cpu.step], [0, 100, 50], "cpu is read against a full machine, so its scale stays 0, 50, 100 percent")
  const memory = host.hostFrame(host.HOST_METRICS[1])
  assert.equal(memory.kind, "percent", "memory is drawn as a share, not as raw bytes")
  assert.deepEqual([memory.min, memory.max, memory.step], [0, 100, 50], "memory is fixed at 0 to 100 percent too")
  const expected = points.map((point) => (point.memoryUsed / point.memoryTotal) * 100)
  assert.equal(memory.lines[0].values.every((value: number, index: number) => Math.abs(value - expected[index]) < 1e-9), true, "each memory point is used over total times one hundred")
  assert.ok(memory.lines[0].values[0] > 59 && memory.lines[0].values[0] < 60, "38 GB of 64 GB reads just under sixty percent")
  const network = host.hostFrame(host.HOST_METRICS[2])
  assert.equal(network.min, 0, "a rate axis still starts at zero")
  assert.ok(network.max >= 600_000, "the send burst sets the ceiling")
  assert.ok(network.max <= 1_200_000, "with a little headroom instead of the bare peak")
  host.hostTrend.points = points.map((point: Record<string, unknown>) => ({ ...point, memoryUsed: 0 }))
  const zero = host.hostFrame(host.HOST_METRICS[1])
  assert.deepEqual([zero.min, zero.max], [0, 100], "a flat memory reading stays on the same fixed axis")
  assert.equal(zero.lines[0].values[0], 0, "nothing used is zero percent")
  host.hostTrend.points = points.map((point: Record<string, unknown>) => ({ ...point, memoryUsed: 100 * gigabyte }))
  const capped = host.hostFrame(host.HOST_METRICS[1])
  assert.equal(capped.lines[0].values[0], 100, "over-full used memory clamps to one hundred percent")
  host.hostTrend.points = points.map((point: Record<string, unknown>) => ({ ...point, memoryTotal: 0 }))
  const unknown = host.hostFrame(host.HOST_METRICS[1])
  assert.equal(unknown.lines[0].values[0], null, "a missing total is a hole, never a zero percent")
  host.hostTrend.points = []
  host.setHostRange(host.HOST_DEFAULT_RANGE)
})

test("the memory reading is a percent computed from used and total, with the bytes beside it", async () => {
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  const gigabyte = 1024 ** 3
  const head = host.HOST_METRICS[1].head({ memoryUsed: 6 * gigabyte, memoryTotal: 10 * gigabyte, memoryPercent: 99, ctrlRss: null })
  assert.equal(head.value, "60.0%", "the current reading leads with the used share, not bytes")
  assert.equal(head.unit, "", "the percent needs no trailing unit cell")
  assert.equal(head.sub, "6.0 GB / 10.0 GB", "total memory stays beside the percent in small type")
  const missing = host.HOST_METRICS[1].head({ memoryUsed: 6 * gigabyte, memoryTotal: 0, memoryPercent: null, ctrlRss: null })
  assert.equal(missing.value, "—", "without a total there is no percent to show")
  assert.equal(missing.sub, "—")
})

test("the host card opens on the default 15m and switches all three curves without losing the readings", async () => {
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  host.setHostRange(host.HOST_DEFAULT_RANGE)
  serveRanges({
    today: serverHistory(600),
    "5m": serverHistory(300),
    "15m": serverHistory(900),
    "1h": serverHistory(3_600),
  })
  resetRequests()
  app.startHostLive()
  await settle()
  const machine = node("observe-host-machine")
  assert.equal(machine.querySelectorAll(".observe-range-btn").length, 0, "the host card carries no range buttons of its own")
  const buttons = node("observe-range").querySelectorAll(".observe-range-btn") as FakeElement[]
  assert.deepEqual(buttons.map((button) => button.textContent), ["5 分", "15 分", "1 小时", "今日", "7 天", "30 天"], "the page has one row of six unified ranges")
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "true", "false", "false", "false", "false"], "the default is 15m")
  const canvases = machine.querySelectorAll(".observe-chart-canvas") as FakeElement[]
  assert.match(String(canvases[0].getAttribute("aria-label")), /近 15 分钟/, "the default charts name 15 minutes")
  for (const canvas of canvases) assert.match(String(canvas.getAttribute("aria-label")), /CPU · 近 15 分钟|内存 · 近 15 分钟|网络 · 近 15 分钟/, "all three curves open on 15m")
  assert.equal(host.hostTrend.range, "15m")
  const readings = textOf("observe-host-machine")
  const click = (button: FakeElement): void => {
    for (const handler of (button.handlers.get("click") ?? []) as Array<(event: unknown) => void>) handler({ target: button })
  }
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(host.hostTrend.range, "15m", "a poll tick does not reset the default range")
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "true", "false", "false", "false", "false"], "the default range stays pressed after a poll")
  for (const canvas of canvases) assert.match(String(canvas.getAttribute("aria-label")), /近 15 分钟/, "a poll keeps drawing the default window")
  click(buttons[0])
  await settle()
  assert.equal(host.hostTrend.range, "5m", "the click selects five minutes")
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["true", "false", "false", "false", "false", "false"], "only one range is pressed")
  for (const canvas of canvases) assert.match(String(canvas.getAttribute("aria-label")), /近 5 分钟/, "all three curves switch together")
  assert.equal(host.hostFrame(host.HOST_METRICS[0]).at.length, 300, "the cpu line holds five minutes of seconds")
  assert.match(readings, /CPU 12\.5% 8 核/)
  assert.match(readings, /内存 25\.0% 2\.0 GB \/ 8\.0 GB/)
  assert.match(readings, /网络 2\.0 KB\/s 发 1\.0 KB\/s/)
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "the current readings stay untouched by a range switch")
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(host.hostTrend.range, "5m", "a poll tick does not reset the chosen range")
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["true", "false", "false", "false", "false", "false"], "the chosen range stays pressed after a poll")
  click(buttons[1])
  await settle()
  assert.equal(host.hostTrend.range, "15m")
  for (const canvas of canvases) assert.match(String(canvas.getAttribute("aria-label")), /近 15 分钟/)
  assert.equal(host.hostFrame(host.HOST_METRICS[0]).at.length, 900, "the middle window holds fifteen minutes of seconds")
  click(buttons[2])
  await settle()
  assert.equal(host.hostTrend.range, "1h")
  for (const canvas of canvases) assert.match(String(canvas.getAttribute("aria-label")), /近 1 小时/)
  assert.equal(host.hostFrame(host.HOST_METRICS[0]).at.length, 3_600, "the widest window keeps the whole hour")
  click(buttons[3])
  await settle()
  assert.equal(host.hostTrend.range, "today")
  for (const canvas of canvases) assert.match(String(canvas.getAttribute("aria-label")), /今日/)
  const seriesCalls = requests.filter((call) => call.path.startsWith("/api/v1/metrics/series"))
  assert.ok(seriesCalls.length >= 5, "every range click asked the unified series endpoint")
  assert.match(String(seriesCalls[seriesCalls.length - 1]?.path), /range=today/, "the latest request carries the selected range")
  app.stopHostLive()
  host.hostTrend.points = []
  host.setHostRange(host.HOST_DEFAULT_RANGE)
})

function serverHistory(count: number): Array<Record<string, unknown>> {
  const points: Array<Record<string, unknown>> = []
  const now = Date.now()
  for (let index = 0; index < count; index += 1) {
    const second = index - count
    points.push({
      at: new Date(now + second * 1_000).toISOString(),
      cpu: { percent: index, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 1_024 + index, txBytesPerSec: 512 },
    })
  }
  return points
}

function livePayload(): Record<string, unknown> {
  return hostPayload({ sample: { at: new Date().toISOString(), cpu: { percent: 12.5, cores: 8 }, memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 }, network: { rxBytesPerSec: 2_048, txBytesPerSec: 1_024 } } })
}

function hostSeries(points: Array<Record<string, unknown>>, range: string): Record<string, unknown> {
  const stamps = points.map((point) => ({ ts: Date.parse(String(point.at)), at: String(point.at) }))
  const pick = (point: Record<string, unknown>, group: string, field: string): number | null => {
    const raw = point[group]
    if (raw === null || raw === undefined || typeof raw !== "object") return null
    const value = (raw as Record<string, unknown>)[field]
    return typeof value === "number" && Number.isFinite(value) ? value : null
  }
  const series = [
    ["host.cpu.percent", "CPU", "%", "cpu", "percent"],
    ["host.memory.percent", "内存", "%", "memory", "percent"],
    ["host.memory.used_bytes", "内存已用", "B", "memory", "usedBytes"],
    ["host.memory.total_bytes", "内存总量", "B", "memory", "totalBytes"],
    ["host.network.rx_bytes_per_sec", "网络收", "B/s", "network", "rxBytesPerSec"],
    ["host.network.tx_bytes_per_sec", "网络发", "B/s", "network", "txBytesPerSec"],
  ].map(([key, label, unit, group, field]) => ({
    key,
    label,
    unit,
    dims: { source: "host" },
    points: points.map((point, index) => ({ ts: stamps[index]?.ts, value: pick(point, String(group), String(field)) })),
  }))
  const bucketMs = 1_000
  const last = stamps[stamps.length - 1]
  return {
    generatedAt: new Date().toISOString(),
    range,
    timeZone: "Asia/Shanghai",
    bucket: "1s",
    bucketMs,
    from: stamps[0] === undefined ? new Date().toISOString() : new Date(stamps[0].ts).toISOString(),
    to: last === undefined ? new Date().toISOString() : new Date(last.ts + bucketMs).toISOString(),
    window: {
      from: stamps[0] === undefined ? new Date().toISOString() : new Date(stamps[0].ts).toISOString(),
      to: last === undefined ? new Date().toISOString() : new Date(last.ts + bucketMs).toISOString(),
    },
    buckets: stamps.map((stamp) => ({ ts: stamp.ts, at: stamp.at, label: "" })),
    series,
  }
}

function rangeOf(path: string): string {
  return new URL(path, "http://127.0.0.1").searchParams.get("range") ?? "today"
}

function serveRanges(pointsByRange: Record<string, Array<Record<string, unknown>>>): void {
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/metrics/series")) {
      const range = rangeOf(call.path)
      return reply(hostSeries(pointsByRange[range] ?? [], range))
    }
    if (call.path === "/api/v1/host") return reply(livePayload())
    return reply({}, 500)
  })
}

function serveHistory(points: Array<Record<string, unknown>>): void {
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(hostSeries(points, rangeOf(call.path)))
    if (call.path === "/api/v1/host") return reply(livePayload())
    return reply({}, 500)
  })
}

test("the page opens on the history the server already holds, so the line is full at first paint", async () => {
  const history = serverHistory(3_600)
  serveHistory(history)
  resetRequests()
  app.startHostLive()
  await settle()
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  assert.equal(host.hostTrend.points.length, 3_600, "an hour of points are on the line the moment the page opens, not one")
  assert.equal(host.hostTrend.points[0].at, history[0].at, "the server's exact hour is drawn from its oldest kept sample")
  assert.equal(host.hostTrend.points[3_599].cpu, 3_599, "the line ends on the server's newest bucket, not a client-invented point")
  assert.equal(host.hostTrend.points[0].cpu, 0, "and every history point carries its own reading, so the line has a shape and not one value")
  assert.equal(host.hostTrend.points[0].memoryUsed, 2_147_483_648, "memory is read the same way the live sample is")
  assert.equal(host.hostTrend.points[0].rx, 1_024, "and so is the receive rate")
  const canvases = node("observe-host-machine").querySelectorAll(".observe-chart-canvas") as FakeElement[]
  assert.match(String(canvases[0].getAttribute("aria-label")), /最近 3599%/, "the chart names the reading it ends on, from a full line")
  assert.equal(requests.filter((call) => call.path.startsWith("/api/v1/metrics/series")).length, 1, "one unified series read fills the window, then the polls reload it")
  assert.match(String(requests.find((call) => call.path.startsWith("/api/v1/metrics/series"))?.path), /range=15m/, "and it asks for the default 15m range")
  assert.match(String(requests.find((call) => call.path.startsWith("/api/v1/metrics/series"))?.path), /series=host/, "and only asks for the host series the first screen needs")
  app.stopHostLive()
})

test("reopening the page refills the same hour from the server, so a page switch or a second tab loses nothing", async () => {
  const history = serverHistory(3_600)
  serveHistory(history)
  resetRequests()
  app.startHostLive()
  await settle()
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  const firstOpen = host.hostTrend.points.map((point: { at: string }) => point.at)
  app.stopHostLive()
  resetRequests()
  app.startHostLive()
  await settle()
  const secondOpen = host.hostTrend.points.map((point: { at: string }) => point.at)
  assert.deepEqual(secondOpen, firstOpen, "the same server history paints the exact same line, because no client owns the timestamps")
  assert.equal(host.hostTrend.points.length, 3_600, "and it is still a full hour, not a curve starting now")
  app.stopHostLive()
})

test("a tab that comes back reloads the unified series and keeps the line it had", async () => {
  serveHistory(serverHistory(3_600))
  resetRequests()
  app.startHostLive()
  await settle()
  const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
  const held = host.hostTrend.points.map((point: { at: string }) => point.at)
  for (const handler of documentHandlersOf("visibilitychange")) handler()
  await settle()
  const reads = requests.filter((call) => call.path.startsWith("/api/v1/metrics/series")).map((call) => call.path)
  assert.equal(reads.length, 2, "coming back reads the series again")
  assert.match(String(reads[1]), /range=15m/, "and it reads the selected unified range")
  assert.equal(host.hostTrend.points.length, 3_600, "the line it had is still there")
  const kept = host.hostTrend.points.map((point: { at: string }) => point.at).filter((at: string) => held.includes(at))
  assert.ok(kept.length >= 3_598, "all but the oldest points it held are still on the line, in order")
  app.stopHostLive()
})

test("a hidden tab pauses host polling and coming back refreshes at once", async () => {
  await paintHost(hostPayload())
  const hostReads = (): number => requests.filter((call) => call.path === "/api/v1/host").length
  const before = hostReads()
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  doc.visibilityState = "hidden"
  for (const handler of documentHandlersOf("visibilitychange")) handler()
  tick(app.HOST_POLL_MS * 3)
  await settle()
  assert.equal(hostReads(), before, "a hidden tab issues no host reads")
  doc.visibilityState = "visible"
  for (const handler of documentHandlersOf("visibilitychange")) handler()
  await settle()
  assert.equal(hostReads(), before + 1, "becoming visible refreshes the host at once")
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(hostReads(), before + 2, "and the one second cadence resumes")
  app.stopHostLive()
})

test("the memory card names ctrl's own resident memory without moving the host reading", async () => {
  const payload = hostPayload()
  const sample = payload.sample as Record<string, unknown>
  sample.process = { rssBytes: 293_601_280, heapUsedBytes: 104_857_600, externalBytes: 8_388_608 }
  await paintHost(payload)
  const metrics = node("observe-host-machine").querySelectorAll(".observe-metric") as FakeElement[]
  assert.equal(metrics.length, 3, "the three cards are untouched")
  const notes = node("observe-host-machine").querySelectorAll(".observe-metric-note")
  assert.equal(notes.length, 1, "only the memory card carries the ctrl note")
  assert.match(String(notes[0].textContent), /^ctrl 自身 280\.0\s?MB$/, "the memory card names ctrl's own resident memory")
  assert.match(textOf("observe-host-machine"), /内存 25\.0% 2\.0 GB \/ 8\.0 GB/, "the host reading keeps its spaced units beside the ctrl note")
  assert.match(textOf("observe-host-machine"), /ctrl 自身 280\.0\s?MB/, "and the sentence sits on the card with it")
  const canvases = node("observe-host-machine").querySelectorAll(".observe-chart-canvas") as FakeElement[]
  assert.match(String(canvases[1].getAttribute("aria-label")), /折线图：内存 · 近 15 分钟，最近 25%/, "the line is still the host memory, not the ctrl reading")
  respondWith((call) => (call.path === "/api/v1/host" ? reply({ generatedAt: "x", sample: null, today: null }) : reply({}, 500)))
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(notes[0].textContent, "ctrl 自身 —", "an unread process memory is a dash, never a zero")
  assert.match(textOf("observe-host-machine"), /内存 —/, "and the host memory row is a dash too")
  app.stopHostLive()
})

test("the host card waits with metric and chart skeletons before the first sample lands", async () => {
  app.hostView.loaded = false
  app.hostView.error = false
  let settleHost: (value: unknown) => void = () => undefined
  respondWith((call) => {
    if (call.path === "/api/v1/host") return new Promise((resolve) => { settleHost = resolve })
    return reply({ points: [] })
  })
  resetRequests()
  app.startHostLive()
  const machine = node("observe-host-machine")
  const stamp = node("observe-host-stamp")
  assert.equal(stamp.querySelectorAll(".skeleton-line").length, 1, "the stamp waits as a short bar instead of a dash")
  assert.equal(stamp.classList.contains("is-loading"), true)
  const metrics = machine.querySelectorAll(".observe-metric") as FakeElement[]
  assert.equal(metrics.length, 3, "all three cards stand while they wait")
  assert.deepEqual(
    metrics.map((metric) => ((metric.children[0] as FakeElement).children[0] as FakeElement).textContent),
    ["CPU", "内存", "网络"],
    "the loading cards keep their real labels",
  )
  for (const metric of metrics) {
    assert.equal(metric.dataset.loading, "true", "each card marks its loading state")
    assert.equal(metric.querySelectorAll(".observe-metric-head").length, 1, "the real head row stays mounted")
    assert.ok(metric.querySelectorAll(".skeleton-line").length > 0, "the head row is drawn as skeleton lines")
    const charts = metric.querySelectorAll(".observe-chart") as FakeElement[]
    assert.equal(charts.length, 1)
    assert.equal(charts[0]?.dataset.size, "flat")
    assert.equal(charts[0]?.dataset.shape, "line")
    const plots = metric.querySelectorAll(".observe-chart-plot") as FakeElement[]
    assert.equal(plots.length, 1, "the chart keeps its plot box mounted")
    assert.equal(plots[0]?.classList.contains("is-skeleton"), true, "the chart keeps its height as a skeleton plot")
    const boxes = metric.querySelectorAll(".host-chart-skeleton") as FakeElement[]
    assert.equal(boxes.length, 1, "the plot holds one skeleton overlay")
    assert.equal(boxes[0]?.querySelectorAll(".skeleton-line").length, 4, "the plot placeholder is a column of lines")
  }
  assert.equal(textOf("observe-host-machine").includes("—"), false, "loading is not a dash or a missing reading")
  const notes = machine.querySelectorAll(".observe-chart-note") as FakeElement[]
  assert.equal(notes.some((note) => String(note.textContent).includes("没有采样")), false, "loading never shows the no sample sentence")
  settleHost(reply(hostPayload()))
  await settle()
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "the first sample replaces the skeleton")
  assert.equal(node("observe-host-stamp").classList.contains("is-loading"), false)
  for (const metric of node("observe-host-machine").querySelectorAll(".observe-metric") as FakeElement[]) {
    assert.equal(metric.dataset.loading, undefined, "the loading mark leaves with the skeleton")
    const plots = metric.querySelectorAll(".observe-chart-plot") as FakeElement[]
    assert.equal(plots[0]?.classList.contains("is-skeleton"), false)
  }
  app.stopHostLive()
})

test("a page that starts hidden does not schedule host polling until it becomes visible", async () => {
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  doc.visibilityState = "hidden"
  respondWith((call) => (call.path === "/api/v1/host" ? reply(hostPayload()) : reply(hostSeriesFrom())))
  resetRequests()
  try {
    app.startHostLive()
    await settle()
    tick(app.HOST_POLL_MS * 3)
    await settle()
    assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, 0, "a hidden first paint asks for nothing")
    doc.visibilityState = "visible"
    for (const handler of documentHandlersOf("visibilitychange")) handler()
    await settle()
    assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, 1, "becoming visible starts the first read at once")
    tick(app.HOST_POLL_MS)
    await settle()
    assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, 2, "and the one second cadence runs")
  } finally {
    doc.visibilityState = "visible"
    app.stopHostLive()
  }
})

function hostSeriesFrom(): Record<string, unknown> {
  const payload = hostPayload()
  const sample = payload.sample as Record<string, unknown>
  return { ...hostSeries([sample], "today"), counts: payload.today }
}

test("a slow host request skips the next tick instead of overlapping", async () => {
  let finishHost: (value: unknown) => void = () => undefined
  respondWith((call) => {
    if (call.path === "/api/v1/host") return new Promise((resolve) => { finishHost = resolve })
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(hostSeriesFrom())
    return reply({}, 500)
  })
  resetRequests()
  app.startHostLive()
  await settle()
  const hostReads = (): number => requests.filter((call) => call.path === "/api/v1/host").length
  assert.equal(hostReads(), 1)
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(hostReads(), 1, "the busy guard refuses a second host fetch while the first is pending")
  finishHost(reply(hostPayload()))
  await settle()
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/)
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(hostReads() >= 2, true, "the next tick fetches once the slow request settles")
  app.stopHostLive()
})

test("stopping or hiding aborts in-flight reads and ignores their late answers", async () => {
  let finishHost: (value: unknown) => void = () => undefined
  respondWith((call) => {
    if (call.path === "/api/v1/host") return new Promise((resolve) => { finishHost = resolve })
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(hostSeriesFrom())
    return reply({}, 500)
  })
  resetRequests()
  app.startHostLive()
  await settle()
  app.stopHostLive()
  finishHost(reply(hostPayload()))
  await settle()
  assert.equal(app.hostView.sample, null, "a late answer from a stopped page never lands in the live view")
  await paintHost(hostPayload())
  let late: (value: unknown) => void = () => undefined
  respondWith((call) => {
    if (call.path === "/api/v1/host") return new Promise((resolve) => { late = resolve })
    if (call.path.startsWith("/api/v1/metrics/series")) return reply(hostSeriesFrom())
    return reply({}, 500)
  })
  app.refreshHost()
  await settle()
  docVisibility("hidden")
  late(reply({ generatedAt: "late", sample: null, today: null }))
  await settle()
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "a hidden page keeps its last good readings")
  assert.equal(app.hostView.error, false, "an aborted read is not an error state")
  docVisibility("visible")
  app.stopHostLive()
})

function docVisibility(state: string): void {
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  doc.visibilityState = state
  for (const handler of documentHandlersOf("visibilitychange")) handler()
}
