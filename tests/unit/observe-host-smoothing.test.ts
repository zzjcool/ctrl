import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, reply, respondWith } from "./app-module.ts"

await loadApp()

const host = (await import(new URL("../../src/web/public/observe-host.js", import.meta.url).href)) as Record<string, any>
const charts = (await import(new URL("../../src/web/public/charts.js", import.meta.url).href)) as Record<string, any>

function resetHost(): void {
  host.hostTrend.points = []
  host.hostTrend.rateBounds = {}
  host.setHostRange(host.HOST_DEFAULT_RANGE)
}

test("cpu smoothing removes single sample spikes while keeping a sustained peak and holes", () => {
  const spike = host.smoothHostValues([10, 10, 10, 100, 10, 10, 10, 10, 10, 10])
  assert.equal(Math.max(...spike), 10, "a lone 100 percent sample is a glitch, not a mountain")
  const sustained = host.smoothHostValues([10, 10, 10, 90, 90, 90, 90, 90, 10, 10, 11])
  assert.equal(Math.max(...sustained), 90, "five seconds of high load still reaches the real peak")
  assert.equal(sustained[8], 90, "the plateau reaches full height after the five second trailing window fills")
  const jagged = [10, 16, 8, 16, 8, 16, 8, 16, 8, 16]
  const calm = host.smoothHostValues(jagged)
  assert.ok(Math.max(...calm) - Math.min(...calm) < Math.max(...jagged) - Math.min(...jagged), "one second sawtooth is flattened")
  const leading = host.smoothHostValues([100, 10, 10, 10, 10, 10, 10])
  assert.equal(leading[0], 100, "the first sample cannot know a future neighbour and is never rewritten later")
  assert.equal(leading[6], 10, "the following steady samples settle")
  const holed = host.smoothHostValues([10, 10, 10, 100, 10, null, null, null, 10, 10, 100, 10, 10])
  assert.deepEqual(holed.slice(5, 8), [null, null, null], "a real multi second outage stays a hole, never a bridged zero")
  assert.equal(holed.filter((value: number | null) => value === null).length, 3)
  assert.equal(Math.max(...holed.filter((value: number | null) => value !== null)), 10, "a single spike inside a run is dropped without borrowing from after a hole")
  assert.deepEqual(host.smoothHostValues([12.5, 33.3]), [12.5, 33.3], "a two point series cannot be despiked without a neighbour")
})

test("one or two second interior holes are bridged linearly while real outages and edges stay open", () => {
  const short = host.smoothHostValues([10, 10, 10, 20, null, 20, 10, 10, 10])
  assert.equal(short.some((value: number | null) => value === null), false, "a one second interior hole does not add a break to the curve")
  const two = host.smoothHostValues([10, 10, 10, 10, null, null, 30, 10, 10, 10])
  assert.equal(two.some((value: number | null) => value === null), false, "a two second interior hole is bridged too")
  assert.ok(two[6] !== null && two[6] > 10 && two[6] < 30, "the bridge interpolates between the real neighbours instead of a zero")
  const wide = host.smoothHostValues([10, 10, 10, 10, null, null, null, 10, 10, 10, 10])
  assert.deepEqual(wide.slice(4, 7), [null, null, null], "three or more missing seconds are a real outage, not a gap to invent")
  const edges = host.smoothHostValues([null, 10, 10, 10, 10, 10, null])
  assert.equal(edges[0], null, "a leading hole has no left neighbour and stays open")
  assert.equal(edges[6], null, "a trailing hole has no right neighbour and stays open")
})

test("only one second scale holes are bridged, so a coarse bucket hole stays a real break", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const point = (second: number, cpu: number | null) => ({
    at: new Date(base + second * 1_000).toISOString(),
    cpu,
    memoryUsed: null,
    memoryTotal: 1_000,
    rx: null,
    tx: null,
  })
  resetHost()
  host.hostTrend.range = "15m"
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.points = [point(0, 10), point(15, null), point(30, 10)]
  assert.deepEqual(host.hostFrame(host.HOST_METRICS[0]).lines[0].values, [10, null, 10], "a missing fifteen second bucket is too wide to invent")
  host.hostTrend.range = "5m"
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.points = [point(0, 10), point(1, null), point(2, 10)]
  assert.equal(host.hostFrame(host.HOST_METRICS[0]).lines[0].values.includes(null), false, "a one second interior hole is bridged before drawing")
  resetHost()
})

