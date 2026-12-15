import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createHostRing, createHostSampler, hostHistoryPoints, readMemoryReading, readNetworkTotals, readProcStat, stopHostSampler, HOST_HISTORY_POINTS } from "../../src/server/host-metrics.ts"
import type { HostSample } from "../../src/server/host-metrics.ts"

function sampleAt(second: number): HostSample {
  return { at: new Date(1_000_000 + second * 1_000).toISOString(), cpu: null, memory: null, network: null, process: null }
}

function cpuTimes(busy: number, idle: number) {
  return [{ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }]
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

test("the server fills the ring on its own clock, with no page asking", async () => {
  stopHostSampler()
  const first = hostHistoryPoints()
  assert.equal(first.length, 1, "a fresh server starts its hour on the reading it takes at boot")
  await new Promise((resolve) => setTimeout(resolve, 2_200))
  const held = hostHistoryPoints()
  assert.ok(held.length >= 3, `the timer keeps sampling with nobody watching (saw ${held.length})`)
  assert.equal(held[0].at, first[0].at, "the ring is in the order it was sampled")
  stopHostSampler()
  assert.equal(hostHistoryPoints().length, 1, "stopping clears the ring, so a restarted server opens empty rather than on stale points")
  stopHostSampler()
})
