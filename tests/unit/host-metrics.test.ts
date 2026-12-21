import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import { insertHostSample, listHostSamples, queryHostBuckets } from "../../src/memory/store-metrics.ts"
import {
  createAsyncHostSampler,
  createHostRing,
  createHostSampler,
  hostHistoryPoints,
  latestHostSample,
  nextHostTickAt,
  readMemoryReading,
  readNetworkTotals,
  readProcStat,
  startHostSampling,
  stopHostSampler,
  HOST_HISTORY_POINTS,
  HOST_NETWORK_MAX_GAP_MS,
  HOST_NETWORK_WINDOW_MS,
  HOST_PERSIST_LOG_INTERVAL_MS,
  HOST_SAMPLE_INTERVAL_MS,
  HOST_TICK_OFFSET_MS,
} from "../../src/server/host-metrics.ts"
import type { HostSample } from "../../src/server/host-metrics.ts"

function sampleAt(second: number): HostSample {
  return { at: new Date(1_000_000 + second * 1_000).toISOString(), cpu: null, memory: null, network: null, process: null }
}

function cpuTimes(busy: number, idle: number) {
  return [{ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }]
}

function fastReaders() {
  return {
    now: () => Date.now(),
    clock: () => Date.now(),
    stat: () => ({ busy: 1, total: 2 }),
    cpus: () => cpuTimes(1, 1),
    memory: () => ({ total: 2, available: 1 }),
    network: () => ({ rx: 10, tx: 5 }),
    processMemory: () => ({ rss: 100, heapUsed: 50, external: 10 }),
  }
}

async function flushAsync(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve()
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition was never satisfied")
}

function trace(busy: number, total: number) {
  return () => ({ busy, total })
}

test("a cold sampler answers memory and leaves cpu and network as dashes", () => {
  const sampler = createHostSampler({
    now: () => 1_000,
    clock: () => 1_000,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 400 }),
    network: () => ({ rx: 100, tx: 50 }),
  })
  const sample = sampler.sample(1_000)
  assert.equal(sample.cpu, null, "one reading cannot be a rate")
  assert.equal(sample.network, null, "one reading cannot be a rate")
  assert.deepEqual(sample.memory, { usedBytes: 600, totalBytes: 1_000, percent: 60 })
  assert.equal(sample.at, new Date(1_000).toISOString())
})

test("the second reading turns cpu and network counters into rates", () => {
  let busy = 10
  let total = 1_000
  let rx = 100
  let tx = 50
  let stamp = 1_000
  const sampler = createHostSampler({
    now: () => 2_000,
    clock: () => stamp,
    stat: () => ({ busy, total }),
    cpus: () => cpuTimes(0, 0),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx, tx }),
  })
  sampler.sample(1_000)
  busy = 110
  total = 2_000
  rx = 3_100
  tx = 1_050
  stamp = 2_000
  const sample = sampler.sample(2_000)
  assert.equal(sample.cpu?.percent, 10, "100 busy of 1000 total is 10%")
  assert.equal(sample.cpu?.cores, 1)
  assert.deepEqual(sample.network, { rxBytesPerSec: 3_000, txBytesPerSec: 1_000 })
  assert.deepEqual(sample.memory, { usedBytes: 500, totalBytes: 1_000, percent: 50 })
})

test("network rate divides by the measured elapsed time, not an assumed second", () => {
  let stamp = 10_000
  let rx = 0
  let tx = 0
  const sampler = createHostSampler({
    now: () => 1_000,
    clock: () => stamp,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx, tx }),
  })
  sampler.sample()
  stamp += 2_500
  rx = 5_000
  tx = 2_500
  const slow = sampler.sample()
  assert.equal(slow.network?.rxBytesPerSec, 2_000, "5000 bytes over two and a half seconds is 2000 per second")
  assert.equal(slow.network?.txBytesPerSec, 1_000)
  let fastStamp = 10_000
  const fast = createHostSampler({
    now: () => 1_000,
    clock: () => fastStamp,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx: fastStamp === 10_000 ? 0 : 5_000, tx: fastStamp === 10_000 ? 0 : 2_500 }),
  })
  fast.sample()
  fastStamp += 500
  const quick = fast.sample()
  assert.equal(quick.network?.rxBytesPerSec, 10_000, "the same bytes over half a second double the rate")
  assert.equal(quick.network?.txBytesPerSec, 5_000)
})

