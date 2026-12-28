import type { Machine } from "../shared/machine-types.ts"
import { LOCAL_MACHINE_ID, LOCAL_SSH_AUTH_REF } from "../shared/machine-types.ts"
import { classifySshStderr, execSsh, isMachineFailure, readPinnedHostKey } from "./ssh.ts"

export const MACHINE_METRICS_CACHE_TTL_MS = 800
export const MACHINE_METRICS_FAILURE_TTL_MS = 1_500
export const MACHINE_METRICS_FAILURE_MAX_MS = 8_000
export const MACHINE_METRICS_SSH_TIMEOUT_MS = 5_000
export const MACHINE_METRICS_MAX_CONCURRENT = 4
export const MACHINE_METRICS_LOCAL_MAX_AGE_MS = 15_000
export const MACHINE_METRICS_SCRIPT_DELAY_MS = 1_000

const MEBIBYTE = 1024
const PERCENT = 100
const NET_SKIPPED = ["veth", "docker", "br-", "virbr", "cni-", "flannel"]
const REMOTE_SECTION_MARKERS = new Set(["__T1__", "__STAT1__", "__NET1__", "__MEM__", "__T2__", "__STAT2__", "__NET2__"])

export interface CpuTotals {
  busy: number
  total: number
}

export interface MemoryReading {
  totalBytes: number
  availableBytes: number
}

export interface NetTotals {
  rx: number
  tx: number
}

export interface MachineMetricsSample {
  available: boolean
  sampledAt: string | null
  cpuPercent: number | null
  memUsedBytes: number | null
  memTotalBytes: number | null
  memPercent: number | null
  netRxBps: number | null
  netTxBps: number | null
  error: string | null
}

export interface MachineMetricsPayload extends MachineMetricsSample {
  machineId: string
  generatedAt: string
  ttlMs: number
}

export interface MachineMetricsCollector {
  sample(machine: Machine): Promise<MachineMetricsSample>
  readonly ttlMs: number
  readonly timeoutMs: number
}

export interface MachineMetricsCollectorOptions {
  ctrlRoot: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  cacheTtlMs?: number
  sshTimeoutMs?: number
  maxConcurrent?: number
  sampleLocal?: () => MachineMetricsSample | Promise<MachineMetricsSample>
  sampleRemote?: (machine: Machine) => Promise<MachineMetricsSample>
}

export const REMOTE_METRICS_SCRIPT = [
  "printf '__CTRL_METRICS__\\n__T1__\\n'",
  "date +%s%N 2>/dev/null || printf '0\\n'",
  "printf '__STAT1__\\n'",
  "cat /proc/stat 2>/dev/null",
  "printf '\\n__NET1__\\n'",
  "cat /proc/net/dev 2>/dev/null",
  "printf '\\n__MEM__\\n'",
  "cat /proc/meminfo 2>/dev/null",
  "sleep 1",
  "printf '\\n__T2__\\n'",
  "date +%s%N 2>/dev/null || printf '0\\n'",
  "printf '__STAT2__\\n'",
  "cat /proc/stat 2>/dev/null",
  "printf '\\n__NET2__\\n'",
  "cat /proc/net/dev 2>/dev/null",
  "printf '\\n__END__\\n'",
].join("\n")

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(PERCENT, Math.max(0, value))
}

export function unavailableMetricsSample(error: string, _nowMs: number = Date.now()): MachineMetricsSample {
  return {
    available: false,
    sampledAt: null,
    cpuPercent: null,
    memUsedBytes: null,
    memTotalBytes: null,
    memPercent: null,
    netRxBps: null,
    netTxBps: null,
    error,
  }
}

export function parseCpuStat(text: string): CpuTotals | null {
  const line = text.split(/\r?\n/u).find((entry) => entry.startsWith("cpu "))
  if (line === undefined) return null
  const fields = line.slice(4).trim().split(/\s+/u).map(Number)
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields
  const values = [user, nice, system, idle, iowait, irq, softirq, steal]
  if (!values.every((value) => Number.isFinite(value) && value >= 0)) return null
  const busy = user + nice + system + irq + softirq + steal
  const total = busy + idle + iowait
  return total > 0 ? { busy, total } : null
}

