import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { cpus, freemem, totalmem } from "node:os"
import type { DatabaseSync } from "node:sqlite"
import { insertHostSample, listHostSamples } from "../memory/store-metrics.ts"
import { hostWorkerActive, postHostSample, startHostWorker, stopHostWorker } from "./host-worker.ts"

interface HostCpuSample {
  percent: number
  cores: number
}

interface HostMemorySample {
  usedBytes: number
  totalBytes: number
  percent: number
}

interface HostNetworkSample {
  rxBytesPerSec: number
  txBytesPerSec: number
}

interface HostProcessSample {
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

interface ProcessReading {
  rss: number
  heapUsed: number
  external: number
}

interface MemoryReading {
  total: number
  available: number
}

interface HostReaders {
  now?: () => number
  clock?: () => number
  stat?: () => CpuTotals | null
  cpus?: () => Array<{ times: CpuTimes }>
  memory?: () => MemoryReading | null
  network?: () => NetTotals | null
  processMemory?: () => ProcessReading | null
}

export interface HostAsyncReaders {
  now?: () => number
  clock?: () => number
  stat?: () => CpuTotals | null | Promise<CpuTotals | null>
  cpus?: () => Array<{ times: CpuTimes }>
  memory?: () => MemoryReading | null | Promise<MemoryReading | null>
  network?: () => NetTotals | null | Promise<NetTotals | null>
  processMemory?: () => ProcessReading | null | Promise<ProcessReading | null>
}

export const HOST_SAMPLE_INTERVAL_MS = 1_000
export const HOST_NETWORK_WINDOW_MS = 5_000
export const HOST_NETWORK_MAX_GAP_MS = HOST_NETWORK_WINDOW_MS + HOST_SAMPLE_INTERVAL_MS
export const HOST_PERSIST_LOG_INTERVAL_MS = 60_000
export const HOST_SAMPLE_TIMEOUT_MS = 2_000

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

function parseProcStat(text: string): CpuTotals | null {
  const line = text.split("\n").find((entry) => entry.startsWith("cpu "))
  if (line === undefined) return null
  const fields = line.slice(4).trim().split(/\s+/u).map(Number)
  const [user = 0, nice = 0, sys = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields
  const read = { user, nice, sys, idle, iowait, irq, softirq, steal }
  if (!Object.values(read).every((value) => Number.isFinite(value))) return null
  const sums = timesOf(read)
  return sums.total > 0 ? sums : null
}

export function readProcStat(path = PROC_STAT): CpuTotals | null {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  return parseProcStat(text)
}

export async function readProcStatAsync(path = PROC_STAT): Promise<CpuTotals | null> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    return null
  }
  return parseProcStat(text)
}

function parseMemoryReading(text: string): MemoryReading | null {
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

export function readMemoryReading(path = PROC_MEMINFO): MemoryReading | null {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  return parseMemoryReading(text)
}

export async function readMemoryReadingAsync(path = PROC_MEMINFO): Promise<MemoryReading | null> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    return null
  }
  return parseMemoryReading(text)
}

function parseNetworkTotals(text: string): NetTotals | null {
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

export function readNetworkTotals(path = PROC_NET_DEV): NetTotals | null {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  return parseNetworkTotals(text)
}

export async function readNetworkTotalsAsync(path = PROC_NET_DEV): Promise<NetTotals | null> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    return null
  }
  return parseNetworkTotals(text)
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

function processSampleOf(reading: ProcessReading | null | undefined): HostProcessSample | null {
  if (reading === null || reading === undefined) return null
  const { rss, heapUsed, external } = reading
  if (!Number.isFinite(rss) || rss <= 0) return null
  return {
    rssBytes: Math.round(rss),
    heapUsedBytes: Number.isFinite(heapUsed) && heapUsed > 0 ? Math.round(heapUsed) : 0,
    externalBytes: Number.isFinite(external) && external > 0 ? Math.round(external) : 0,
  }
}

interface HostSampler {
  sample: (at?: number) => HostSample
  stop: () => void
}

interface AsyncHostSampler {
  sample: (at?: number) => Promise<HostSample>
  stop: () => void
}

interface NetReading {
  stamp: number
  net: NetTotals
}

