import { closeSync, openSync, readSync, statSync } from "node:fs"
import type { WorkerUsage } from "../ports/worker.ts"
import type { DatabaseSync } from "node:sqlite"
import { recordUsage } from "../memory/usage.ts"
import { countTokens, jobPaths, normalizeJobUsage } from "./store.ts"
import type { JobMeta, JobUsage } from "./store.ts"

export const WORKER_USAGE_KIND = "worker"

const MAX_USAGE_LOG_BYTES = 64 * 1024 * 1024

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function usageEventOf(line: string): JobUsage | undefined {
  const event = parseEvent(line)
  if (event === undefined || event.type !== "message_end") return undefined
  const message = asRecord(event.message)
  if (message === undefined || message.role !== "assistant") return undefined
  return usageOfMessage(message)
}

function parseEvent(line: string): Record<string, unknown> | undefined {
  const text = line.trim()
  if (!text.startsWith("{")) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return asRecord(parsed)
}

function usageOfMessage(message: Record<string, unknown>): JobUsage | undefined {
  const usage = asRecord(message.usage)
  if (usage === undefined) return undefined
  const cachedTokens = countTokens(usage.cacheRead)
  const cacheWriteTokens = countTokens(usage.cacheWrite)
  const promptTokens = countTokens(usage.input) + cachedTokens + cacheWriteTokens
  const completionTokens = countTokens(usage.output)
  if (promptTokens + completionTokens === 0) return undefined
  const name = typeof message.responseModel === "string" && message.responseModel.trim() !== ""
    ? message.responseModel.trim()
    : typeof message.model === "string" && message.model.trim() !== ""
      ? message.model.trim()
      : undefined
  return {
    calls: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
    ...(name === undefined ? {} : { model: name }),
  }
}

export function jobUsageOfWorkerUsage(usage: WorkerUsage | undefined): JobUsage | undefined {
  if (usage === undefined) return undefined
  return normalizeJobUsage({
    calls: usage.calls ?? 1,
    promptTokens: usage.promptTokens ?? 0,
    completionTokens: usage.completionTokens ?? 0,
    cachedTokens: usage.cachedTokens ?? 0,
    ...(usage.model === undefined ? {} : { model: usage.model }),
  })
}

export function mergeJobUsage(first: JobUsage | undefined, second: JobUsage | undefined): JobUsage | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  const merged: JobUsage = {
    calls: first.calls + second.calls,
    promptTokens: first.promptTokens + second.promptTokens,
    completionTokens: first.completionTokens + second.completionTokens,
    cachedTokens: first.cachedTokens + second.cachedTokens,
  }
  const model = second.model ?? first.model
  if (model !== undefined) merged.model = model
  return merged
}

export function parseWorkerUsage(text: string): JobUsage | undefined {
  let total: JobUsage | undefined
  let sawAssistantMessageEnd = false
  for (const line of text.split("\n")) {
    const event = parseEvent(line)
    if (event === undefined) continue
    const type = event.type
    if (type === "turn_start") {
      sawAssistantMessageEnd = false
      continue
    }
    if (type === "message_end") {
      const message = asRecord(event.message)
      if (message === undefined || message.role !== "assistant") continue
      sawAssistantMessageEnd = true
      total = mergeJobUsage(total, usageOfMessage(message))
      continue
    }
    if (type === "turn_end") {
      const message = asRecord(event.message)
      if (!sawAssistantMessageEnd && message !== undefined && message.role === "assistant") {
        total = mergeJobUsage(total, usageOfMessage(message))
      }
      sawAssistantMessageEnd = false
    }
  }
  return normalizeJobUsage(total)
}

interface UsageSegment {
  usage?: JobUsage
  from: number
}

export function readUsageSegment(file: string, fromBytes: number): UsageSegment {
  let size: number
  try {
    const info = statSync(file)
    if (!info.isFile()) return { from: fromBytes }
    size = info.size
  } catch {
    return { from: fromBytes }
  }
  const start = Math.max(0, fromBytes)
  if (size <= start) return { from: start }
  const length = Math.min(size - start, MAX_USAGE_LOG_BYTES)
  const buffer = Buffer.alloc(length)
  const fd = openSync(file, "r")
  let bytesRead = 0
  try {
    bytesRead = readSync(fd, buffer, 0, length, start)
  } finally {
    closeSync(fd)
  }
  if (bytesRead <= 0) return { from: start }
  const text = buffer.subarray(0, bytesRead).toString("utf8")
  const cut = text.lastIndexOf("\n")
  if (cut < 0) return { from: start }
  const complete = text.slice(0, cut + 1)
  const usage = parseWorkerUsage(complete)
  return {
    ...(usage === undefined ? {} : { usage }),
    from: start + Buffer.byteLength(complete, "utf8"),
  }
}

export function collectJobUsage(agentHome: string, id: string, fromBytes: number = 0): UsageSegment {
  return readUsageSegment(jobPaths(agentHome, id).logPath, fromBytes)
}

export function workerDurationMs(meta: Pick<JobMeta, "startedAt" | "settledAt">, now: number): number {
  if (typeof meta.startedAt !== "string" || meta.startedAt === "") return 0
  const started = Date.parse(meta.startedAt)
  if (!Number.isFinite(started)) return 0
  const settled = typeof meta.settledAt === "string" && meta.settledAt !== "" ? Date.parse(meta.settledAt) : Number.NaN
  const ended = Number.isFinite(settled) ? settled : now
  if (!Number.isFinite(ended)) return 0
  const elapsed = ended - started
  return elapsed > 0 ? Math.trunc(elapsed) : 0
}

function focusTriggerIdOfJob(db: DatabaseSync, jobId: string): string | undefined {
  try {
    const row = db.prepare("SELECT focus_id FROM jobs WHERE id = ? LIMIT 1").get(jobId) as Record<string, unknown> | undefined
    const focusId = typeof row?.focus_id === "string" ? row.focus_id.trim() : ""
    if (focusId === "") return undefined
    const focusRow = db.prepare("SELECT trigger_id FROM focus WHERE id = ? LIMIT 1").get(focusId) as Record<string, unknown> | undefined
    const raw = focusRow?.trigger_id
    if (typeof raw !== "string") return undefined
    const trimmed = raw.trim()
    return trimmed === "" ? undefined : trimmed
  } catch {
    return undefined
  }
}

export function recordWorkerUsage(
  db: DatabaseSync,
  jobId: string,
  usage: JobUsage,
  ms: number = 0,
  triggerId?: string | null,
): void {
  const explicit = typeof triggerId === "string" ? triggerId.trim() : ""
  const resolved = explicit === "" ? focusTriggerIdOfJob(db, jobId) : explicit
  recordUsage(db, {
    kind: WORKER_USAGE_KIND,
    jobId,
    model: usage.model ?? null,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedTokens: usage.cachedTokens,
    ms,
    ok: true,
    ...(resolved === undefined ? {} : { triggerId: resolved }),
  })
}

export function formatJobUsage(usage: JobUsage): string {
  const parts = [`calls: ${usage.calls}`, `tokens: ${usage.promptTokens + usage.completionTokens}`]
  if (usage.cachedTokens > 0) parts.push(`cached: ${usage.cachedTokens}`)
  if (usage.model !== undefined) parts.push(`model: ${usage.model}`)
  return parts.join("  ")
}