test("network rate averages the recent window so one noisy second is damped", () => {
  let stamp = 0
  let rx = 0
  let tx = 0
  const sampler = createHostSampler({
    now: () => 1_000 + stamp,
    clock: () => stamp,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx, tx }),
  })
  const rxRates: number[] = []
  const txRates: number[] = []
  for (let tick = 0; tick <= 7; tick += 1) {
    if (tick > 0) {
      stamp += 1_000
      rx += tick === 3 ? 60_000 : 1_000
      tx += tick === 3 ? 20_000 : 1_000
    }
    const sample = sampler.sample()
    if (sample.network !== null) {
      rxRates.push(sample.network.rxBytesPerSec)
      txRates.push(sample.network.txBytesPerSec)
    }
  }
  assert.equal(HOST_NETWORK_WINDOW_MS, 5_000)
  assert.deepEqual(rxRates.slice(0, 2), [1_000, 1_000], "a steady second is a steady rate")
  assert.equal(rxRates[2], 20_667, "the burst second is spread over the three seconds in the window")
  assert.ok(rxRates[2] < 60_000 / 2, "one second of noise cannot carry a whole spike into the rate")
  assert.ok(rxRates.slice(2).every((rate) => rate <= 20_667))
  assert.equal(Math.max(...txRates), 7_333, "send is averaged over the same window")
  assert.equal(rxRates.slice(-2).join(","), "12800,12800", "the window slides smoothly instead of snapping")
})

test("thirty one second ticks keep cpu deltas and the five second network window completely steady", () => {
  let stamp = 0
  let busy = 1_000
  let total = 10_000
  let rx = 10_000
  let tx = 5_000
  const sampler = createHostSampler({
    now: () => 1_000 + stamp,
    clock: () => stamp,
    stat: () => ({ busy, total }),
    cpus: () => cpuTimes(0, 0),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx, tx }),
  })
  assert.equal(HOST_SAMPLE_INTERVAL_MS, 1_000)
  assert.equal(HOST_NETWORK_WINDOW_MS, 5_000)
  sampler.sample()
  const cpuPercents: number[] = []
  const rxRates: number[] = []
  const txRates: number[] = []
  for (let tick = 0; tick < 30; tick += 1) {
    stamp += HOST_SAMPLE_INTERVAL_MS
    busy += 25
    total += 100
    rx += 1_000
    tx += 500
    const sample = sampler.sample()
    assert.notEqual(sample.cpu, null)
    assert.notEqual(sample.network, null)
    cpuPercents.push(sample.cpu?.percent ?? Number.NaN)
    rxRates.push(sample.network?.rxBytesPerSec ?? Number.NaN)
    txRates.push(sample.network?.txBytesPerSec ?? Number.NaN)
  }
  assert.deepEqual(cpuPercents, Array.from({ length: 30 }, () => 25), "each one second cpu delta is the same 25 percent")
  assert.deepEqual(rxRates, Array.from({ length: 30 }, () => 1_000), "the sliding five second window holds a steady receive rate")
  assert.deepEqual(txRates, Array.from({ length: 30 }, () => 500), "the sliding five second window holds a steady send rate")
})

test("network rate survives one second timer jitter and drops only a gap longer than six seconds", () => {
  let stamp = 0
  let rx = 0
  let tx = 0
  const sampler = createHostSampler({
    now: () => 1_000 + stamp,
    clock: () => stamp,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx, tx }),
  })
  assert.equal(HOST_NETWORK_MAX_GAP_MS, 6_000)
  assert.equal(sampler.sample().network, null)
  for (const gap of [1_100, 2_000, 5_500]) {
    stamp += gap
    rx += gap
    tx += gap / 2
    const sample = sampler.sample()
    assert.deepEqual(sample.network, { rxBytesPerSec: 1_000, txBytesPerSec: 500 }, `a ${gap}ms tick still has its previous reading to compare against`)
  }
  stamp += 6_001
  rx += 6_001
  tx += 3_000
  assert.equal(sampler.sample().network, null, "a gap just past six seconds drops the old counter baseline")
  stamp += 1_000
  rx += 1_000
  tx += 500
  assert.deepEqual(sampler.sample().network, { rxBytesPerSec: 1_000, txBytesPerSec: 500 }, "the next one second tick starts a fresh window")
})

