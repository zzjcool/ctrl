import { closeSync, openSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isoOrNull } from "./observe-math.ts"
import type { ObserveAnomalies, ObserveAnomalyCount } from "./observe-types.ts"

export const ANOMALY_TAIL_BYTES = 4 * 1024 * 1024

export const ANOMALY_MIN_COVERAGE_MS = 60 * 60 * 1000

export const ANOMALY_SAMPLE_MAX = 300

export const ANOMALY_LOG_ENV = "CTRL_LOG"

export const ANOMALY_ROTATE_MARK = "log rotated:"

export const ANOMALY_LOOP_LAG_PREFIX = "loop-lag:"

export interface AnomalySpec {
  key: string
  label: string
  prefixes: readonly string[]
}

export const ANOMALY_SPECS: readonly AnomalySpec[] = [
  { key: "proposal.linkFailed", label: "提案关联失败（静默失败）", prefixes: ["ctrl: could not link proposal"] },
  { key: "gate.directCommit", label: "门禁绕过（main 直提交）", prefixes: ["WARNING direct commit on main"] },
  { key: "llm.retry", label: "LLM 重试", prefixes: ["ctrl: llm.retry"] },
  { key: "turn.interrupted", label: "重启打断轮次", prefixes: ["ctrl: turn interrupted by shutdown"] },
  { key: "turn.retried", label: "轮次重试", prefixes: ["ctrl: retrying a failed turn"] },
  { key: "focus.reconcileFailed", label: "focus 对账失败", prefixes: ["ctrl: could not reconcile"] },
  { key: "focus.archiveFailed", label: "focus 归档失败", prefixes: ["ctrl: could not archive"] },
  { key: "focus.archived", label: "focus 归档", prefixes: ["ctrl: archived"] },
  { key: "verifyBoot.pass", label: "启动自检通过", prefixes: ["verify-boot: PASS"] },
  { key: "verifyBoot.fail", label: "启动自检失败", prefixes: ["verify-boot: FAIL"] },
  { key: "knownGood.switched", label: "known-good 切换", prefixes: ["known-good <-"] },
]

const TIMESTAMP = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?/u

interface AnomalyHit {
  count: number
  lastAt: string | null
  sample: string | null
}

export function resolveObserveLogPath(env: NodeJS.ProcessEnv): string {
  const fromEnv = (env[ANOMALY_LOG_ENV] ?? "").trim()
  if (fromEnv !== "") return fromEnv
  if (process.platform === "darwin") return join(homedir(), "Library", "Logs", "ctrl-serve.log")
  const stateHome = (env.XDG_STATE_HOME ?? "").trim()
  return join(stateHome === "" ? join(homedir(), ".local", "state") : stateHome, "ctrl-serve.log")
}

function localStamp(match: RegExpExecArray): string | null {
  const at = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  )
  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

function offsetZone(raw: string): string {
  if (raw === "Z") return "Z"
  const digits = raw.slice(1).replace(":", "")
  return `${raw.slice(0, 1)}${digits.slice(0, 2)}:${digits.slice(2, 4)}`
}

function zonedIso(match: RegExpExecArray, zone: string): string | null {
  const fraction = match[7] === undefined ? "" : `.${`${match[7]}000`.slice(0, 3)}`
  const text = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${fraction}${offsetZone(zone)}`
  return isoOrNull(text)
}

function timestampOf(line: string): string | null {
  const match = TIMESTAMP.exec(line)
  if (match === null) return null
  const zone = match[8]
  if (zone !== undefined) return zonedIso(match, zone)
  return match.index === 0 ? localStamp(match) : null
}

function specOf(line: string): AnomalySpec | undefined {
  for (const spec of ANOMALY_SPECS) {
    for (const prefix of spec.prefixes) if (line.includes(prefix)) return spec
  }
  return undefined
}

function clipSample(line: string): string {
  return line.length <= ANOMALY_SAMPLE_MAX ? line : `${line.slice(0, ANOMALY_SAMPLE_MAX)}…`
}

function rotatedRecently(rotatedAt: string | null, to: string): boolean {
  if (rotatedAt === null) return false
  const rotatedMs = Date.parse(rotatedAt)
  const toMs = Date.parse(to)
  if (!Number.isFinite(rotatedMs) || !Number.isFinite(toMs)) return false
  return toMs - rotatedMs < ANOMALY_MIN_COVERAGE_MS
}

function emptyCounts(): ObserveAnomalyCount[] {
  return ANOMALY_SPECS.map((spec) => ({ key: spec.key, label: spec.label, count: 0, lastAt: null, sample: null }))
}

function emptyAnomalies(fallbackTo: string, truncated: boolean): ObserveAnomalies {
  return { window: { from: fallbackTo, to: fallbackTo }, truncated, counts: emptyCounts() }
}

export function parseAnomalyLines(lines: string[], fallbackTo: string): ObserveAnomalies {
  const hits = new Map<string, AnomalyHit>()
  let cursor: string | null = null
  let first: string | null = null
  let last: string | null = null
  let rotatedAt: string | null = null
  for (const raw of lines) {
    const line = raw.trim()
    if (line === "") continue
    const own = timestampOf(line)
    if (own !== null) {
      cursor = own
      if (first === null) first = own
      last = own
    }
    if (line.includes(ANOMALY_ROTATE_MARK)) rotatedAt = own ?? cursor
    if (line.startsWith(ANOMALY_LOOP_LAG_PREFIX)) continue
    const spec = specOf(line)
    if (spec === undefined) continue
    const hit = hits.get(spec.key) ?? { count: 0, lastAt: null, sample: null }
    hit.count += 1
    hit.lastAt = own ?? cursor
    hit.sample = clipSample(line)
    hits.set(spec.key, hit)
  }
  const from = first ?? fallbackTo
  const to = last ?? fallbackTo
  const coverage = first === null || last === null ? 0 : Date.parse(last) - Date.parse(first)
  const truncated = rotatedRecently(rotatedAt, to) || coverage < ANOMALY_MIN_COVERAGE_MS
  const counts = emptyCounts().map((entry) => {
    const hit = hits.get(entry.key)
    return hit === undefined ? entry : { ...entry, count: hit.count, lastAt: hit.lastAt, sample: hit.sample }
  })
  return { window: { from, to }, truncated, counts }
}

function readTail(file: string, start: number, length: number): string {
  const fd = openSync(file, "r")
  try {
    const buffer = Buffer.allocUnsafe(length)
    const read = readSync(fd, buffer, 0, length, start)
    return buffer.subarray(0, read).toString("utf8")
  } finally {
    closeSync(fd)
  }
}

export function readAnomalies(logPath: string, now: Date): ObserveAnomalies {
  let size: number
  let mtime: string
  try {
    const stat = statSync(logPath)
    size = stat.size
    mtime = stat.mtime.toISOString()
  } catch {
    return emptyAnomalies(now.toISOString(), true)
  }
  const start = Math.max(0, size - ANOMALY_TAIL_BYTES)
  let text: string
  try {
    text = readTail(logPath, start, size - start)
  } catch {
    return emptyAnomalies(mtime, true)
  }
  const lines = text.split("\n")
  if (start > 0 && lines.length > 0) lines.shift()
  return parseAnomalyLines(lines, mtime)
}
