import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"
import {
  FLUSH_COUNT,
  FLUSH_MS,
  RATE_LIMIT_MS,
  SLOW_MS,
  __resetSlowOpForTests,
  flushSlowOps,
  recordSlow,
  setSlowOpEnabled,
  setSlowOpSink,
  timed,
} from "../../src/server/slow-op.ts"

let lines: string[] = []

beforeEach(() => {
  lines = []
  __resetSlowOpForTests()
  setSlowOpSink((line) => {
    lines.push(line)
  })
  setSlowOpEnabled(true)
})

function spin(ms: number): void {
  const until = Date.now() + ms
  while (Date.now() < until) {
    continue
  }
}

test("the thresholds are the documented ones", () => {
  assert.equal(SLOW_MS, 50)
  assert.equal(FLUSH_MS, 5_000)
  assert.equal(FLUSH_COUNT, 20)
  assert.equal(RATE_LIMIT_MS, 10_000)
})

test("timed returns the wrapped value untouched", () => {
  const value = timed("op.identity", () => 41 + 1)
  assert.equal(value, 42)
  assert.deepEqual(flushSlowOps(), [])
  const object = { a: 1 }
  assert.equal(timed("op.object", () => object), object)
})

test("timed does nothing at all when the switch is off", () => {
  setSlowOpEnabled(false)
  assert.equal(timed("op.off", () => "kept"), "kept")
  assert.deepEqual(flushSlowOps(), [])
  recordSlow("op.off", 900)
  assert.deepEqual(flushSlowOps(), [])
})

test("only operations at or above the threshold are buffered", () => {
  recordSlow("op.fast", SLOW_MS - 1)
  recordSlow("op.edge", SLOW_MS)
  recordSlow("op.slow", 123.456)
  assert.deepEqual(flushSlowOps(), ["slow: op.edge 50.0ms", "slow: op.slow 123.5ms"])
  assert.deepEqual(lines, ["slow: op.edge 50.0ms", "slow: op.slow 123.5ms"])
  assert.deepEqual(flushSlowOps(), [])
})

test("timed measures real work and records the slow ones", () => {
  const value = timed("op.spin", () => {
    spin(80)
    return "done"
  })
  assert.equal(value, "done")
  const flushed = flushSlowOps()
  assert.equal(flushed.length, 1)
  const line = flushed[0] ?? ""
  assert.match(line, /^slow: op\.spin \d+\.\dms$/)
  assert.ok(Number(line.replace(/^slow: op\.spin /, "").replace(/ms$/, "")) >= SLOW_MS, line)
})

test("the same op is pinned to one record per ten seconds", () => {
  recordSlow("op.repeat", 80)
  recordSlow("op.repeat", 90)
  recordSlow("op.repeat", 120)
  recordSlow("op.other", 70)
  assert.deepEqual(flushSlowOps(), ["slow: op.repeat 80.0ms", "slow: op.other 70.0ms"])
})

test("a full buffer flushes itself without a timer", () => {
  for (let index = 0; index < FLUSH_COUNT; index += 1) recordSlow(`op.bulk${index}`, 60 + index)
  assert.equal(lines.length, FLUSH_COUNT)
  assert.match(lines[0] ?? "", /^slow: op\.bulk0 60\.0ms$/)
  assert.match(lines[FLUSH_COUNT - 1] ?? "", /^slow: op\.bulk19 79\.0ms$/)
  assert.deepEqual(flushSlowOps(), [])
})

test("a throwing timed call rethrows and records nothing", () => {
  assert.throws(
    () =>
      timed("op.boom", () => {
        spin(60)
        throw new Error("boom")
      }),
    /boom/,
  )
  assert.deepEqual(flushSlowOps(), [])
})

test("a disabled slow op leaves no timer behind", async () => {
  recordSlow("op.timer", 60)
  flushSlowOps()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(lines, ["slow: op.timer 60.0ms"])
})