export function parseMemInfo(text: string): MemoryReading | null {
  let total = 0
  let available = 0
  let free = 0
  for (const line of text.split(/\r?\n/u)) {
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const key = line.slice(0, colon)
    if (key !== "MemTotal" && key !== "MemAvailable" && key !== "MemFree") continue
    const value = Number.parseInt(line.slice(colon + 1).trim(), 10)
    if (!Number.isFinite(value) || value < 0) continue
    if (key === "MemTotal") total = value * MEBIBYTE
    else if (key === "MemAvailable") available = value * MEBIBYTE
    else free = value * MEBIBYTE
  }
  if (total <= 0) return null
  return { totalBytes: total, availableBytes: Math.min(total, available > 0 ? available : free) }
}

export function parseNetDev(text: string): NetTotals | null {
  let rx = 0
  let tx = 0
  let seen = 0
  for (const line of text.split(/\r?\n/u)) {
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    if (name === "" || name === "lo" || NET_SKIPPED.some((prefix) => name.startsWith(prefix))) continue
    const fields = line.slice(colon + 1).trim().split(/\s+/u)
    const rxBytes = Number.parseInt(fields[0] ?? "", 10)
    const txBytes = Number.parseInt(fields[8] ?? "", 10)
    if (!finiteNonNegative(rxBytes) || !finiteNonNegative(txBytes)) continue
    rx += rxBytes
    tx += txBytes
    seen += 1
  }
  return seen === 0 ? null : { rx, tx }
}

export function computeCpuPercent(previous: CpuTotals | null, current: CpuTotals | null): number | null {
  if (previous === null || current === null) return null
  const busy = current.busy - previous.busy
  const total = current.total - previous.total
  if (!(total > 0) || busy < 0) return null
  return roundOne(clampPercent((Math.min(busy, total) / total) * PERCENT))
}

export function computeNetRates(
  previous: NetTotals | null,
  current: NetTotals | null,
  elapsedMs: number,
): { rxBps: number; txBps: number } | null {
  if (previous === null || current === null) return null
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return null
  if (current.rx < previous.rx || current.tx < previous.tx) return null
  const scale = 1000 / elapsedMs
  return {
    rxBps: Math.max(0, Math.round((current.rx - previous.rx) * scale)),
    txBps: Math.max(0, Math.round((current.tx - previous.tx) * scale)),
  }
}

export function memoryMetrics(reading: MemoryReading | null): { usedBytes: number; totalBytes: number; percent: number } | null {
  if (reading === null || !Number.isFinite(reading.totalBytes) || reading.totalBytes <= 0) return null
  const usedBytes = Math.max(0, reading.totalBytes - Math.max(0, reading.availableBytes))
  return {
    usedBytes,
    totalBytes: Math.round(reading.totalBytes),
    percent: roundOne(clampPercent((usedBytes / reading.totalBytes) * PERCENT)),
  }
}

export interface RemoteMetricsReadings {
  t1: number | null
  stat1: CpuTotals | null
  net1: NetTotals | null
  memory: MemoryReading | null
  t2: number | null
  stat2: CpuTotals | null
  net2: NetTotals | null
}

function parseStampNs(text: string): number | null {
  const first = text.split(/\r?\n/u).map((line) => line.trim()).find((line) => line !== "") ?? ""
  if (!/^\d+$/u.test(first)) return null
  const value = Number(first)
  return Number.isSafeInteger(value) || (Number.isFinite(value) && value > 0) ? value : null
}

export function parseRemoteMetricsReadings(stdout: string): RemoteMetricsReadings | null {
  const lines = stdout.split(/\r?\n/u)
  const sections = new Map<string, string[]>()
  let active = ""
  let started = false
  for (const line of lines) {
    if (line === "__CTRL_METRICS__") {
      started = true
      continue
    }
    if (line === "__END__") break
    if (!started) continue
    if (REMOTE_SECTION_MARKERS.has(line)) {
      active = line
      if (!sections.has(active)) sections.set(active, [])
      continue
    }
    if (active === "") continue
    const bucket = sections.get(active)
    if (bucket !== undefined) bucket.push(line)
  }
  if (!started || sections.size === 0) return null
  const sectionText = (name: string): string => (sections.get(name) ?? []).join("\n")
  return {
    t1: parseStampNs(sectionText("__T1__")),
    stat1: parseCpuStat(sectionText("__STAT1__")),
    net1: parseNetDev(sectionText("__NET1__")),
    memory: parseMemInfo(sectionText("__MEM__")),
    t2: parseStampNs(sectionText("__T2__")),
    stat2: parseCpuStat(sectionText("__STAT2__")),
    net2: parseNetDev(sectionText("__NET2__")),
  }
}

