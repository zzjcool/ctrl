import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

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
  assert.equal(sustained[5], 90, "the middle of the plateau stays at full height")
  const jagged = [10, 16, 8, 16, 8, 16, 8, 16, 8, 16]
  const calm = host.smoothHostValues(jagged)
  assert.ok(Math.max(...calm) - Math.min(...calm) < Math.max(...jagged) - Math.min(...jagged), "one second sawtooth is flattened")
  const leading = host.smoothHostValues([100, 10, 10, 10, 10, 10, 10])
  assert.equal(Math.max(...leading), 10, "a spike on the first sample is removed too")
  const holed = host.smoothHostValues([10, 10, 10, 100, 10, null, 100, 10, 10])
  assert.equal(holed[5], null, "a missing sample stays a hole, never a bridged zero")
  assert.equal(holed.filter((value: number | null) => value === null).length, 1)
  assert.equal(Math.max(...holed.filter((value: number | null) => value !== null)), 10, "a short run after a hole still drops its single spike")
  assert.deepEqual(host.smoothHostValues([12.5, 33.3]), [12.5, 33.3], "a two point series cannot be despiked without a neighbour")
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
  host.pushHostPoint({ at: point(0, 0, 0).at, cpuPercent: 99, memoryUsed: null, memoryTotal: 1_000, rx: 8_000, tx: 2_000 })
  assert.equal(host.hostTrend.points.length, 1, "a repeated live frame is not a second point")
  assert.equal(host.hostTrend.points[0].rx, 4_000, "an already recorded history point keeps its reading")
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
