import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import {
  BLOCKED_REPORT_MS,
  LAG_WARN_MS,
  __resetLoopLagForTests,
  loopLagSnapshot,
  startLoopLagMonitor,
  summarizeLag,
  withTaskLabel,
} from "../../src/server/loop-lag.ts"

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check() && Date.now() < deadline) await delay(10)
}

test("empty window summarises to zeros", () => {
  assert.deepEqual(summarizeLag([]), { n: 0, p50: 0, p95: 0, max: 0, over200: 0 })
})

test("single sample is its own p50, p95 and max", () => {
  assert.deepEqual(summarizeLag([17]), { n: 1, p50: 17, p95: 17, max: 17, over200: 0 })
})

test("1..100 uses nearest-rank percentiles", () => {
  const samples = Array.from({ length: 100 }, (_, index) => index + 1)
  const summary = summarizeLag(samples)
  assert.equal(summary.n, 100)
  assert.equal(summary.p50, 50)
  assert.equal(summary.p95, 95)
  assert.equal(summary.max, 100)
  assert.equal(summary.over200, 0)
})

test("unsorted samples are sorted before ranking", () => {
  const summary = summarizeLag([400, 1, 3, 2, 300])
  assert.equal(summary.n, 5)
  assert.equal(summary.p50, 3)
  assert.equal(summary.p95, 400)
  assert.equal(summary.max, 400)
  assert.equal(summary.over200, 2)
})

test("over200 counts only lags strictly above the warn threshold", () => {
  const summary = summarizeLag([0, 199, LAG_WARN_MS, LAG_WARN_MS + 1, 900])
  assert.equal(summary.over200, 2)
  assert.equal(summary.max, 900)
  assert.equal(summarizeLag([LAG_WARN_MS]).over200, 0)
})

test("blank window with no labels prints unknown", async () => {
  const lines: string[] = []
  let clock = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    now: () => {
      clock += 260
      return clock
    },
    cpuUsage: () => ({ user: 0, system: 0 }),
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => lines.length > 0)
  handle.stop()
  assert.ok(lines.length > 0)
  assert.match(lines[0], /^loop-lag: BLOCKED 260ms \(lag 255ms\) at \S+ tasks=unknown cpu=0ms$/)
})

test("a running task provider is named in the blocked line", async () => {
  const lines: string[] = []
  let clock = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    tasks: () => "turn",
    now: () => {
      clock += 260
      return clock
    },
    cpuUsage: () => ({ user: 0, system: 0 }),
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => lines.length > 0)
  handle.stop()
  assert.ok(lines.length > 0)
  assert.match(lines[0], / tasks=turn cpu=0ms$/)
})

test("withTaskLabel is merged into the blocked line while it runs", async () => {
  const lines: string[] = []
  let clock = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const running = withTaskLabel("sweep", async () => {
    await gate
    return "done"
  })
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    tasks: () => "none",
    now: () => {
      clock += 260
      return clock
    },
    cpuUsage: () => ({ user: 0, system: 0 }),
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => lines.length > 0)
  handle.stop()
  release()
  assert.equal(await running, "done")
  assert.ok(lines.length > 0)
  assert.match(lines[0], / tasks=sweep cpu=0ms$/)
})

test("each summary window resets after it is printed", async () => {
  const lines: string[] = []
  let clock = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    summaryMs: 100,
    now: () => {
      clock += 260
      return clock
    },
    write: (line) => {
      lines.push(line)
    },
  })
  const summaries = (): string[] => lines.filter((line) => line.startsWith("loop-lag: SUMMARY"))
  await waitFor(() => summaries().length > 1)
  handle.stop()
  assert.ok(summaries().length > 1)
  for (const line of summaries()) {
    const match = /^loop-lag: SUMMARY n=(\d+) p50=255ms p95=255ms max=255ms over200=(\d+) window=\d+s$/.exec(line)
    assert.ok(match, line)
    assert.equal(match[1], "1")
    assert.equal(match[2], "1")
  }
})