function remoteElapsedMs(readings: RemoteMetricsReadings): number {
  if (readings.t1 !== null && readings.t2 !== null && readings.t2 > readings.t1) {
    const elapsed = (readings.t2 - readings.t1) / 1_000_000
    if (Number.isFinite(elapsed) && elapsed >= 200 && elapsed <= 10_000) return elapsed
  }
  return MACHINE_METRICS_SCRIPT_DELAY_MS
}

export function metricsFromRemoteReadings(readings: RemoteMetricsReadings, sampledAtMs: number): MachineMetricsSample {
  const memory = memoryMetrics(readings.memory)
  const cpuPercent = computeCpuPercent(readings.stat1, readings.stat2)
  const rates = computeNetRates(readings.net1, readings.net2, remoteElapsedMs(readings))
  const hasReading = memory !== null || cpuPercent !== null || rates !== null || readings.stat1 !== null || readings.stat2 !== null || readings.net1 !== null || readings.net2 !== null
  if (!hasReading) return unavailableMetricsSample("UNAVAILABLE", sampledAtMs)
  return {
    available: true,
    sampledAt: new Date(sampledAtMs).toISOString(),
    cpuPercent,
    memUsedBytes: memory?.usedBytes ?? null,
    memTotalBytes: memory?.totalBytes ?? null,
    memPercent: memory?.percent ?? null,
    netRxBps: rates?.rxBps ?? null,
    netTxBps: rates?.txBps ?? null,
    error: null,
  }
}

export function parseRemoteMetrics(stdout: string, sampledAtMs: number = Date.now()): MachineMetricsSample | null {
  const readings = parseRemoteMetricsReadings(stdout)
  if (readings === null) return null
  return metricsFromRemoteReadings(readings, sampledAtMs)
}

function normalizeMetricCode(code: string): string {
  if (code === "MACHINE_OFFLINE") return "OFFLINE"
  if (code === "AUTH_FAILED" || code === "AUTH_AGENT_UNAVAILABLE" || code === "AUTH_LOCAL_UNAVAILABLE" || code === "AUTH_KEY_INVALID") {
    return "AUTH_FAILED"
  }
  if (code === "TIMEOUT" || code === "CANCELLED" || code === "HOST_KEY_CHANGED" || code === "HOST_KEY_UNKNOWN" || code === "UNSUPPORTED") {
    return code
  }
  return "CONNECTION_LOST"
}

function metricFailureCode(error: unknown): string {
  if (!isMachineFailure(error)) return "CONNECTION_LOST"
  return normalizeMetricCode(error.code)
}

function stateErrorCode(state: string): string {
  if (state === "offline") return "OFFLINE"
  if (state === "auth_failed") return "AUTH_FAILED"
  if (state === "host_key_changed") return "HOST_KEY_CHANGED"
  if (state === "disabled") return "DISABLED"
  return "STATE_UNAVAILABLE"
}

function defaultLocalSample(nowMs: number): MachineMetricsSample {
  return unavailableMetricsSample("UNAVAILABLE", nowMs)
}

interface RemoteExecConfig {
  ctrlRoot: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  timeoutMs: number
  now: () => number
}