test("coarse 15s buckets keep their real spikes instead of being smoothed like one second samples", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const points = Array.from({ length: 20 }, (_value, index) => ({
    at: new Date(base + index * 15_000).toISOString(),
    cpu: index === 8 ? 60 : 5,
    memoryUsed: index === 8 ? 300 : 150,
    memoryTotal: 1_000,
    rx: index === 8 ? 80_000 : 1_000,
    tx: index === 8 ? 1_600_000 : 2_000,
  }))
  resetHost()
  host.hostTrend.bucketMs = 15_000
  host.hostTrend.range = "15m"
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.points = points
  const cpu = host.hostFrame(host.HOST_METRICS[0])
  assert.deepEqual([cpu.min, cpu.max, cpu.step], [0, 100, 50], "cpu keeps its fixed zero to one hundred axis")
  assert.equal(cpu.lines[0].values[8], 60, "the fifteen second bucket spike reaches the line untouched")
  assert.equal(Math.max(...cpu.lines[0].values), 60, "a single coarse spike is not removed by a one second median")
  const memory = host.hostFrame(host.HOST_METRICS[1])
  assert.deepEqual([memory.min, memory.max, memory.step], [0, 100, 50], "memory keeps its fixed zero to one hundred axis")
  assert.equal(memory.lines[0].values[8], 30, "the memory bucket keeps its own peak")
  const network = host.hostFrame(host.HOST_METRICS[2])
  assert.equal(network.lines[1].values[8], 1_600_000, "the send burst is drawn on the network line")
  assert.ok(network.max >= 1_600_000, "and the network ceiling is framed around that real burst")
  host.hostTrend.bucketMs = 1_000
  host.hostTrend.range = "5m"
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.points = points.map((point, index) => ({ ...point, at: new Date(base + index * 1_000).toISOString() }))
  const fine = host.hostFrame(host.HOST_METRICS[0])
  assert.ok(fine.lines[0].values[8] < 20, "one second samples still use the existing glitch smoothing")
  host.hostTrend.bucketMs = null
  resetHost()
})

test("smoothing is causal: appending later samples never changes an earlier finite value", () => {
  const samples = [12.5, 33.3, 10, 10, 100, 10, 10, null, null, null, 10, 100, 10, 10, 10, 10, 20, 18, 16, 14]
  for (let length = 1; length <= samples.length; length += 1) {
    const prefix = samples.slice(0, length)
    const before = host.smoothHostValues(prefix)
    if (length === samples.length) break
    const after = host.smoothHostValues(samples.slice(0, length + 1))
    for (let index = 0; index < length; index += 1) {
      if (before[index] === null) continue
      assert.equal(after[index], before[index], `adding sample ${length + 1} rewrote the earlier value at ${index}`)
    }
    assert.deepEqual(after.slice(0, length).filter((value: number | null) => value === null), before.filter((value: number | null) => value === null), `adding sample ${length + 1} rewrote the long gap shape`)
  }
})

test("the windowed frame never rewrites an existing timestamp when a sample arrives or the left edge slides", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const make = (second: number, cpu: number) => ({
    at: new Date(base + second * 1_000).toISOString(),
    cpu,
    memoryUsed: null,
    memoryTotal: 1_000,
    rx: null,
    tx: null,
  })
  resetHost()
  host.hostTrend.points = Array.from({ length: 305 }, (_value, index) => make(index, 10 + (index % 7)))
  host.setHostRange("5m")
  const before = host.hostFrame(host.HOST_METRICS[0])
  host.hostTrend.points.push(make(305, 44))
  const after = host.hostFrame(host.HOST_METRICS[0])
  const later = new Map(after.at.map((at: string, index: number) => [at, after.lines[0].values[index]]))
  let checked = 0
  for (let index = 0; index < before.at.length; index += 1) {
    const at = before.at[index]
    if (!later.has(at)) continue
    checked += 1
    assert.equal(later.get(at), before.lines[0].values[index], `the value at ${at} changed after one more sample`)
  }
  assert.ok(checked >= 298, "the overlapping timestamps were actually compared, including after the left edge moved")
  assert.equal(after.latest[0], 44, "the newest raw sample still drives the spoken reading")
  resetHost()
})

test("the time domain is anchored to the newest sample timestamp and moves by the sample delta", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const points = Array.from({ length: 4 }, (_value, index) => ({ at: new Date(base + index * 1_000).toISOString(), cpu: 10 }))
  const first = host.hostWindowBounds(points, "5m")
  assert.deepEqual(first, { from: base + 3_000 - 300_000, to: base + 3_000 })
  const originalNow = Date.now
  try {
    Date.now = () => base + 9_999_999
    assert.deepEqual(host.hostWindowBounds(points, "5m"), first, "wall clock drift never moves the sample domain")
  } finally {
    Date.now = originalNow
  }
  points.push({ at: new Date(base + 5_500).toISOString(), cpu: 12 })
  const second = host.hostWindowBounds(points, "5m")
  assert.equal(second.to - first.to, 2_500, "the right edge advances by the exact sample time delta")
  assert.equal(second.from - first.from, 2_500, "the left edge keeps the fixed five minute span")
})

