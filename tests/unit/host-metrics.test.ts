import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createHostSampler, readNetworkTotals } from "../../src/server/host-metrics.ts"

function cpuTimes(busy: number, idle: number) {
  return [{ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }]
}

test("a cold sampler answers memory and leaves cpu and network as dashes", () => {
  const sampler = createHostSampler({
    now: () => 1_000,
    cpus: () => cpuTimes(10, 990),
    memory: () => ({ total: 1000, free: 400 }),
    network: () => ({ rx: 100, tx: 50 }),
  })
  const sample = sampler.sample(1_000)
  assert.equal(sample.cpu, null, "one reading cannot be a rate")
  assert.equal(sample.network, null, "one reading cannot be a rate")
  assert.deepEqual(sample.memory, { usedBytes: 600, totalBytes: 1000, percent: 60 })
  assert.equal(sample.at, new Date(1_000).toISOString())
})

test("the second reading turns cpu and network counters into rates", () => {
  let total = 10
  let idle = 990
  let rx = 100
  let tx = 50
  const sampler = createHostSampler({
    now: () => 2_000,
    cpus: () => cpuTimes(total, idle),
    memory: () => ({ total: 1000, free: 500 }),
    network: () => ({ rx, tx }),
  })
  sampler.sample(1_000)
  total = 110
  idle = 1_890
  rx = 3_100
  tx = 1_050
  const sample = sampler.sample(2_000)
  assert.equal(sample.cpu?.percent, 10, "100 busy of 1000 total is 10%")
  assert.equal(sample.cpu?.cores, 1)
  assert.deepEqual(sample.network, { rxBytesPerSec: 3_000, txBytesPerSec: 1_000 })
  assert.deepEqual(sample.memory, { usedBytes: 500, totalBytes: 1000, percent: 50 })
})

test("a reader that throws leaves its metric a dash, never a zero", () => {
  const sampler = createHostSampler({
    now: () => 5_000,
    cpus: () => {
      throw new Error("no cpu list")
    },
    memory: () => ({ total: 0, free: 0 }),
    network: () => null,
  })
  const first = sampler.sample(5_000)
  const second = sampler.sample(6_000)
  assert.equal(first.cpu, null)
  assert.equal(first.memory, null, "a zero total cannot answer a percent")
  assert.equal(second.network, null)
})

test("network totals skip the loopback and read the byte columns", () => {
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
    ].join("\n"),
  )
  assert.deepEqual(readNetworkTotals(file), { rx: 2_000, tx: 500 })
  assert.equal(readNetworkTotals(join(dir, "missing")), null)
})
