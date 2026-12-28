import assert from "node:assert/strict"
import { chmodSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { MachineService } from "../../src/machines/service.ts"
import {
  DARWIN_METRICS_SCRIPT,
  MACHINE_METRICS_CACHE_TTL_MS,
  MACHINE_METRICS_DARWIN_SSH_TIMEOUT_MS,
  MACHINE_METRICS_FAILURE_MAX_MS,
  MACHINE_METRICS_FAILURE_TTL_MS,
  MACHINE_METRICS_MAX_CONCURRENT,
  MACHINE_METRICS_SSH_TIMEOUT_MS,
  REMOTE_METRICS_SCRIPT,
  computeCpuPercent,
  computeNetRates,
  createMachineMetricsCollector,
  isDarwinMachine,
  memoryMetrics,
  parseCpuStat,
  parseDarwinCpuUsage,
  parseDarwinMemory,
  parseDarwinMetrics,
  parseDarwinMetricsReadings,
  parseDarwinNetStat,
  parseMemInfo,
  parseNetDev,
  parseRemoteMetrics,
  parseRemoteMetricsReadings,
  remoteMetricsScriptFor,
  type MachineMetricsSample,
} from "../../src/machines/metrics.ts"
import { machineFailure } from "../../src/machines/ssh.ts"
import type { Machine } from "../../src/shared/machine-types.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

const REMOTE_SCRIPT_SAMPLE = [
  "__CTRL_METRICS__",
  "__T1__",
  "1000000000",
  "__STAT1__",
  "cpu  100 0 100 700 100 0 0 0 0 0",
  "cpu0 100 0 100 700 100 0 0 0 0 0",
  "__NET1__",
  "Inter-|   Receive                                                |  Transmit",
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
  "    lo: 999999 1 0 0 0 0 0 0 999999 1 0 0 0 0 0 0",
  "  eth0: 1000 10 0 0 0 0 0 0 500 5 0 0 0 0 0 0",
  "__MEM__",
  "MemTotal:       1000 kB",
  "MemFree:        100 kB",
  "MemAvailable:   400 kB",
  "__T2__",
  "2000000000",
  "__STAT2__",
  "cpu  150 0 130 900 120 0 0 0 0 0",
  "__NET2__",
  "Inter-|   Receive                                                |  Transmit",
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
  "    lo: 1999999 1 0 0 0 0 0 0 1999999 1 0 0 0 0 0 0",
  "  eth0: 3000 20 0 0 0 0 0 0 1500 15 0 0 0 0 0 0",
  "__END__",
].join("\n")

const DARWIN_TOTAL_BYTES = 32 * 1024 * 1024 * 1024
const DARWIN_USED_BYTES = (861228 + 165657 + 97798) * 16384

const DARWIN_SCRIPT_SAMPLE = [
  "__CTRL_METRICS__",
  "__NET1__",
  "Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll",
  "lo0        16384 <Link#1>                       1000     0     900000     1000     0     900000     0",
  "en0        1500  <Link#14>   <mac>                 100     0      10000       50     0       5000     0",
  "en0        1500  192.168.8   192.168.8.118         100     -      10000       50     -       5000     -",
  "en1        1500  <Link#15>   <mac>                  10     0       2000        5     0       1000     0",
  "awdl0      1500  <Link#16>   <mac>                   2     0       5000        2     0       5000     0",
  "utun3      1500  <Link#17>   <mac>                  99     0      99999       99     0      99999     0",
  "anpi0      1500  <Link#4>    <mac>                   0     0          0        0     0          0     0",
  "bridge0    1500  <Link#18>   <mac>                  50     0      50000       50     0      50000     0",
  "en0        1500  fe80::1      fe80:1::1             100     -      10000       50     -       5000     -",
  "__T1__",
  "1000000000000000",
  "__TOP__",
  "Processes: 920 total, 2 running, 918 sleeping, 4029 threads",
  "CPU usage: 2.96% user, 12.10% sys, 84.93% idle",
  "__VM__",
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                                    17937.",
  "Pages active:                                 861228.",
  "Pages inactive:                               893968.",
  "Pages speculative:                              8407.",
  "Pages throttled:                                   0.",
  "Pages wired down:                             165657.",
  "Pages purgeable:                               23004.",
  "Pages occupied by compressor:                  97798.",
  "__MEM__",
  String(DARWIN_TOTAL_BYTES),
  "__T2__",
  "1000001500000000",
  "__NET2__",
  "Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll",
  "lo0        16384 <Link#1>                       2000     0    1800000     2000     0    1800000     0",
  "en0        1500  <Link#14>   <mac>                 200     0      25000       90     0      12500     0",
  "en1        1500  <Link#15>   <mac>                  10     0       2000        5     0       1000     0",
  "__END__",
].join("\n")

let sshd: SshdFixture | undefined

test("proc stat parser sums busy and idle counters and rejects malformed input", () => {
  const parsed = parseCpuStat("cpu  10 2 3 70 5 1 4 5 0 0\ncpu0 1 1 1 1 1 1 1 1 0 0")
  assert.deepEqual(parsed, { busy: 10 + 2 + 3 + 1 + 4 + 5, total: 10 + 2 + 3 + 1 + 4 + 5 + 70 + 5 })
  assert.equal(parseCpuStat("intr 123"), null)
  assert.equal(parseCpuStat("cpu  a b c d"), null)
})

test("meminfo parser prefers MemAvailable and falls back to MemFree", () => {
  assert.deepEqual(parseMemInfo("MemTotal: 2048 kB\nMemFree: 100 kB\nMemAvailable: 1024 kB\n"), {
    totalBytes: 2048 * 1024,
    availableBytes: 1024 * 1024,
  })
  assert.deepEqual(parseMemInfo("MemTotal: 2048 kB\nMemFree: 512 kB\n"), {
    totalBytes: 2048 * 1024,
    availableBytes: 512 * 1024,
  })
  assert.equal(parseMemInfo("MemFree: 1 kB"), null)
  assert.equal(parseMemInfo(""), null)
})

test("netdev parser aggregates physical interfaces, skips loopback and virtual bridges, and keeps zero traffic", () => {
  const parsed = parseNetDev([
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    "    lo: 9999 1 0 0 0 0 0 0 9999 1 0 0 0 0 0 0",
    "  eth0: 100 1 0 0 0 0 0 0 40 1 0 0 0 0 0 0",
    "  eth1: 200 1 0 0 0 0 0 0 60 1 0 0 0 0 0 0",
    " veth3: 500 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0",
    "docker0: 500 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0",
    " br-abc: 500 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0",
  ].join("\n"))
  assert.deepEqual(parsed, { rx: 300, tx: 100 })
  assert.deepEqual(parseNetDev("eth0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0"), { rx: 0, tx: 0 })
  assert.equal(parseNetDev("lo: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0"), null)
  assert.equal(parseNetDev("garbage"), null)
})

test("cpu percent needs two readings and treats reset, zero delta and overflow as unavailable", () => {
  assert.equal(computeCpuPercent(null, { busy: 10, total: 100 }), null)
  assert.equal(computeCpuPercent({ busy: 10, total: 100 }, null), null)
  assert.equal(computeCpuPercent({ busy: 10, total: 100 }, { busy: 40, total: 200 }), 30)
  assert.equal(computeCpuPercent({ busy: 10, total: 100 }, { busy: 5, total: 200 }), null)
  assert.equal(computeCpuPercent({ busy: 10, total: 100 }, { busy: 10, total: 100 }), null)
  assert.equal(computeCpuPercent({ busy: 10, total: 100 }, { busy: 500, total: 200 }), 100)
})

test("network rate computes bytes per second, keeps zero traffic and rejects resets and bad intervals", () => {
  assert.equal(computeNetRates(null, { rx: 10, tx: 10 }, 1000), null)
  assert.equal(computeNetRates({ rx: 0, tx: 0 }, null, 1000), null)
  assert.deepEqual(computeNetRates({ rx: 100, tx: 50 }, { rx: 1100, tx: 550 }, 2000), { rxBps: 500, txBps: 250 })
  assert.deepEqual(computeNetRates({ rx: 100, tx: 50 }, { rx: 100, tx: 50 }, 1000), { rxBps: 0, txBps: 0 })
  assert.equal(computeNetRates({ rx: 100, tx: 50 }, { rx: 90, tx: 60 }, 1000), null)
  assert.equal(computeNetRates({ rx: 100, tx: 50 }, { rx: 200, tx: 40 }, 1000), null)
  assert.equal(computeNetRates({ rx: 100, tx: 50 }, { rx: 200, tx: 100 }, 0), null)
  assert.equal(computeNetRates({ rx: 100, tx: 50 }, { rx: 200, tx: 100 }, Number.NaN), null)
})

test("memory metrics derive used bytes and avoid negative usage", () => {
  assert.deepEqual(memoryMetrics({ totalBytes: 1000, availableBytes: 400 }), { usedBytes: 600, totalBytes: 1000, percent: 60 })
  assert.deepEqual(memoryMetrics({ totalBytes: 1000, availableBytes: 1200 }), { usedBytes: 0, totalBytes: 1000, percent: 0 })
  assert.equal(memoryMetrics(null), null)
  assert.equal(memoryMetrics({ totalBytes: 0, availableBytes: 0 }), null)
})

test("remote output parses two snapshots into cpu, memory and net rates without exposing extra output", () => {
  const readings = parseRemoteMetricsReadings(REMOTE_SCRIPT_SAMPLE)
  assert.ok(readings)
  assert.equal(readings.stat1?.total, 1000)
  assert.equal(readings.stat2?.total, 1300)
  const sample = parseRemoteMetrics(REMOTE_SCRIPT_SAMPLE, 1_700_000_000_000)
  assert.ok(sample)
  assert.equal(sample.available, true)
  assert.equal(sample.sampledAt, new Date(1_700_000_000_000).toISOString())
  assert.equal(sample.cpuPercent, 26.7)
  assert.equal(sample.memTotalBytes, 1000 * 1024)
  assert.equal(sample.memUsedBytes, 600 * 1024)
  assert.equal(sample.memPercent, 60)
  assert.equal(sample.netRxBps, 2000)
  assert.equal(sample.netTxBps, 1000)
  const malformed = parseRemoteMetrics("hello\nssh: nothing", 1)
  assert.equal(malformed, null)
  const empty = parseRemoteMetrics("__CTRL_METRICS__\n__END__\n", 1)
  assert.equal(empty, null)
})

test("remote output falls back to the script delay when timestamps are unusable", () => {
  const broken = REMOTE_SCRIPT_SAMPLE.replace("1000000000", "0").replace("2000000000", "%N")
  const sample = parseRemoteMetrics(broken, 1)
  assert.ok(sample)
  assert.equal(sample.cpuPercent, 26.7)
  assert.equal(sample.netRxBps, 2000)
  assert.equal(sample.netTxBps, 1000)
})

test("darwin cpu parser handles labeled percentages, spacing and missing or malformed samples", () => {
  assert.equal(parseDarwinCpuUsage("Processes: 920 total\nCPU usage: 2.96% user, 12.10% sys, 84.93% idle\n"), 15.1)
  assert.equal(parseDarwinCpuUsage("CPU usage: 5% user, 5% sys, 90% idle"), 10)
  assert.equal(parseDarwinCpuUsage("  cpu usage: 10% user, 5% sys  "), 15)
  assert.equal(parseDarwinCpuUsage("CPU usage: 150% user, 5% sys, 145% idle"), null)
  assert.equal(parseDarwinCpuUsage("Processes: 1 total"), null)
  assert.equal(parseDarwinCpuUsage("CPU usage: unavailable"), null)
  assert.equal(parseDarwinCpuUsage(""), null)
})

test("darwin memory parser reads vm_stat pages and hw.memsize with safe fallbacks", () => {
  const vm = DARWIN_SCRIPT_SAMPLE.slice(DARWIN_SCRIPT_SAMPLE.indexOf("__VM__\n"), DARWIN_SCRIPT_SAMPLE.indexOf("__MEM__\n"))
  const memory = parseDarwinMemory(vm, String(DARWIN_TOTAL_BYTES))
  assert.deepEqual(memory, { totalBytes: DARWIN_TOTAL_BYTES, availableBytes: DARWIN_TOTAL_BYTES - DARWIN_USED_BYTES })
  const fallback = parseDarwinMemory([
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free: 100.",
    "Pages inactive: 200.",
    "Pages speculative: 50.",
  ].join("\n"), String(16384 * 1000))
  assert.deepEqual(fallback, { totalBytes: 16384 * 1000, availableBytes: (100 + 200 + 50) * 16384 })
  assert.equal(parseDarwinMemory("Pages active: 1.", String(DARWIN_TOTAL_BYTES)), null)
  assert.equal(parseDarwinMemory(vm, "error"), null)
  assert.equal(parseDarwinMemory(vm, "0"), null)
  assert.equal(parseDarwinMemory("", ""), null)
  const clamped = parseDarwinMemory([
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages active: 1000.",
    "Pages wired down: 1000.",
  ].join("\n"), String(16384 * 100))
  assert.deepEqual(clamped, { totalBytes: 16384 * 100, availableBytes: 0 })
})

test("darwin netstat parser aggregates physical interfaces once and ignores virtual, loopback and malformed rows", () => {
  const text = DARWIN_SCRIPT_SAMPLE.slice(DARWIN_SCRIPT_SAMPLE.indexOf("__NET1__\n"), DARWIN_SCRIPT_SAMPLE.indexOf("__T1__\n"))
  assert.deepEqual(parseDarwinNetStat(text), { rx: 12000, tx: 6000 })
  assert.equal(parseDarwinNetStat("netstat: permission denied"), null)
  assert.equal(parseDarwinNetStat("lo0 16384 <Link#1> 1 0 999 1 0 999 0"), null)
  assert.equal(parseDarwinNetStat("en0 1500 <Link#14> <mac> not numbers"), null)
})

test("darwin metrics sample parses cpu, memory and real-interval network rates into one payload", () => {
  const readings = parseDarwinMetricsReadings(DARWIN_SCRIPT_SAMPLE)
  assert.ok(readings)
  assert.equal(readings.cpuPercent, 15.1)
  assert.deepEqual(readings.net1, { rx: 12000, tx: 6000 })
  assert.deepEqual(readings.net2, { rx: 27000, tx: 13500 })
  assert.equal(readings.t1, 1000000000000000)
  assert.equal(readings.t2, 1000001500000000)
  const sample = parseDarwinMetrics(DARWIN_SCRIPT_SAMPLE, 1_700_000_000_000)
  assert.ok(sample)
  assert.equal(sample.available, true)
  assert.equal(sample.sampledAt, new Date(1_700_000_000_000).toISOString())
  assert.equal(sample.cpuPercent, 15.1)
  assert.equal(sample.memUsedBytes, DARWIN_USED_BYTES)
  assert.equal(sample.memTotalBytes, DARWIN_TOTAL_BYTES)
  assert.equal(sample.memPercent, 53.6)
  assert.equal(sample.netRxBps, 10000)
  assert.equal(sample.netTxBps, 5000)
  assert.equal(sample.error, null)
  assert.equal(JSON.stringify(sample).includes("192.168.8"), false)
})

test("darwin metrics keep partial samples usable and reject errors, missing baseline and counter resets safely", () => {
  const noNet2 = DARWIN_SCRIPT_SAMPLE.slice(0, DARWIN_SCRIPT_SAMPLE.indexOf("__NET2__")) + "__NET2__\n__END__\n"
  const baseline = parseDarwinMetrics(noNet2, 1)
  assert.ok(baseline)
  assert.equal(baseline.available, true)
  assert.equal(baseline.cpuPercent, 15.1)
  assert.equal(baseline.netRxBps, null)
  assert.equal(baseline.netTxBps, null)
  const resetText = DARWIN_SCRIPT_SAMPLE.replace("en0        1500  <Link#14>   <mac>                 200     0      25000       90     0      12500     0", "en0        1500  <Link#14>   <mac>                 200     0       9000       90     0      12000     0")
  const reset = parseDarwinMetrics(resetText, 1)
  assert.ok(reset)
  assert.equal(reset.available, true)
  assert.equal(reset.netRxBps, null)
  assert.equal(reset.netTxBps, null)
  const noCpu = DARWIN_SCRIPT_SAMPLE.replace("CPU usage: 2.96% user, 12.10% sys, 84.93% idle", "CPU usage: unavailable")
  const withoutCpu = parseDarwinMetrics(noCpu, 1)
  assert.ok(withoutCpu)
  assert.equal(withoutCpu.available, true)
  assert.equal(withoutCpu.cpuPercent, null)
  assert.equal(withoutCpu.memPercent, 53.6)
  const noMem = DARWIN_SCRIPT_SAMPLE.replace("page size of 16384 bytes", "page size unknown")
  const withoutMem = parseDarwinMetrics(noMem, 1)
  assert.ok(withoutMem)
  assert.equal(withoutMem.available, true)
  assert.equal(withoutMem.memPercent, null)
  assert.equal(parseDarwinMetrics("__CTRL_METRICS__\n__END__\n", 1), null)
  const emptyMarkers = parseDarwinMetrics("__CTRL_METRICS__\n__TOP__\nnot a top sample\n__END__\n", 1)
  assert.ok(emptyMarkers)
  assert.equal(emptyMarkers.available, false)
  assert.equal(emptyMarkers.error, "UNAVAILABLE")
  assert.equal(parseDarwinMetrics("ssh: connection reset", 1), null)
  assert.equal(parseDarwinMetrics("", 1), null)
})

test("darwin machines select the single read-only darwin script and longer hard timeout without changing linux", () => {
  const mac = darwinMachine("mach-darwin")
  assert.equal(isDarwinMachine(mac), true)
  assert.equal(isDarwinMachine({ ...mac, health: { checkedAt: "2026-01-01T00:00:00.000Z", os: "linux" } }), false)
  assert.equal(isDarwinMachine(remoteMachine("mach-linux")), false)
  assert.equal(remoteMetricsScriptFor(mac), DARWIN_METRICS_SCRIPT)
  assert.equal(remoteMetricsScriptFor(remoteMachine("mach-linux")), REMOTE_METRICS_SCRIPT)
  assert.match(DARWIN_METRICS_SCRIPT, /netstat -ibn/)
  assert.match(DARWIN_METRICS_SCRIPT, /top -l 1 -n 0/)
  assert.match(DARWIN_METRICS_SCRIPT, /vm_stat/)
  assert.match(DARWIN_METRICS_SCRIPT, /sysctl -n hw\.memsize/)
  assert.match(DARWIN_METRICS_SCRIPT, /LC_ALL=C/)
  assert.equal(DARWIN_METRICS_SCRIPT.split("netstat -ibn").length - 1, 2)
  assert.equal(DARWIN_METRICS_SCRIPT.includes("/proc/"), false)
  assert.equal(/(?:^|\n)\s*(?:sudo|rm|mv|cp|touch|mkdir|tee)\b/u.test(DARWIN_METRICS_SCRIPT), false)
  assert.equal(MACHINE_METRICS_SSH_TIMEOUT_MS, 5000)
  assert.equal(MACHINE_METRICS_DARWIN_SSH_TIMEOUT_MS, 9000)
})

function remoteMachine(id: string, state: Machine["state"] = "online", disabled = false): Machine {
  return {
    id,
    name: id,
    kind: "ssh",
    host: "127.0.0.1",
    port: 22,
    username: "root",
    credentialRef: "auth://local",
    tags: [],
    policy: { disabled, allowedRoleIds: [] },
    state,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

function darwinMachine(id: string): Machine {
  return {
    ...remoteMachine(id),
    health: { checkedAt: "2026-01-01T00:00:00.000Z", os: "Darwin", arch: "arm64", home: "/Users/zheng", shell: "/bin/zsh" },
  }
}

function sampleOf(cpuPercent: number): MachineMetricsSample {
  return {
    available: true,
    sampledAt: "2026-01-01T00:00:00.000Z",
    cpuPercent,
    memUsedBytes: 100,
    memTotalBytes: 200,
    memPercent: 50,
    netRxBps: 10,
    netTxBps: 5,
    error: null,
  }
}

test("collector caches samples per machine for the ttl and deduplicates concurrent calls", async () => {
  let now = 10_000
  let localCalls = 0
  let release: (value: MachineMetricsSample) => void = () => {}
  let remoteCalls = 0
  const collector = createMachineMetricsCollector({
    ctrlRoot: "/tmp/none",
    now: () => now,
    cacheTtlMs: 100,
    sampleLocal: () => {
      localCalls += 1
      return sampleOf(localCalls)
    },
    sampleRemote: () => {
      remoteCalls += 1
      return new Promise<MachineMetricsSample>((resolve) => {
        release = resolve
      })
    },
  })
  const local = { ...remoteMachine("local"), kind: "local" as const, state: "online" as const, credentialRef: undefined }
  const first = await collector.sample(local)
  const second = await collector.sample(local)
  assert.equal(localCalls, 1)
  assert.equal(first, second)
  now += 50
  await collector.sample(local)
  assert.equal(localCalls, 1)
  now += 101
  await collector.sample(local)
  assert.equal(localCalls, 2)

  const remote = darwinMachine("mach-cache")
  const pendingA = collector.sample(remote)
  const pendingB = collector.sample(remote)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(remoteCalls, 1)
  release(sampleOf(7))
  const [a, b] = await Promise.all([pendingA, pendingB])
  assert.equal(a.cpuPercent, 7)
  assert.equal(b.cpuPercent, 7)
  assert.equal(collector.ttlMs, 100)
  assert.equal(MACHINE_METRICS_CACHE_TTL_MS, 800)
  assert.equal(MACHINE_METRICS_FAILURE_TTL_MS, 1500)
  assert.equal(MACHINE_METRICS_FAILURE_MAX_MS, 8000)
  assert.equal(MACHINE_METRICS_SSH_TIMEOUT_MS, 5000)
  assert.equal(MACHINE_METRICS_MAX_CONCURRENT, 4)
})

test("collector bounds ssh concurrency, times out slow samples and normalizes failures", async () => {
  let active = 0
  let peak = 0
  const releases: Array<() => void> = []
  const collector = createMachineMetricsCollector({
    ctrlRoot: "/tmp/none",
    cacheTtlMs: 0,
    maxConcurrent: 1,
    sshTimeoutMs: 40,
    sampleRemote: (machine) => {
      if (machine.id === "mach-slow") return new Promise<MachineMetricsSample>(() => {})
      if (machine.id === "mach-fail") return Promise.reject(machineFailure("MACHINE_OFFLINE", "secret stderr host key"))
      active += 1
      peak = Math.max(peak, active)
      return new Promise<MachineMetricsSample>((resolve) => {
        releases.push(() => {
          active -= 1
          resolve(sampleOf(active))
        })
      })
    },
  })
  const one = collector.sample(remoteMachine("mach-1"))
  const two = collector.sample(remoteMachine("mach-2"))
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(peak, 1)
  assert.equal(releases.length, 1)
  releases.shift()?.()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(releases.length, 1)
  releases.shift()?.()
  await Promise.all([one, two])
  assert.equal(peak, 1, "ssh concurrency stays within the configured limit")

  const started = Date.now()
  const timed = await collector.sample(remoteMachine("mach-slow"))
  assert.equal(timed.available, false)
  assert.equal(timed.error, "TIMEOUT")
  assert.ok(Date.now() - started < 500, "timeout returns promptly")

  const failed = await collector.sample(remoteMachine("mach-fail"))
  assert.equal(failed.available, false)
  assert.equal(failed.error, "OFFLINE")
  assert.equal(JSON.stringify(failed).includes("secret stderr"), false, "ssh stderr never reaches the metrics payload")
})

test("collector applies the longer darwin timeout while keeping linux shorter and deduping concurrent calls", async () => {
  let calls = 0
  const collector = createMachineMetricsCollector({
    ctrlRoot: "/tmp/none",
    cacheTtlMs: 0,
    sshTimeoutMs: 30,
    darwinSshTimeoutMs: 220,
    sampleRemote: () => {
      calls += 1
      return new Promise<MachineMetricsSample>(() => {})
    },
  })
  const started = Date.now()
  const [first, second] = await Promise.all([collector.sample(darwinMachine("mach-darwin-slow")), collector.sample(darwinMachine("mach-darwin-slow"))])
  const darwinElapsed = Date.now() - started
  assert.equal(calls, 1, "concurrent darwin requests share one in-flight sample")
  assert.equal(first.error, "TIMEOUT")
  assert.equal(second.error, "TIMEOUT")
  assert.ok(darwinElapsed >= 170, `darwin timeout waited ${darwinElapsed}ms`)
  const linuxStarted = Date.now()
  const linux = await collector.sample(remoteMachine("mach-linux-slow"))
  const linuxElapsed = Date.now() - linuxStarted
  assert.equal(linux.error, "TIMEOUT")
  assert.ok(linuxElapsed < 170, `linux timeout returned in ${linuxElapsed}ms`)
})

test("offline and disabled machines skip ssh sampling", async () => {
  let calls = 0
  const collector = createMachineMetricsCollector({
    ctrlRoot: "/tmp/none",
    sampleRemote: async () => {
      calls += 1
      return sampleOf(1)
    },
  })
  const offline = await collector.sample(remoteMachine("mach-offline", "offline"))
  const disabled = await collector.sample(remoteMachine("mach-disabled", "online", true))
  const unknown = await collector.sample(remoteMachine("mach-unknown", "unknown"))
  assert.equal(offline.error, "OFFLINE")
  assert.equal(disabled.error, "DISABLED")
  assert.equal(unknown.error, "STATE_UNAVAILABLE")
  assert.equal(offline.available, false)
  assert.equal(calls, 0)
})

test("collector negatively caches failures with exponential backoff and resets after success", async () => {
  let now = 10_000
  let calls = 0
  let mode: "fail" | "ok" = "fail"
  const collector = createMachineMetricsCollector({
    ctrlRoot: "/tmp/none",
    now: () => now,
    cacheTtlMs: 800,
    sampleRemote: async () => {
      calls += 1
      if (mode === "fail") throw machineFailure("MACHINE_OFFLINE", "hidden failure detail")
      return sampleOf(calls)
    },
  })
  const machine = darwinMachine("mach-backoff")
  const first = await collector.sample(machine)
  assert.equal(first.available, false)
  assert.equal(first.error, "OFFLINE")
  assert.equal(calls, 1)
  now += 1_400
  const cachedFirst = await collector.sample(machine)
  assert.equal(cachedFirst.error, "OFFLINE")
  assert.equal(calls, 1, "failure is cached inside the retry window")
  now += 200
  const second = await collector.sample(machine)
  assert.equal(second.error, "OFFLINE")
  assert.equal(calls, 2)
  now += 2_900
  const cachedSecond = await collector.sample(machine)
  assert.equal(cachedSecond.error, "OFFLINE")
  assert.equal(calls, 2, "second failure backs off longer")
  now += 200
  mode = "ok"
  const recovered = await collector.sample(machine)
  assert.equal(recovered.available, true)
  assert.equal(calls, 3)
  now += 500
  const cachedGood = await collector.sample(machine)
  assert.equal(cachedGood, recovered)
  assert.equal(calls, 3)
  now += 400
  const fresh = await collector.sample(machine)
  assert.equal(fresh.available, true)
  assert.equal(calls, 4)
  now += 900
  mode = "fail"
  const afterReset = await collector.sample(machine)
  assert.equal(afterReset.available, false)
  assert.equal(calls, 5)
  now += 1_400
  await collector.sample(machine)
  assert.equal(calls, 5, "success resets the failure backoff to the first step")
})

test("service audit paginates with total and metrics uses the injected collector", async (t: TestContext) => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-machine-metrics-unit-"))
  chmodSync(root, 0o700)
  const db = openMemoryDb(":memory:")
  t.after(() => {
    db.close()
    rmTreeSync(root)
  })
  const collector = createMachineMetricsCollector({
    ctrlRoot: root,
    sampleLocal: () => sampleOf(42),
  })
  const service = new MachineService({ db, ctrlRoot: root, metrics: collector })
  const insert = db.prepare("INSERT INTO machine_audit(ts, machine_id, actor, action, detail_json, ok) VALUES (?, 'local', ?, ?, ?, ?)")
  for (let index = 0; index < 23; index += 1) {
    insert.run(new Date(1_700_000_000_000 + index * 1000).toISOString(), `actor-${index}`, `tool:bash`, JSON.stringify({ index }), index % 2)
  }
  const first = service.audit("local", 5, 0)
  assert.equal(first.total, 23)
  assert.equal(first.limit, 5)
  assert.equal(first.offset, 0)
  assert.equal((first.items as Array<{ actor: string }>).length, 5)
  assert.equal((first.items as Array<{ actor: string }>)[0]?.actor, "actor-22")
  const second = service.audit("local", 10, 10)
  assert.equal((second.items as Array<{ actor: string }>).length, 10)
  assert.equal((second.items as Array<{ actor: string }>)[0]?.actor, "actor-12")
  assert.equal((second.items as Array<{ actor: string }>)[9]?.actor, "actor-3")
  assert.equal(service.audit("local", 100, -5).offset, 0)
  const all = service.audit("local")
  assert.equal(all.total, 23)
  assert.equal((all.items as unknown[]).length, 23)
  assert.throws(() => service.audit("missing"), /machine not found/u)

  const metrics = await service.metrics("local")
  assert.equal(metrics.machineId, "local")
  assert.equal(metrics.available, true)
  assert.equal(metrics.cpuPercent, 42)
  assert.equal(metrics.ttlMs, 800)
  await assert.rejects(() => service.metrics("missing"), /machine not found/u)
})

test("real sshd remote metrics sample collects cpu, memory and network in one read-only command", async (t: TestContext) => {
  sshd = await startSshdFixture()
  if (sshd === undefined) {
    t.skip("sshd fixture is unavailable in this environment")
    return
  }
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-machine-metrics-ssh-"))
  chmodSync(root, 0o700)
  const db = openMemoryDb(":memory:")
  t.after(() => {
    db.close()
    sshd?.dispose()
    rmTreeSync(root)
  })
  const service = new MachineService({ db, ctrlRoot: root })
  const created = service.create({
    name: "metrics-ssh",
    host: "127.0.0.1",
    port: sshd.port,
    username: "root",
    auth: { type: "key", privateKey: sshd.clientKey },
    tags: [],
  })
  const id = String(created.id)
  const scanned = await service.test(id)
  const fingerprint = String(scanned.fingerprint ?? "")
  assert.ok(fingerprint !== "")
  await service.trust(id, { fingerprint })
  const online = await service.test(id)
  assert.equal(online.state, "online")
  const payload = await service.metrics(id)
  assert.equal(payload.available, true)
  assert.equal(payload.error, null)
  assert.equal(payload.memTotalBytes !== null && payload.memTotalBytes > 0, true)
  assert.equal(payload.memPercent !== null && payload.memPercent >= 0 && payload.memPercent <= 100, true)
  assert.equal(payload.cpuPercent !== null && payload.cpuPercent >= 0 && payload.cpuPercent <= 100, true)
  assert.equal(payload.netRxBps !== null && payload.netRxBps >= 0, true)
  assert.equal(payload.netTxBps !== null && payload.netTxBps >= 0, true)
  assert.equal(JSON.stringify(payload).includes(sshd.clientKey.split("\n")[0] ?? "unlikely"), false)
})