test("a blocked line ends with the cpu consumed since the previous tick", async () => {
  const lines: string[] = []
  let clock = 0
  let spent = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    tasks: () => "turn",
    now: () => {
      clock += 3603.5
      return clock
    },
    cpuUsage: () => {
      const sample = { user: spent, system: 0 }
      spent += 52_300
      return sample
    },
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => lines.length > 0)
  handle.stop()
  const line = lines[0] ?? ""
  assert.match(line, /^loop-lag: BLOCKED 3603\.5ms \(lag 3598\.5ms\) at \S+ tasks=turn cpu=52\.3ms$/)
})

test("a frozen process reports far less cpu than wall time", async () => {
  const lines: string[] = []
  let clock = 0
  let spent = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    now: () => {
      clock += 3603.5
      return clock
    },
    cpuUsage: () => {
      const sample = { user: spent, system: 1_000 }
      spent += 4_000
      return sample
    },
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => lines.length > 0)
  handle.stop()
  const wall = Number(/BLOCKED ([\d.]+)ms/.exec(lines[0] ?? "")?.[1])
  const cpu = Number(/cpu=([\d.]+)ms/.exec(lines[0] ?? "")?.[1])
  assert.ok(wall > 3600)
  assert.ok(cpu < 10, `cpu=${cpu} must stay far below wall=${wall}`)
})

function blockedLines(lines: readonly string[]): string[] {
  return lines.filter((line) => line.startsWith("loop-lag: BLOCKED"))
}

test("a block that never sets a new worst waits for the report window instead of a line a tick", async () => {
  const lines: string[] = []
  let clock = 0
  let ticks = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    blockedReportMs: 1000,
    now: () => {
      ticks += 1
      clock += 400
      return clock
    },
    cpuUsage: () => ({ user: 0, system: 0 }),
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => ticks > 12, 5000)
  handle.stop()
  const printed = blockedLines(lines)
  assert.ok(printed.length >= 2, `a window longer than the report interval still reports, got ${printed.length}`)
  assert.ok(printed.length <= 6, `${ticks} blocked ticks must fold into a few lines, not ${printed.length}`)
  for (const line of printed.slice(1)) assert.match(line, / folded=\d+$/u)
})

test("a worse lag is reported at once, the equal ones fold into it", async () => {
  const lines: string[] = []
  const timeline = [0, 260, 760, 1020, 1920]
  let cursor = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    now: () => {
      const at = timeline[Math.min(cursor, timeline.length - 1)] as number
      cursor += 1
      return at
    },
    cpuUsage: () => ({ user: 0, system: 0 }),
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => cursor >= timeline.length)
  handle.stop()
  const printed = blockedLines(lines)
  assert.equal(printed.length, 3, printed.join("\n"))
  assert.match(printed[0] as string, /lag 255ms/u)
  assert.match(printed[1] as string, /lag 495ms/u)
  assert.match(printed[2] as string, /lag 895ms/u)
  assert.doesNotMatch(printed[0] as string, /folded=/u)
  assert.doesNotMatch(printed[1] as string, /folded=/u)
  assert.match(printed[2] as string, / folded=2$/u)
})

test("folding the lines keeps every blocked sample in the diagnostics snapshot", async () => {
  __resetLoopLagForTests()
  const lines: string[] = []
  let clock = 0
  const handle = startLoopLagMonitor({
    intervalMs: 5,
    blockedReportMs: 100_000,
    now: () => {
      clock += 400
      return clock
    },
    cpuUsage: () => ({ user: 0, system: 0 }),
    write: (line) => {
      lines.push(line)
    },
  })
  await waitFor(() => loopLagSnapshot().over200 >= 20, 10_000)
  const snapshot = loopLagSnapshot()
  handle.stop()
  assert.ok(blockedLines(lines).length <= 2, `lines printed: ${blockedLines(lines).length}`)
  assert.equal(snapshot.blockedCount, snapshot.over200)
  assert.equal(snapshot.maxMs, 395)
  assert.equal(snapshot.p50Ms, 395)
  assert.ok(snapshot.blockedCount >= 20, `blockedCount=${snapshot.blockedCount}`)
  assert.notEqual(snapshot.lastBlockedAt, null)
})

test("the report interval defaults to five minutes", () => {
  assert.equal(BLOCKED_REPORT_MS, 300_000)
})