test("a long network gap or counter reset clears history for one tick and recovers on the next", () => {
  let stamp = 0
  let rx = 0
  let tx = 0
  const sampler = createHostSampler({
    now: () => 1_000 + stamp,
    clock: () => stamp,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx, tx }),
  })
  sampler.sample()
  stamp = 1_000
  rx = 1_000
  tx = 500
  assert.deepEqual(sampler.sample().network, { rxBytesPerSec: 1_000, txBytesPerSec: 500 })
  stamp = 8_000
  rx = 900_000
  tx = 450_000
  assert.equal(sampler.sample().network, null, "a gap past six seconds drops the old counter baseline")
  stamp = 9_000
  rx += 1_000
  tx += 500
  assert.deepEqual(sampler.sample().network, { rxBytesPerSec: 1_000, txBytesPerSec: 500 }, "the next tick starts a fresh window")
  stamp = 10_000
  rx = 10
  tx = 5
  assert.equal(sampler.sample().network, null, "a counter wrap drops the old baseline too")
  stamp = 11_000
  rx += 1_000
  tx += 500
  assert.deepEqual(sampler.sample().network, { rxBytesPerSec: 1_000, txBytesPerSec: 500 })
})

test("a reader that throws leaves its metric a dash, never a zero", () => {
  const sampler = createHostSampler({
    now: () => 5_000,
    clock: () => 5_000,
    stat: () => null,
    cpus: () => {
      throw new Error("no cpu list")
    },
    memory: () => ({ total: 0, available: 0 }),
    network: () => null,
  })
  const first = sampler.sample(5_000)
  const second = sampler.sample(6_000)
  assert.equal(first.cpu, null)
  assert.equal(first.memory, null, "a zero total cannot answer a percent")
  assert.equal(second.network, null)
})

test("a stepped wall clock does not bend the rate, because the delta comes from a monotonic clock", () => {
  let wall = 1_000
  let stamp = 10_000
  let rx = 100
  const sampler = createHostSampler({
    now: () => wall,
    clock: () => stamp,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 500 }),
    network: () => ({ rx, tx: 50 }),
  })
  sampler.sample()
  wall -= 3_600_000
  stamp += 1_000
  rx = 3_100
  const sample = sampler.sample()
  assert.equal(sample.network?.rxBytesPerSec, 3_000, "one second of monotonic time passed, not minus an hour of wall clock")
  assert.equal(sample.at, new Date(wall).toISOString(), "the stamp still reports the wall clock the server saw")
})

test("network totals skip loopback and the container and bridge interfaces", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-net-"))
  const file = join(dir, "dev")
  writeFileSync(
    file,
    [
      "Inter-|   Receive                                                |  Transmit",
      " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
      "    lo: 999999 0 0 0 0 0 0 0 999999 0 0 0 0 0 0 0",
      "  eth0: 1200 0 0 0 0 0 0 0 300 0 0 0 0 0 0 0",
      "  eth1: 800 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0",
      "veth0a: 777777 0 0 0 0 0 0 0 777777 0 0 0 0 0 0 0",
      "docker0: 555555 0 0 0 0 0 0 0 555555 0 0 0 0 0 0 0",
      "br-1a2b: 333333 0 0 0 0 0 0 0 333333 0 0 0 0 0 0 0",
    ].join("\n"),
  )
  assert.deepEqual(readNetworkTotals(file), { rx: 2_000, tx: 500 }, "a container's traffic would otherwise be counted twice, once on veth and once on the bridge")
  assert.equal(readNetworkTotals(join(dir, "missing")), null)
})

test("meminfo counts MemAvailable, so page cache is not reported as used memory", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-mem-"))
  const file = join(dir, "meminfo")
  writeFileSync(
    file,
    ["MemTotal:       16384000 kB", "MemFree:         1000000 kB", "MemAvailable:    8192000 kB"].join("\n"),
  )
  assert.deepEqual(readMemoryReading(file), { total: 16_384_000 * 1024, available: 8_192_000 * 1024 }, "MemFree would call the page cache used and read twice as full")
  writeFileSync(file, ["MemTotal: 1000 kB", "MemFree: 400 kB"].join("\n"))
  assert.deepEqual(readMemoryReading(file), { total: 1000 * 1024, available: 400 * 1024 }, "a kernel without MemAvailable falls back to MemFree")
  assert.equal(readMemoryReading(join(dir, "missing")), null)
})

