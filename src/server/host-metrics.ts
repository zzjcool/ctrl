import { readFileSync } from "node:fs"
import { cpus, freemem, totalmem } from "node:os"
import type { DatabaseSync } from "node:sqlite"
import { insertHostSample, listHostSamples } from "../memory/store-metrics.ts"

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

export interface HostProcessSample {
  rssBytes: number
  heapUsedBytes: number
  externalBytes: number
}

export interface HostSample {
  at: string
  cpu: HostCpuSample | null
  memory: HostMemorySample | null
  network: HostNetworkSample | null
  process: HostProcessSample | null
}

interface CpuTimes {
  user: number
  nice: number
  sys: number
  idle: number
  irq: number
  iowait?: number
  softirq?: number
  steal?: number
}

interface NetTotals {
  rx: number
  tx: number
}

interface CpuTotals {
  busy: number
  total: number
}

export interface HostReaders {
  now?: () => number
  clock?: () => number
  stat?: () => CpuTotals | null
  cpus?: () => Array<{ times: CpuTimes }>
  memory?: () => { total: number; available: number }
  network?: () => NetTotals | null
  processMemory?: () => { rss: number; heapUsed: number; external: number } | null
}

export const HOST_SAMPLE_INTERVAL_MS = 1_000
export const HOST_NETWORK_WINDOW_MS = 5_000
export const HOST_NETWORK_MAX_GAP_MS = HOST_NETWORK_WINDOW_MS + HOST_SAMPLE_INTERVAL_MS
export const HOST_PERSIST_LOG_INTERVAL_MS = 60_000

const PROC_STAT = "/proc/stat"
const PROC_MEMINFO = "/proc/meminfo"
const PROC_NET_DEV = "/proc/net/dev"
const MEBIBYTE = 1024
const NET_SKIPPED = ["veth", "docker", "br-"]
const PERCENT = 100

function timesOf(times: CpuTimes): CpuTotals {
  const busy = times.user + times.nice + times.sys + times.irq + (times.softirq ?? 0) + (times.steal ?? 0)
  const idle = times.idle + (times.iowait ?? 0)
  return { busy, total: busy + idle }
}

function cpuTotals(read: () => Array<{ times: CpuTimes }>): CpuTotals | null {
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
    const sums = timesOf(times)
    if (!Number.isFinite(sums.total) || sums.total <= 0) continue
    busy += sums.busy
    total += sums.total
  }
  return total > 0 ? { busy, total } : null
}