interface SampleInput {
  at: number
  stamp: number
  cpu: CpuTotals | null
  net: NetTotals | null
  memoryReading: MemoryReading | null
  processReading: ProcessReading | null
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

function createSampleCore(cores: () => number) {
  let previous: { stamp: number; cpu: CpuTotals | null } | undefined
  const netHistory: NetReading[] = []
  function sample(input: SampleInput): HostSample {
    const { at, stamp, cpu, net, memoryReading, processReading } = input
    const elapsedMs = previous === undefined ? 0 : stamp - previous.stamp
    let cpuSample: HostCpuSample | null = null
    if (previous !== undefined && cpu !== null && previous.cpu !== null && elapsedMs > 0) {
      const busy = cpu.busy - previous.cpu.busy
      const total = cpu.total - previous.cpu.total
      if (total > 0 && busy >= 0) cpuSample = { percent: cpuPercent(busy, total), cores: cores() }
    }
    const networkSample = net === null ? null : networkRateOf(netHistory, net, stamp)
    let memorySample: HostMemorySample | null = null
    if (memoryReading !== null && Number.isFinite(memoryReading.total) && memoryReading.total > 0) {
      const used = Math.max(0, memoryReading.total - memoryReading.available)
      const percent = percentOf(used, memoryReading.total)
      if (percent !== null) memorySample = { usedBytes: used, totalBytes: memoryReading.total, percent }
    }
    const processSample = processSampleOf(processReading)
    previous = { stamp, cpu }
    return { at: new Date(at).toISOString(), cpu: cpuSample, memory: memorySample, network: networkSample, process: processSample }
  }
  return { sample }
}

export function createHostSampler(readers: HostReaders = {}): HostSampler {
  const now = readers.now ?? Date.now
  const clock = readers.clock ?? (() => performance.now())
  const readStat = readers.stat ?? (() => readProcStat())
  const readCpus = readers.cpus ?? cpus
  const readMemory = readers.memory ?? (() => readMemoryReading() ?? { total: totalmem(), available: freemem() })
  const readNetwork = readers.network ?? (() => readNetworkTotals())
  const readProcess = readers.processMemory ?? (() => process.memoryUsage())
  const core = createSampleCore(() => {
    try {
      return readCpus().length
    } catch {
      return 0
    }
  })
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
    let net: NetTotals | null = null
    try {
      net = readNetwork()
    } catch {
      net = null
    }
    let memoryReading: MemoryReading | null = null
    try {
      memoryReading = readMemory()
    } catch {
      memoryReading = null
    }
    let processReading: ProcessReading | null = null
    try {
      processReading = readProcess()
    } catch {
      processReading = null
    }
    return core.sample({ at, stamp, cpu, net, memoryReading, processReading })
  }
  return { sample, stop: () => {} }
}

function attempt<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return Promise.resolve(read())
  } catch (error) {
    return Promise.reject(error)
  }
}

export function createAsyncHostSampler(readers: HostAsyncReaders = {}): AsyncHostSampler {
  const now = readers.now ?? Date.now
  const clock = readers.clock ?? (() => performance.now())
  const readStat = readers.stat ?? (() => readProcStatAsync())
  const readCpus = readers.cpus ?? cpus
  const readMemory = readers.memory ?? (async () => (await readMemoryReadingAsync()) ?? { total: totalmem(), available: freemem() })
  const readNetwork = readers.network ?? (() => readNetworkTotalsAsync())
  const readProcess = readers.processMemory ?? (() => process.memoryUsage())
  let cachedCores: number | null = null
  const core = createSampleCore(() => {
    if (cachedCores === null) {
      try {
        cachedCores = readCpus().length
      } catch {
        cachedCores = 0
      }
    }
    return cachedCores
  })
  let sequence = 0
  async function sample(atMs?: number): Promise<HostSample> {
    const at = atMs ?? now()
    const stamp = clock()
    const mine = (sequence += 1)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), HOST_SAMPLE_TIMEOUT_MS)
      timer.unref?.()
    })
    const readings = Promise.allSettled([
      attempt(readStat),
      attempt(readNetwork),
      attempt(readMemory),
      attempt(readProcess),
    ])
    const outcome = await Promise.race([readings, timeout])
    if (timer !== undefined) clearTimeout(timer)
    if (outcome === "timeout") {
      sequence += 1
      return { at: new Date(at).toISOString(), cpu: null, memory: null, network: null, process: null }
    }
    if (mine !== sequence) {
      return { at: new Date(at).toISOString(), cpu: null, memory: null, network: null, process: null }
    }
    const [statResult, netResult, memoryResult, processResult] = outcome
    let cpu: CpuTotals | null = statResult.status === "fulfilled" ? statResult.value : null
    if (cpu === null) cpu = cpuTotals(readCpus)
    const net = netResult.status === "fulfilled" ? netResult.value : null
    const memoryReading = memoryResult.status === "fulfilled" ? memoryResult.value : null
    const processReading = processResult.status === "fulfilled" ? processResult.value : null
    return core.sample({ at, stamp, cpu, net, memoryReading, processReading })
  }
  return { sample, stop: () => {} }
}