test("the cpu frame draws the smoothed line while the spoken latest reading stays raw", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  host.hostTrend.points = Array.from({ length: 9 }, (_value, index) => ({
    at: new Date(base + index * 1_000).toISOString(),
    cpu: index === 4 ? 100 : 10,
    memoryUsed: null,
    memoryTotal: 1_000,
    rx: null,
    tx: null,
  }))
  host.setHostRange("5m")
  const frame = host.hostFrame(host.HOST_METRICS[0])
  assert.ok(frame.lines[0].values[4] < 20, "the spike is gone from the drawn series")
  assert.equal(frame.latest[0], 10, "the latest raw reading still rides the frame for labels")
  host.hostTrend.points[8].cpu = 44
  const live = host.hostFrame(host.HOST_METRICS[0])
  const spec = charts.trendSpec(live, 600)
  assert.match(spec.label, /最近 44%|最近 44\.0%/u, "the chart sentence reports the live reading, not the smoothed tail")
  assert.equal(live.latest[0], 44, "the newest raw sample is available even though the curve is smoothed")
  resetHost()
})

test("network axis steps are 1 2 5 tiers and the ceiling is a whole number of steps", () => {
  assert.deepEqual(host.HOST_NICE_STEPS, [1, 2, 5, 10])
  assert.equal(host.niceStep(1.3), 2)
  assert.equal(host.niceStep(2.1), 5)
  assert.equal(host.niceStep(0.45), 0.5)
  for (const peak of [300, 3_000, 50_000, 600_000, 5_000_000]) {
    const bounds = host.hostRateBounds([peak, peak / 2])
    assert.equal(bounds.min, 0)
    assert.ok(bounds.max >= peak * 1.15, "the ceiling keeps the peak under it with headroom")
    assert.equal(Math.abs(bounds.max / bounds.step - Math.round(bounds.max / bounds.step)) < 1e-9, true, "the ceiling lands on a tick")
  }
  assert.deepEqual(host.hostRateBounds([600_000]), host.hostRateBounds([610_000]), "small peak changes inside one tier do not move the axis")
})

test("the network ceiling rises at once but falls only after the peak drops below half of it", () => {
  const high = host.hostRateBounds([200_000])
  const held = host.hostRateBounds([170_000], high)
  assert.deepEqual(held, high, "a peak still above the hold band keeps the same tick ladder")
  const dropped = host.hostRateBounds([100_000], held)
  assert.ok(dropped.max < high.max, "the ceiling shrinks once the old peak is clearly gone")
  assert.ok(dropped.max >= 100_000)
  const raised = host.hostRateBounds([200_000], dropped)
  assert.deepEqual(raised, high, "a rising peak raises the ceiling again")
})

test("network curves smooth a single-second spike while a sustained peak stays and the raw latest rides the frame", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const point = (second: number, rx: number, tx: number) => ({
    at: new Date(base + second * 1_000).toISOString(),
    cpu: null,
    memoryUsed: null,
    memoryTotal: 1_000,
    rx,
    tx,
  })
  resetHost()
  host.hostTrend.points = [1_000, 1_000, 1_000, 60_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000].map((rx, index) => point(index, rx, 2_000))
  const spiked = host.hostFrame(host.HOST_METRICS[2])
  assert.ok(Math.max(...spiked.lines[0].values) < 10_000, "one second at sixty thousand is not a mountain on the line")
  assert.equal(spiked.latest[0], 1_000, "the raw last reading still rides the frame")
  assert.equal(host.HOST_METRICS[2].lines.every((line: { smooth?: boolean }) => line.smooth === true), true, "both network lines are smoothed")
  host.hostTrend.points = [1_000, 1_000, 1_000, 20_000, 20_000, 20_000, 20_000, 20_000, 1_000, 1_000, 1_000].map((rx, index) => point(index, rx, 2_000))
  const sustained = host.hostFrame(host.HOST_METRICS[2])
  assert.ok(Math.max(...sustained.lines[0].values) > 15_000, "five seconds at twenty thousand still reaches the real peak")
  host.hostTrend.points = [point(0, 4_000, 1_000)]
  const one = host.hostFrame(host.HOST_METRICS[2])
  assert.equal(host.hostTrend.points.length, 1, "the frame reads the single server bucket")
  assert.equal(one.latest[0], 4_000, "an already recorded server bucket keeps its reading")
  resetHost()
})