export function readProcStat(path = PROC_STAT): CpuTotals | null {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  const line = text.split("\n").find((entry) => entry.startsWith("cpu "))
  if (line === undefined) return null
  const fields = line.slice(4).trim().split(/\s+/u).map(Number)
  const [user = 0, nice = 0, sys = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields
  const read = { user, nice, sys, idle, iowait, irq, softirq, steal }
  if (!Object.values(read).every((value) => Number.isFinite(value))) return null
  const sums = timesOf(read)
  return sums.total > 0 ? sums : null
}

export function readMemoryReading(path = PROC_MEMINFO): { total: number; available: number } | null {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  let total = 0
  let available = 0
  let free = 0
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const key = line.slice(0, colon)
    if (key !== "MemTotal" && key !== "MemAvailable" && key !== "MemFree") continue
    const value = Number.parseInt(line.slice(colon + 1).trim(), 10)
    if (!Number.isFinite(value)) continue
    if (key === "MemTotal") total = value * MEBIBYTE
    else if (key === "MemAvailable") available = value * MEBIBYTE
    else free = value * MEBIBYTE
  }
  if (total <= 0) return null
  return { total, available: available > 0 ? available : free }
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
    if (name === "" || name === "lo" || NET_SKIPPED.some((prefix) => name.startsWith(prefix))) continue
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

function cpuPercent(busy: number, total: number): number {
  const held = busy > total ? total : busy
  return Math.round((held / total) * PERCENT * 10) / 10
}

function processSampleOf(reading: { rss: number; heapUsed: number; external: number } | null | undefined): HostProcessSample | null {
  if (reading === null || reading === undefined) return null
  const { rss, heapUsed, external } = reading
  if (!Number.isFinite(rss) || rss <= 0) return null
  return {
    rssBytes: Math.round(rss),
    heapUsedBytes: Number.isFinite(heapUsed) && heapUsed > 0 ? Math.round(heapUsed) : 0,
    externalBytes: Number.isFinite(external) && external > 0 ? Math.round(external) : 0,
  }
}

export interface HostSampler {
  sample: (at?: number) => HostSample
  stop: () => void
}

interface NetReading {
  stamp: number
  net: NetTotals
}

function networkRateOf(readings: NetReading[], net: NetTotals, stamp: number): HostNetworkSample | null {
  const last = readings[readings.length - 1]
  if (last !== undefined && stamp <= last.stamp) return null
  if (last !== undefined && (net.rx < last.net.rx || net.tx < last.net.tx)) readings.length = 0
  else if (last !== undefined && stamp - last.stamp > HOST_NETWORK_MAX_GAP_MS) readings.length = 0
  readings.push({ stamp, net })
  while (readings.length > 2 && stamp - readings[0].stamp > HOST_NETWORK_WINDOW_MS) readings.shift()
  while (readings.length > 64) readings.shift()
  if (readings.length < 2) return null
  const first = readings[0]
  const elapsedMs = stamp - first.stamp
  const rx = net.rx - first.net.rx
  const tx = net.tx - first.net.tx
  if (!(elapsedMs > 0) || rx < 0 || tx < 0) return null
  return {
    rxBytesPerSec: Math.round((rx / elapsedMs) * 1000),
    txBytesPerSec: Math.round((tx / elapsedMs) * 1000),
  }
}

export function createHostSampler(readers: HostReaders = {}): HostSampler {
  const now = readers.now ?? Date.now
  const clock = readers.clock ?? (() => performance.now())
  const readStat = readers.stat ?? (() => readProcStat())
  const readCpus = readers.cpus ?? cpus
  const readMemory = readers.memory ?? (() => readMemoryReading() ?? { total: totalmem(), available: freemem() })
  const readNetwork = readers.network ?? (() => readNetworkTotals())
  const readProcess = readers.processMemory ?? (() => process.memoryUsage())

  let previous: { stamp: number; cpu: CpuTotals | null } | undefined
  const netHistory: NetReading[] = []

  function cores(): number {
    try {
      return readCpus().length
    } catch {
      return 0
    }
  }

  function sample(atMs?: number): HostSample {
    const at = atMs ?? now()
    const stamp = clock()
    let cpu: CpuTotals | null = null
    try {
      cpu = readStat()
    } catch {
      cpu = null
    }
    if (cpu === null) cpu = cpuTotals(readCpus)
    const net = readNetwork()
    const memoryReading = readMemory()
    const elapsedMs = previous === undefined ? 0 : stamp - previous.stamp

    let cpuSample: HostCpuSample | null = null
    if (previous !== undefined && cpu !== null && previous.cpu !== null && elapsedMs > 0) {
      const busy = cpu.busy - previous.cpu.busy
      const total = cpu.total - previous.cpu.total
      if (total > 0 && busy >= 0) cpuSample = { percent: cpuPercent(busy, total), cores: cores() }
    }

    const networkSample = net === null ? null : networkRateOf(netHistory, net, stamp)

    let memorySample: HostMemorySample | null = null
    if (Number.isFinite(memoryReading.total) && memoryReading.total > 0) {
      const used = Math.max(0, memoryReading.total - memoryReading.available)
      const percent = percentOf(used, memoryReading.total)
      if (percent !== null) memorySample = { usedBytes: used, totalBytes: memoryReading.total, percent }
    }

    let processSample: HostProcessSample | null = null
    try {
      processSample = processSampleOf(readProcess())
    } catch {
      processSample = null
    }

    previous = { stamp, cpu }
    return { at: new Date(at).toISOString(), cpu: cpuSample, memory: memorySample, network: networkSample, process: processSample }
  }

  return { sample, stop: () => {} }
}

export const HOST_HISTORY_POINTS = 3_600

export interface HostRing {
  push: (sample: HostSample) => void
  list: () => HostSample[]
  since: (at: string | null) => HostSample[]
  size: () => number
  clear: () => void
}

export function createHostRing(capacity: number = HOST_HISTORY_POINTS): HostRing {
  const slots: Array<HostSample | undefined> = []
  let head = 0
  function push(sample: HostSample): void {
    if (capacity <= 0) return
    if (slots.length < capacity) {
      slots.push(sample)
      return
    }
    slots[head] = sample
    head = (head + 1) % capacity
  }
  function list(): HostSample[] {
    const out: HostSample[] = []
    for (let step = 0; step < slots.length; step += 1) {
      const found = slots[slots.length < capacity ? step : (head + step) % capacity]
      if (found !== undefined) out.push(found)
    }
    return out
  }
  function since(at: string | null): HostSample[] {
    const all = list()
    if (at === null) return all
    const from = Date.parse(at)
    if (!Number.isFinite(from)) return all
    return all.filter((sample) => Date.parse(sample.at) > from)
  }
  return { push, list, since, size: () => slots.length, clear: () => { slots.length = 0; head = 0 } }
}

const history = createHostRing()
let latest: HostSample | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let sampler: HostSampler | undefined
let dbProvider: (() => DatabaseSync | undefined) | undefined
let persistFailureLoggedAt: number | null = null

function databaseOf(): DatabaseSync | undefined {
  if (dbProvider === undefined) return undefined
  try {
    return dbProvider()
  } catch {
    return undefined
  }
}

function persistSample(sample: HostSample): void {
  const db = databaseOf()
  if (db === undefined) return
  let failure: unknown = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      insertHostSample(db, sample)
      persistFailureLoggedAt = null
      return
    } catch (error) {
      failure = error
    }
  }
  const now = Date.now()
  if (persistFailureLoggedAt !== null && now - persistFailureLoggedAt < HOST_PERSIST_LOG_INTERVAL_MS) return
  persistFailureLoggedAt = now
  const detail = failure instanceof Error ? failure.message : String(failure)
  process.stderr.write(`ctrl: host sample persist failed: ${detail}\n`)
}