export const HOST_HISTORY_POINTS = 3_600

interface HostRing {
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
let sampler: AsyncHostSampler | undefined
let dbProvider: (() => DatabaseSync | undefined) | undefined
let persistFailureLoggedAt: number | null = null
let runId = 0
let workerFile: string | null = null
let started = false

function databaseOf(): DatabaseSync | undefined {
  if (dbProvider === undefined) return undefined
  try {
    return dbProvider()
  } catch {
    return undefined
  }
}

function dbFileOf(db: DatabaseSync | undefined): string | null {
  if (db === undefined) return null
  try {
    const location = (db as unknown as { location?: () => string | null }).location
    if (typeof location !== "function") return null
    const file = location.call(db)
    return typeof file === "string" && file !== "" ? file : null
  } catch {
    return null
  }
}

function logPersistFailure(detail: string): void {
  const now = Date.now()
  if (persistFailureLoggedAt !== null && now - persistFailureLoggedAt < HOST_PERSIST_LOG_INTERVAL_MS) return
  persistFailureLoggedAt = now
  process.stderr.write(`ctrl: host sample persist failed: ${detail}\n`)
}

function persistSampleSync(db: DatabaseSync, sample: HostSample): void {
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
  logPersistFailure(failure instanceof Error ? failure.message : String(failure))
}

function ensureHostWorker(): boolean {
  if (workerFile === null) return false
  if (hostWorkerActive()) return true
  return startHostWorker(workerFile, {
    onError: (detail) => logPersistFailure(detail),
    onSuccess: () => {
      persistFailureLoggedAt = null
    },
  })
}

function persistSample(sample: HostSample): void {
  const db = databaseOf()
  if (db === undefined) return
  if (workerFile !== null) {
    if (ensureHostWorker() && postHostSample(sample)) return
  }
  persistSampleSync(db, sample)
}

function emptySample(at: number): HostSample {
  return { at: new Date(at).toISOString(), cpu: null, memory: null, network: null, process: null }
}

async function tick(id: number, target?: number): Promise<void> {
  if (id !== runId || sampler === undefined) return
  const active = sampler
  let sample: HostSample
  try {
    sample = await active.sample()
  } catch {
    sample = emptySample(Date.now())
  }
  if (id !== runId || sampler !== active) return
  latest = sample
  history.push(sample)
  persistSample(sample)
  const now = Date.now()
  if (target === undefined) {
    scheduleHostTick(id, nextHostTickAt(now))
    return
  }
  const nextTarget = target + HOST_SAMPLE_INTERVAL_MS
  scheduleHostTick(id, nextTarget > now ? nextTarget : nextHostTickAt(now))
}

export const HOST_TICK_OFFSET_MS = 20

export function nextHostTickAt(nowMs: number): number {
  return Math.floor(nowMs / HOST_SAMPLE_INTERVAL_MS) * HOST_SAMPLE_INTERVAL_MS + HOST_SAMPLE_INTERVAL_MS + HOST_TICK_OFFSET_MS
}

function scheduleHostTick(id: number, target: number): void {
  if (id !== runId || sampler === undefined) return
  const now = Date.now()
  const at = target > now ? target : nextHostTickAt(now)
  timer = setTimeout(() => {
    timer = undefined
    void tick(id, at)
  }, Math.max(0, at - now))
  timer.unref?.()
}

export function startHostSampling(provider?: () => DatabaseSync | undefined, readers?: HostAsyncReaders): void {
  if (provider !== undefined) dbProvider = provider
  if (started) {
    if (provider !== undefined && workerFile === null) {
      workerFile = dbFileOf(databaseOf())
      if (workerFile !== null) ensureHostWorker()
    }
    return
  }
  started = true
  runId += 1
  const id = runId
  sampler = createAsyncHostSampler(readers)
  workerFile = dbFileOf(databaseOf())
  if (workerFile !== null) ensureHostWorker()
  void tick(id)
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
  runId += 1
  started = false
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  sampler = undefined
  workerFile = null
  stopHostWorker()
  latest = null
  dbProvider = undefined
  persistFailureLoggedAt = null
  history.clear()
}