test("/proc/stat counts iowait as idle and softirq and steal as busy", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-stat-"))
  const file = join(dir, "stat")
  writeFileSync(
    file,
    ["cpu  100 10 50 1000 200 5 15 40 500 0", "cpu0 100 10 50 1000 200 5 15 40 500 0", "intr 12345 0 0 0"].join("\n"),
  )
  assert.deepEqual(readProcStat(file), { busy: 220, total: 1_420 }, "guest is already inside user, iowait is idle time, and softirq and steal are work the cpu did")
  assert.equal(readProcStat(join(dir, "missing")), null)
})

test("the ring keeps the newest hour in order and drops the oldest", () => {
  const ring = createHostRing(3)
  for (const second of [1, 2, 3, 4, 5]) ring.push(sampleAt(second))
  assert.equal(HOST_HISTORY_POINTS, 3_600, "an hour at one sample a second")
  assert.equal(ring.size(), 3, "the ring never outgrows its capacity")
  assert.deepEqual(ring.list().map((sample) => sample.at), [sampleAt(3).at, sampleAt(4).at, sampleAt(5).at], "the oldest samples leave the ring first")
})

test("since answers only what a tab has not seen, and an unreadable stamp costs the whole ring", () => {
  const ring = createHostRing(5)
  for (const second of [1, 2, 3]) ring.push(sampleAt(second))
  assert.equal(ring.since(null).length, 3, "a tab that holds nothing gets everything")
  assert.deepEqual(ring.since(sampleAt(1).at).map((sample) => sample.at), [sampleAt(2).at, sampleAt(3).at], "the point a tab already drew is not sent again")
  assert.equal(ring.since("not a time").length, 3, "a stamp the server cannot read is the same as asking for everything")
  ring.clear()
  assert.deepEqual(ring.list(), [], "a restart empties the ring, which is the empty chart and not an error")
})

test("the sampler carries ctrl's own process memory beside the host memory, and a failed read is a dash", () => {
  const sampler = createHostSampler({
    now: () => 1_000,
    clock: () => 1_000,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 400 }),
    network: () => ({ rx: 100, tx: 50 }),
    processMemory: () => ({ rss: 293_601_280.4, heapUsed: 104_857_600, external: 8_388_608.6 }),
  })
  const sample = sampler.sample(1_000)
  assert.deepEqual(sample.process, { rssBytes: 293_601_280, heapUsedBytes: 104_857_600, externalBytes: 8_388_609 })
  assert.ok((sample.process?.rssBytes ?? 0) > 0, "ctrl's own resident memory is a real byte count, not a zero placeholder")
  const live = createHostSampler({
    now: () => 1_000,
    clock: () => 1_000,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 400 }),
    network: () => ({ rx: 100, tx: 50 }),
  })
  assert.ok((live.sample(1_000).process?.rssBytes ?? 0) > 0, "the default reader is this process's own memory")
  const broken = createHostSampler({
    now: () => 1_000,
    clock: () => 1_000,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 400 }),
    network: () => ({ rx: 100, tx: 50 }),
    processMemory: () => {
      throw new Error("no process memory")
    },
  })
  assert.equal(broken.sample(1_000).process, null, "an unreadable process memory is null, never zero bytes")
  const zero = createHostSampler({
    now: () => 1_000,
    clock: () => 1_000,
    stat: trace(10, 1_000),
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1_000, available: 400 }),
    network: () => ({ rx: 100, tx: 50 }),
    processMemory: () => ({ rss: 0, heapUsed: 0, external: 0 }),
  })
  assert.equal(zero.sample(1_000).process, null, "a zero rss cannot answer a memory reading")
})