async function defaultRemoteSample(machine: Machine, config: RemoteExecConfig): Promise<MachineMetricsSample> {
  let result
  try {
    result = await execSsh(machine, config.ctrlRoot, REMOTE_METRICS_SCRIPT, {
      timeoutMs: config.timeoutMs,
      maxOutputBytes: 256 * 1024,
      ...(config.homeDir === undefined ? {} : { homeDir: config.homeDir }),
      ...(config.env === undefined ? {} : { env: config.env }),
    })
  } catch (error) {
    return unavailableMetricsSample(metricFailureCode(error), config.now())
  }
  if (result.aborted) return unavailableMetricsSample("CANCELLED", config.now())
  if (result.timedOut) return unavailableMetricsSample("TIMEOUT", config.now())
  if (result.exitCode !== 0 || result.outputTruncated) {
    if (result.exitCode === 255) {
      const stderr = result.stderr.toString("utf8")
      const local = machine.credentialRef === LOCAL_SSH_AUTH_REF
      const pinned = readPinnedHostKey(config.ctrlRoot, machine) !== undefined
      return unavailableMetricsSample(normalizeMetricCode(classifySshStderr(stderr, pinned, { local })), config.now())
    }
    return unavailableMetricsSample("UNAVAILABLE", config.now())
  }
  const parsed = parseRemoteMetrics(result.stdout.toString("utf8"), config.now())
  return parsed ?? unavailableMetricsSample("UNAVAILABLE", config.now())
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

interface MetricCacheEntry {
  cache: MachineMetricsSample | null
  cachedAt: number
  inflight: Promise<MachineMetricsSample> | null
  failures: number
}

function metricFailureTtl(failures: number): number {
  const step = Math.max(0, Math.min(failures - 1, 3))
  return Math.min(MACHINE_METRICS_FAILURE_MAX_MS, MACHINE_METRICS_FAILURE_TTL_MS * 2 ** step)
}

function createMetricSampler(
  sampleOne: (machine: Machine) => Promise<MachineMetricsSample>,
  now: () => number,
  ttlMs: number,
): (machine: Machine) => Promise<MachineMetricsSample> {
  const entries = new Map<string, MetricCacheEntry>()
  return async (machine) => {
    const existing = entries.get(machine.id)
    const entry = existing ?? { cache: null, cachedAt: 0, inflight: null, failures: 0 }
    if (existing === undefined) entries.set(machine.id, entry)
    if (entry.inflight !== null) return entry.inflight
    if (entry.cache !== null) {
      const age = now() - entry.cachedAt
      if (entry.cache.available && age < ttlMs) return entry.cache
      if (!entry.cache.available && age < metricFailureTtl(entry.failures)) return entry.cache
    }
    const pending = sampleOne(machine)
    entry.inflight = pending
    try {
      const result = await pending
      entry.cache = result
      entry.cachedAt = now()
      entry.failures = result.available ? 0 : Math.min(entry.failures + 1, 4)
      return result
    } finally {
      if (entry.inflight === pending) entry.inflight = null
    }
  }
}

export function createMachineMetricsCollector(options: MachineMetricsCollectorOptions): MachineMetricsCollector {
  const now = options.now ?? Date.now
  const ttlMs = Math.max(0, Math.floor(options.cacheTtlMs ?? MACHINE_METRICS_CACHE_TTL_MS))
  const timeoutMs = Math.max(1, Math.floor(options.sshTimeoutMs ?? MACHINE_METRICS_SSH_TIMEOUT_MS))
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? MACHINE_METRICS_MAX_CONCURRENT))
  const queue: Array<() => void> = []
  let active = 0
  const remoteConfig: RemoteExecConfig = {
    ctrlRoot: options.ctrlRoot,
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
    timeoutMs,
    now,
  }
  const sampleLocal = options.sampleLocal ?? (() => defaultLocalSample(now()))
  const sampleRemote = options.sampleRemote ?? ((machine: Machine) => defaultRemoteSample(machine, remoteConfig))
  const acquire = (): Promise<void> => {
    if (active < maxConcurrent) {
      active += 1
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      queue.push(() => {
        active += 1
        resolve()
      })
    })
  }
  const release = (): void => {
    active = Math.max(0, active - 1)
    const next = queue.shift()
    if (next !== undefined) next()
  }
  const sampleOne = async (machine: Machine): Promise<MachineMetricsSample> => {
    if (machine.kind === "local" || machine.id === LOCAL_MACHINE_ID) {
      try {
        return await withTimeout(Promise.resolve().then(() => sampleLocal()), timeoutMs, unavailableMetricsSample("TIMEOUT", now()))
      } catch (error) {
        return unavailableMetricsSample(metricFailureCode(error), now())
      }
    }
    if (machine.policy.disabled || machine.state === "disabled") return unavailableMetricsSample("DISABLED", now())
    if (machine.state !== "online") return unavailableMetricsSample(stateErrorCode(machine.state), now())
    await acquire()
    try {
      return await withTimeout(
        Promise.resolve().then(() => sampleRemote(machine)),
        timeoutMs,
        unavailableMetricsSample("TIMEOUT", now()),
      )
    } catch (error) {
      return unavailableMetricsSample(metricFailureCode(error), now())
    } finally {
      release()
    }
  }
  const sample = createMetricSampler(sampleOne, now, ttlMs)
  return { sample, ttlMs, timeoutMs }
}