test("one second samples stay steady while closed timestamps are never rewritten", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const point = (second: number) => ({
    at: new Date(base + second * 1_000).toISOString(),
    cpu: second % 2 === 0 ? 12 : 16,
    memoryUsed: 500,
    memoryTotal: 1_000,
    rx: 2_000 + (second % 5) * 100,
    tx: 1_000,
  })
  resetHost()
  host.hostTrend.range = "5m"
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.points = Array.from({ length: 30 }, (_value, second) => point(second))
  const cpu = host.hostFrame(host.HOST_METRICS[0])
  const network = host.hostFrame(host.HOST_METRICS[2])
  const cpuValues = cpu.lines[0].values.filter((value: number | null) => value !== null).slice(5)
  const rxValues = network.lines[0].values.filter((value: number | null) => value !== null).slice(5)
  assert.ok(Math.max(...cpuValues) - Math.min(...cpuValues) < 2, "a one second cpu sawtooth settles under the causal smooth")
  assert.ok(Math.max(...rxValues) - Math.min(...rxValues) < 100, "a one second network wobble stays inside one tier")
  const held = new Map(cpu.at.map((at: string, index: number) => [at, cpu.lines[0].values[index]]))
  host.hostTrend.points.push(point(30))
  const next = host.hostFrame(host.HOST_METRICS[0])
  for (const [at, value] of held) {
    const index = next.at.indexOf(at)
    if (index < 0) continue
    assert.equal(next.lines[0].values[index], value, `closed timestamp ${at} changed on the next second`)
  }
  resetHost()
})

test("the network frame holds its axis across live refreshes until the peak really falls", () => {
  const base = Date.parse("2026-12-13T06:00:00.000Z")
  const point = (second: number, rx: number) => ({
    at: new Date(base + second * 1_000).toISOString(),
    cpu: null,
    memoryUsed: null,
    memoryTotal: 1_000,
    rx,
    tx: 0,
  })
  resetHost()
  host.hostTrend.points = [point(0, 200_000)]
  const first = host.hostFrame(host.HOST_METRICS[2])
  host.hostTrend.points = [point(1, 170_000)]
  const second = host.hostFrame(host.HOST_METRICS[2])
  assert.equal(second.max, first.max, "a modest dip does not redraw the y axis")
  assert.equal(second.step, first.step, "nor its tick step")
  host.hostTrend.points = [point(2, 100_000)]
  const third = host.hostFrame(host.HOST_METRICS[2])
  assert.ok(third.max < first.max, "a sustained fall eventually lowers the axis")
  resetHost()
})
test("sliding server windows keep smoothed values unchanged for every shared timestamp", async () => {
  const base = Date.parse("2026-12-17T00:00:00.000Z")
  const payload = (startSec: number) => {
    const buckets = Array.from({ length: 300 }, (_value, index) => {
      const ts = base + (startSec + index) * 1_000
      return { ts, at: new Date(ts).toISOString(), label: "" }
    })
    const values = buckets.map((_bucket, index) => 10 + ((startSec + index) % 17))
    return {
      generatedAt: new Date(base + (startSec + 300) * 1_000).toISOString(),
      range: "5m",
      timeZone: "Asia/Shanghai",
      bucket: "1s",
      bucketMs: 1_000,
      from: buckets[0]?.at,
      to: new Date(base + (startSec + 300) * 1_000).toISOString(),
      window: { from: buckets[0]?.at, to: new Date(base + (startSec + 300) * 1_000).toISOString() },
      buckets,
      series: [{ key: "host.cpu.percent", label: "CPU", unit: "%", dims: { source: "host" }, points: buckets.map((bucket, index) => ({ ts: bucket.ts, value: values[index] })) }],
    }
  }
  resetHost()
  host.hostTrend.range = "5m"
  host.hostTrend.window = null
  host.hostTrend.windowRange = null
  host.hostTrend.rateBounds = {}
  respondWith((call) => (call.path.startsWith("/api/v1/metrics/series") ? reply(payload(0)) : reply({}, 500)))
  await host.loadHostSeries()
  const before = host.hostFrame(host.HOST_METRICS[0])
  const held = new Map(before.at.map((at: string, index: number) => [at, before.lines[0].values[index]]))
  respondWith((call) => (call.path.startsWith("/api/v1/metrics/series") ? reply(payload(1)) : reply({}, 500)))
  await host.loadHostSeries()
  const after = host.hostFrame(host.HOST_METRICS[0])
  assert.equal(after.at.length, 300, "the drawn window still holds exactly five minutes of seconds")
  let shared = 0
  for (let index = 0; index < after.at.length; index += 1) {
    const at = after.at[index]
    if (!held.has(at)) continue
    shared += 1
    assert.equal(after.lines[0].values[index], held.get(at), `sliding the left edge changed the smoothed value at ${at}`)
  }
  assert.equal(shared, 299, "every timestamp that survived the one second slide kept its plotted value")
  resetHost()
})