test("host samples round-trip cpu, memory, network and process through samples and buckets", () => {
  const db = openMemoryDb(":memory:")
  try {
    const sample: HostSample = {
      at: "2026-05-04T16:27:00.000Z",
      cpu: { percent: 25.5, cores: 8 },
      memory: { usedBytes: 512, totalBytes: 1_024, percent: 50 },
      network: { rxBytesPerSec: 1_200, txBytesPerSec: 300 },
      process: { rssBytes: 50_000, heapUsedBytes: 20_000, externalBytes: 3_000 },
    }
    insertHostSample(db, sample)
    assert.deepEqual(listHostSamples(db), [sample])
    const anchorMs = Date.parse("2026-05-04T16:26:00.000Z")
    const buckets = queryHostBuckets(db, { fromMs: anchorMs, toMs: anchorMs + 120_000, anchorMs, bucketMs: 5_000, bucketCount: 24 })
    const bucket = buckets[(Date.parse(sample.at) - anchorMs) / 5_000]
    assert.equal(bucket?.sampleCount, 1)
    assert.equal(bucket?.cpuPercent, 25.5)
    assert.equal(bucket?.memoryUsedBytes, 512)
    assert.equal(bucket?.memoryTotalBytes, 1_024)
    assert.equal(bucket?.memoryPercent, 50)
    assert.equal(bucket?.rxBytesPerSec, 1_200)
    assert.equal(bucket?.txBytesPerSec, 300)
    assert.equal(bucket?.rssBytes, 50_000)
  } finally {
    db.close()
  }
})

test("a failed host sample write retries once, throttles stderr and resumes on the next one second tick", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 })
  stopHostSampler()
  const db = openMemoryDb(":memory:")
  let failing = true
  let attempts = 0
  const proxy = {
    exec(sql: string) {
      if (failing) {
        attempts += 1
        throw new Error("disk full")
      }
      return db.exec(sql)
    },
    prepare(sql: string) {
      if (failing) {
        attempts += 1
        throw new Error("disk full")
      }
      return db.prepare(sql)
    },
  } as unknown as DatabaseSync
  const writes: string[] = []
  const originalWrite = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    writes.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    startHostSampling(() => proxy, fastReaders())
    await flushAsync()
    await flushAsync()
    assert.equal(attempts, 2, "one failed write is retried immediately exactly once")
    assert.equal(writes.length, 1)
    assert.equal(writes[0], "ctrl: host sample persist failed: disk full\n")
    assert.equal(listHostSamples(db).length, 0)
    assert.equal(HOST_PERSIST_LOG_INTERVAL_MS, 60_000)
    t.mock.timers.tick(HOST_SAMPLE_INTERVAL_MS + HOST_TICK_OFFSET_MS)
    await flushAsync()
    await flushAsync()
    assert.equal(attempts, 4, "the next tick tries again with its own single retry")
    assert.equal(writes.length, 1, "repeated failures within a minute are throttled")
    failing = false
    t.mock.timers.tick(HOST_SAMPLE_INTERVAL_MS + HOST_TICK_OFFSET_MS)
    await flushAsync()
    await flushAsync()
    assert.equal(listHostSamples(db).length, 1, "the next tick persists once the database accepts writes")
    failing = true
    t.mock.timers.tick(HOST_SAMPLE_INTERVAL_MS + HOST_TICK_OFFSET_MS)
    await flushAsync()
    await flushAsync()
    assert.equal(writes.length, 2, "a success resets the throttle so a new failure is reported")
    stopHostSampler()
    startHostSampling(() => proxy, fastReaders())
    await flushAsync()
    await flushAsync()
    assert.equal(writes.length, 3, "stopping resets the failure state too")
    stopHostSampler()
  } finally {
    stopHostSampler()
    t.mock.timers.reset()
    process.stderr.write = originalWrite
    db.close()
  }
})

test("an async sampler reads through promises and keeps cpu and network rates accurate", async () => {
  let stamp = 0
  let busy = 10
  let total = 1_000
  let rx = 100
  let tx = 50
  const sampler = createAsyncHostSampler({
    now: () => 1_000 + stamp,
    clock: () => stamp,
    stat: async () => Promise.resolve({ busy, total }),
    cpus: () => cpuTimes(0, 0),
    memory: async () => ({ total: 1_000, available: 500 }),
    network: async () => ({ rx, tx }),
    processMemory: async () => ({ rss: 100, heapUsed: 50, external: 10 }),
  })
  assert.equal((await sampler.sample()).cpu, null, "one async reading cannot be a rate")
  stamp += 1_000
  busy += 100
  total += 1_000
  rx += 3_000
  tx += 1_000
  const sample = await sampler.sample()
  assert.equal(sample.cpu?.percent, 10)
  assert.equal(sample.cpu?.cores, 1)
  assert.deepEqual(sample.network, { rxBytesPerSec: 3_000, txBytesPerSec: 1_000 })
  assert.deepEqual(sample.memory, { usedBytes: 500, totalBytes: 1_000, percent: 50 })
})

