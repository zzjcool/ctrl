import { readFileSync } from "node:fs"
import { cpus, freemem, totalmem } from "node:os"

export interface HostCpuSample {
  percent: number
  cores: number
}

export interface HostMemorySample {
  usedBytes: number
  totalBytes: number
  percent: number
}

export interface HostNetworkSample {
  rxBytesPerSec: number
  txBytesPerSec: number
}

export interface HostSample {
  at: string
  cpu: HostCpuSample | null
  memory: HostMemorySample | null
  network: HostNetworkSample | null
}

interface CpuTimes {
  user: number
  nice: number
  sys: number
  idle: number
  irq: number
}

interface NetTotals {
  rx: number
  tx: number
}

export interface HostReaders {
  now?: () => number
  cpus?: () => Array<{ times: CpuTimes }>
  memory?: () => { total: number; free: number }
  network?: () => NetTotals | null
}

export const HOST_SAMPLE_INTERVAL_MS = 1_000

const PROC_NET_DEV = "/proc/net/dev"

function cpuTotals(read: () => Array<{ times: CpuTimes }>): { busy: number; total: number } | null {
  let list: Array<{ times: CpuTimes }>
  try {
    list = read()
  } catch {
    return null
  }
  if (!Array.isArray(list) || list.length === 0) return null
  let busy = 0
  let total = 0
  for (const cpu of list) {
    const times = cpu?.times
    if (times === undefined || times === null) continue
    const idle = times.idle
    const working = times.user + times.nice + times.sys + times.irq
    if (!Number.isFinite(idle) || !Number.isFinite(working)) continue
    busy += working
    total += working + idle
  }
  return total > 0 ? { busy, total } : null
}

export function readNetworkTotals(path = PROC_NET_DEV): NetTotals | null {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  let rx = 0
  let tx = 0
  let seen = 0
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    if (name === "" || name === "lo") continue
    const fields = line.slice(colon + 1).trim().split(/\s+/u)
    const rxBytes = Number.parseInt(fields[0] ?? "", 10)
    const txBytes = Number.parseInt(fields[8] ?? "", 10)
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) continue
    rx += rxBytes
    tx += txBytes
    seen += 1
  }
  return seen === 0 ? null : { rx, tx }
}

function percentOf(used: number, total: number): number | null {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null
  const held = used < 0 ? 0 : used
  return Math.round((held / total) * 1000) / 10
}

export interface HostSampler {
  sample: (at?: number) => HostSample
  stop: () => void
}

export function createHostSampler(readers: HostReaders = {}): HostSampler {
  const now = readers.now ?? Date.now
  const readCpus = readers.cpus ?? cpus
  const readMemory = readers.memory ?? (() => ({ total: totalmem(), free: freemem() }))
  const readNetwork = readers.network ?? (() => readNetworkTotals())

  let previous: { at: number; cpu: { busy: number; total: number } | null; net: NetTotals | null } | undefined

  function sample(atMs?: number): HostSample {
    const at = atMs ?? now()
    const cpu = cpuTotals(readCpus)
    const net = readNetwork()
    const memoryReading = readMemory()
    const elapsedMs = previous === undefined ? 0 : at - previous.at

    let cpuSample: HostCpuSample | null = null
    let cores = 0
    try {
      cores = readCpus().length
    } catch {
      cores = 0
    }
    if (previous !== undefined && cpu !== null && previous.cpu !== null && elapsedMs > 0) {
      const busy = cpu.busy - previous.cpu.busy
      const total = cpu.total - previous.cpu.total
      if (total > 0 && busy >= 0) {
        cpuSample = { percent: Math.round((busy / total) * 1000) / 10, cores }
      }
    }

    let networkSample: HostNetworkSample | null = null
    if (previous !== undefined && net !== null && previous.net !== null && elapsedMs > 0) {
      const rx = net.rx - previous.net.rx
      const tx = net.tx - previous.net.tx
      if (rx >= 0 && tx >= 0) {
        networkSample = {
          rxBytesPerSec: Math.round((rx / elapsedMs) * 1000),
          txBytesPerSec: Math.round((tx / elapsedMs) * 1000),
        }
      }
    }

    let memorySample: HostMemorySample | null = null
    if (Number.isFinite(memoryReading.total) && memoryReading.total > 0) {
      const used = Math.max(0, memoryReading.total - memoryReading.free)
      const percent = percentOf(used, memoryReading.total)
      if (percent !== null) memorySample = { usedBytes: used, totalBytes: memoryReading.total, percent }
    }

    previous = { at, cpu, net }
    return { at: new Date(at).toISOString(), cpu: cpuSample, memory: memorySample, network: networkSample }
  }

  return { sample, stop: () => {} }
}

let latest: HostSample | null = null
let timer: ReturnType<typeof setInterval> | undefined
let sampler: HostSampler | undefined

function tick(): void {
  if (sampler === undefined) return
  try {
    latest = sampler.sample()
  } catch {
    latest = { at: new Date().toISOString(), cpu: null, memory: null, network: null }
  }
}

export function latestHostSample(): HostSample | null {
  if (timer === undefined) {
    sampler = createHostSampler()
    tick()
    timer = setInterval(tick, HOST_SAMPLE_INTERVAL_MS)
    timer.unref?.()
  }
  return latest
}

export function stopHostSampler(): void {
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  sampler = undefined
  latest = null
}

export function __resetHostSamplerForTests(): void {
  stopHostSampler()
}
