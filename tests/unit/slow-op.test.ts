import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"
import {
  FLUSH_COUNT,
  FLUSH_MS,
  RATE_LIMIT_MS,
  SLOW_MS,
  __resetSlowOpForTests,
  beginSlow,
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

test("timed records the meta the callback returns once the work is done", () => {
  let calls = 0
  const value = timed(
    "op.meta",
    () => {
      spin(60)
      return "measured"
    },
    () => {
      calls += 1
      return { rows: 7, cache: "miss", osanm: true }
    },
  )
  assert.equal(value, "measured")
  assert.equal(calls, 1)
  assert.deepEqual(
    flushSlowOps().map((line) => line.replace(/ [\d.]+ms /, " <ms> ")),
    ["slow: op.meta <ms> rows=7 cache=miss osanm=true"],
  )
})

test("the meta callback is never called below the threshold", () => {
  let calls = 0
  const meta = (): { n: number } => {
    calls += 1
    return { n: calls }
  }
  timed("op.quiet", () => 1, meta)
  recordSlow("op.quiet2", SLOW_MS - 1, { n: 1 })
  timed("op.quiet3", () => 1, meta)
  assert.equal(calls, 0)
  assert.deepEqual(flushSlowOps(), [])
  setSlowOpEnabled(false)
  timed("op.off", () => 1, meta)
  assert.equal(calls, 0)
})

test("meta values are clipped at two hundred characters", () => {
  const long = "x".repeat(500)
  recordSlow("op.long", 60, { body: long })
  const line = flushSlowOps()[0] ?? ""
  const value = line.slice("slow: op.long 60.0ms body=".length)
  assert.equal(value, `${"x".repeat(200)}…`)
})

test("only the first five meta keys survive", () => {
  recordSlow("op.many", 60, { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 })
  assert.deepEqual(flushSlowOps(), ["slow: op.many 60.0ms a=1 b=2 c=3 d=4 e=5"])
})

test("numbers keep one decimal and integers stay whole", () => {
  recordSlow("op.numbers", 60, { chunks: 312, sumMs: 54.24, maxMs: 9.06, maxGapMs: 3601.2 })
  assert.deepEqual(flushSlowOps(), ["slow: op.numbers 60.0ms chunks=312 sumMs=54.2 maxMs=9.1 maxGapMs=3601.2"])
})

test("beginSlow measures across awaits and reports on end", async () => {
  const span = beginSlow("op.span")
  await new Promise((resolve) => setTimeout(resolve, 60))
  const ms = span.end({ phase: "after" })
  assert.ok(ms >= 55, `end() must return the elapsed milliseconds, got ${ms}`)
  const lines = flushSlowOps()
  assert.equal(lines.length, 1)
  assert.match(lines[0] ?? "", /^slow: op\.span \d+\.\dms phase=after$/)
})

test("a second end on the same span keeps the first measurement only", async () => {
  const span = beginSlow("op.once")
  await new Promise((resolve) => setTimeout(resolve, 60))
  const first = span.end({ mark: "first" })
  await new Promise((resolve) => setTimeout(resolve, 60))
  const second = span.end({ mark: "second" })
  assert.ok(second > first, "end() still returns the elapsed time")
  assert.deepEqual(
    flushSlowOps().map((line) => line.replace(/ [\d.]+ms/, " <ms>")),
    ["slow: op.once <ms> mark=first"],
  )
})

test("a span below the threshold records nothing", () => {
  const span = beginSlow("op.short")
  assert.ok(span.end() < SLOW_MS)
  assert.deepEqual(flushSlowOps(), [])
})

test("the formatted line carries the documented sse shape", () => {
  recordSlow("turn.sse", 812.3, { chunks: 312, sumMs: 54.2, maxMs: 9.1, maxGapMs: 3601.2 })
  assert.deepEqual(flushSlowOps(), [
    "slow: turn.sse 812.3ms chunks=312 sumMs=54.2 maxMs=9.1 maxGapMs=3601.2",
  ])
})