test("a slow sample never overlaps the next tick and a late timer realigns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_234 })
  stopHostSampler()
  let release: (value: { busy: number; total: number } | null) => void = () => undefined
  const slowStat = () => new Promise<{ busy: number; total: number } | null>((resolve) => { release = resolve })
  let statCalls = 0
  const readers = {
    ...fastReaders(),
    stat: () => {
      statCalls += 1
      return statCalls === 1 ? slowStat() : { busy: 2, total: 4 }
    },
  }
  try {
    startHostSampling(undefined, readers)
    await flushAsync()
    assert.equal(hostHistoryPoints().length, 0, "the opening sample is still waiting")
    t.mock.timers.tick(1_000)
    await flushAsync()
    assert.equal(hostHistoryPoints().length, 0, "a timer that fires while a sample is in flight does not start a second one")
    release({ busy: 1, total: 2 })
    await flushAsync()
    assert.equal(hostHistoryPoints().length, 1, "the completed sample lands once")
    assert.equal(statCalls, 1, "only one read was in flight")
    t.mock.timers.tick(nextHostTickAt(2_234) - 2_234)
    await flushAsync()
    assert.equal(hostHistoryPoints().length, 2, "the next aligned tick still samples")
  } finally {
    stopHostSampler()
    t.mock.timers.reset()
  }
})

test("nextHostTickAt lands just after the next whole second with a safety offset", () => {
  assert.equal(HOST_TICK_OFFSET_MS, 20, "the offset keeps a 1ms early timer inside the intended second")
  assert.equal(nextHostTickAt(0), 1_020, "zero moves to the first whole second plus the offset")
  assert.equal(nextHostTickAt(1_000), 2_020, "an exact whole second moves to the next one, never itself")
  assert.equal(nextHostTickAt(1), 1_020)
  assert.equal(nextHostTickAt(999), 1_020)
  assert.equal(nextHostTickAt(1_001), 2_020)
  assert.equal(nextHostTickAt(1_500), 2_020)
  assert.equal(nextHostTickAt(1_999), 2_020)
  assert.equal(nextHostTickAt(12_345), 13_020)
  assert.equal(Math.floor(nextHostTickAt(12_345) / 1_000), 13, "the target stays inside the next whole second bucket")
})

test("aligned ticks fill 300 consecutive whole second buckets without holes or duplicates", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_234 })
  stopHostSampler()
  try {
    startHostSampling(undefined, fastReaders())
    await flushAsync()
    const firstDelay = nextHostTickAt(1_234) - 1_234
    t.mock.timers.tick(firstDelay)
    await flushAsync()
    for (let step = 1; step < 300; step += 1) {
      t.mock.timers.tick(HOST_SAMPLE_INTERVAL_MS)
      await flushAsync()
    }
    t.mock.timers.tick(300_000 - firstDelay - 299 * HOST_SAMPLE_INTERVAL_MS)
    await flushAsync()
    const points = hostHistoryPoints()
    assert.equal(points.length, 301, "the opening tick plus one tick per whole second over 300 seconds")
    const stamps = points.map((sample) => Date.parse(sample.at))
    const buckets = stamps.map((stamp) => Math.floor(stamp / 1_000))
    assert.equal(stamps[0], 1_234, "the opening sample keeps the real start time")
    assert.ok(stamps.slice(1).every((stamp) => stamp % 1_000 === HOST_TICK_OFFSET_MS), "every later sample lands just after a whole second boundary")
    assert.equal(buckets[0], 1, "the opening sample occupies the partial second it started in")
    for (let index = 1; index < buckets.length; index += 1) {
      assert.equal(buckets[index], buckets[index - 1] + 1, `samples ${index - 1} and ${index} land in consecutive whole second buckets`)
    }
    assert.equal(new Set(buckets).size, 301, "no two samples share a bucket")
    assert.deepEqual(buckets.slice(1), Array.from({ length: 300 }, (_, index) => index + 2), "300 adjacent boundary samples cover 300 distinct whole seconds without holes")
  } finally {
    stopHostSampler()
    t.mock.timers.reset()
  }
})