function tick(): void {
  if (sampler === undefined) return
  let sample: HostSample
  try {
    sample = sampler.sample()
  } catch {
    sample = { at: new Date().toISOString(), cpu: null, memory: null, network: null, process: null }
  }
  latest = sample
  history.push(sample)
  persistSample(sample)
}

export const HOST_TICK_OFFSET_MS = 20

export function nextHostTickAt(nowMs: number): number {
  return Math.floor(nowMs / HOST_SAMPLE_INTERVAL_MS) * HOST_SAMPLE_INTERVAL_MS + HOST_SAMPLE_INTERVAL_MS + HOST_TICK_OFFSET_MS
}

function scheduleHostTick(target: number): void {
  const now = Date.now()
  const at = target > now ? target : nextHostTickAt(now)
  timer = setTimeout(() => {
    timer = undefined
    if (sampler === undefined) return
    tick()
    scheduleHostTick(at + HOST_SAMPLE_INTERVAL_MS)
  }, Math.max(0, at - now))
  timer.unref?.()
}

export function startHostSampling(provider?: () => DatabaseSync | undefined): void {
  if (provider !== undefined) dbProvider = provider
  if (timer !== undefined) return
  sampler = createHostSampler()
  tick()
  scheduleHostTick(nextHostTickAt(Date.now()))
}

export function latestHostSample(provider?: () => DatabaseSync | undefined): HostSample | null {
  if (provider !== undefined) dbProvider = provider
  startHostSampling()
  if (latest !== null) return latest
  const db = databaseOf()
  if (db === undefined) return null
  try {
    const rows = listHostSamples(db, { limit: 1 })
    return rows[rows.length - 1] ?? null
  } catch {
    return null
  }
}

export function hostHistoryPoints(since: string | null = null): HostSample[] {
  startHostSampling()
  return history.since(since)
}

export function stopHostSampler(): void {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  sampler = undefined
  latest = null
  dbProvider = undefined
  persistFailureLoggedAt = null
  history.clear()
}

export function __resetHostSamplerForTests(): void {
  stopHostSampler()
}