test("a timer that fires 430ms late still realigns the next tick to a whole second boundary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_234 })
  stopHostSampler()
  try {
    startHostSampling(undefined, fastReaders())
    await flushAsync()
    t.mock.timers.setTime(2_430)
    t.mock.timers.tick(0)
    await flushAsync()
    assert.deepEqual(hostHistoryPoints().map((sample) => Date.parse(sample.at)), [1_234, 2_430], "the boundary tick fires late at 2430ms and still lands in the second bucket")
    t.mock.timers.tick(589)
    await flushAsync()
    assert.equal(hostHistoryPoints().length, 2, "the next tick waits for the next boundary instead of one second after the late callback")
    t.mock.timers.tick(1)
    await flushAsync()
    assert.deepEqual(hostHistoryPoints().map((sample) => Date.parse(sample.at)), [1_234, 2_430, 3_020], "the following tick lands just after the 3000ms boundary")
  } finally {
    stopHostSampler()
    t.mock.timers.reset()
  }
})

test("the boundary offset leaves headroom after the second changes so a 1ms early timer cannot hit the old bucket", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_234 })
  stopHostSampler()
  try {
    startHostSampling(undefined, fastReaders())
    await flushAsync()
    t.mock.timers.tick(784)
    await flushAsync()
    assert.equal(hostHistoryPoints().length, 1, "2018ms is still before the offset target")
    t.mock.timers.tick(1)
    await flushAsync()
    assert.equal(hostHistoryPoints().length, 1, "2019ms is 1ms before the offset target and still no early tick")
    t.mock.timers.tick(1)
    await flushAsync()
    assert.deepEqual(hostHistoryPoints().slice(1).map((sample) => Date.parse(sample.at)), [2_020], "the first scheduled tick lands 20ms inside the next second")
    t.mock.timers.tick(1_000)
    await flushAsync()
    assert.deepEqual(hostHistoryPoints().map((sample) => Math.floor(Date.parse(sample.at) / 1_000)), [1, 2, 3], "consecutive buckets with no duplicate")
  } finally {
    stopHostSampler()
    t.mock.timers.reset()
  }
})

test("sampling persists each tick to the bound database on a one second clock", async () => {
  stopHostSampler()
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(HOST_SAMPLE_INTERVAL_MS, 1_000)
    startHostSampling(() => db, fastReaders())
    await waitFor(() => listHostSamples(db).length >= 1)
    const rows = listHostSamples(db)
    assert.ok(rows.length >= 1, "the opening tick lands in host_samples")
    assert.equal(rows.at(-1)?.at, latestHostSample()?.at, "the persisted sample matches the live tick")
    stopHostSampler()
  } finally {
    db.close()
  }
})

test("history samples stay frozen between ticks and the live sample follows the newest tick only", async () => {
  stopHostSampler()
  startHostSampling(undefined, fastReaders())
  await waitFor(() => hostHistoryPoints().length >= 1)
  const first = hostHistoryPoints()
  const firstAt = first[0].at
  const liveFirst = latestHostSample()
  assert.equal(liveFirst?.at, firstAt, "the opening history point is the live snapshot of that tick")
  await new Promise((resolve) => setTimeout(resolve, 2_300))
  const held = hostHistoryPoints()
  assert.ok(held.length >= 2, "the timer added ticks after the page asked")
  assert.deepEqual(held[0], first[0], "an older history point is never rewritten")
  assert.equal(held[0].at, firstAt)
  const live = latestHostSample()
  assert.equal(live?.at, held[held.length - 1].at, "the live reading is the newest tick snapshot")
  const repeated = hostHistoryPoints()
  assert.deepEqual(repeated.map((sample) => sample.at), held.map((sample) => sample.at), "reading history appends nothing and changes no tail")
  stopHostSampler()
})

test("the server fills the ring on its own clock, with no page asking", async () => {
  stopHostSampler()
  startHostSampling(undefined, fastReaders())
  await waitFor(() => hostHistoryPoints().length >= 1)
  const first = hostHistoryPoints()
  assert.equal(first.length, 1, "a fresh server starts its ring on the reading it takes at boot")
  await new Promise((resolve) => setTimeout(resolve, 2_300))
  const held = hostHistoryPoints()
  assert.ok(held.length >= 2, `the timer keeps sampling with nobody watching (saw ${held.length})`)
  assert.equal(held[0].at, first[0].at, "the ring is in the order it was sampled")
  stopHostSampler()
  startHostSampling(undefined, fastReaders())
  await waitFor(() => hostHistoryPoints().length >= 1)
  const restarted = hostHistoryPoints()
  assert.equal(restarted.length, 1, "stopping clears the ring, so a restarted server opens empty rather than on stale points")
  stopHostSampler()
})
