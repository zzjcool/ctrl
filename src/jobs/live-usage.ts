import { closeSync, openSync, readSync, statSync } from "node:fs"
import { jobSessionFiles, resolveJobSession } from "./store.ts"
import type { JobUsage, JobView } from "./store.ts"
import { mergeJobUsage } from "./usage.ts"

const MAX_READ_BYTES = 8 * 1024 * 1024

const CACHE_LIMIT = 64

const RESOLVE_MS = 1_000

interface Tail {
  from: number
  ino: number
}

interface Entry {
  at: number
  files: string[]
  sinceTs: string | undefined
  tails: Map<string, Tail>
  usage: JobUsage | undefined
}

const cache = new Map<string, Entry>()

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function count(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value))
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return Number(value)
  return 0
}

function usageOfLine(line: string, sinceTs: string | undefined): JobUsage | undefined {
  const text = line.trim()
  if (text === "" || !text.startsWith("{")) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const event = asRecord(parsed)
  if (event === undefined || event.type !== "message") return undefined
  if (sinceTs !== undefined) {
    const at = typeof event.timestamp === "string" ? event.timestamp : ""
    if (at === "" || at < sinceTs) return undefined
  }
  const message = asRecord(event.message)
  if (message === undefined || message.role !== "assistant") return undefined
  const usage = asRecord(message.usage)
  if (usage === undefined) return undefined
  const promptTokens = count(usage.input)
  const completionTokens = count(usage.output)
  if (promptTokens + completionTokens === 0) return undefined
  const model = typeof message.model === "string" ? message.model.trim() : ""
  return {
    calls: 1,
    promptTokens,
    completionTokens,
    cachedTokens: count(usage.cacheRead),
    ...(model === "" ? {} : { model }),
  }
}

function readTail(file: string, from: number, size: number): { text: string; end: number } {
  const length = Math.min(size - from, MAX_READ_BYTES)
  const buffer = Buffer.alloc(length)
  const fd = openSync(file, "r")
  let bytesRead = 0
  try {
    bytesRead = readSync(fd, buffer, 0, length, from)
  } finally {
    closeSync(fd)
  }
  if (bytesRead <= 0) return { text: "", end: from }
  const text = buffer.subarray(0, bytesRead).toString("utf8")
  const cut = text.lastIndexOf("\n")
  if (cut < 0) return { text: "", end: from }
  const complete = text.slice(0, cut + 1)
  return { text: complete, end: from + Buffer.byteLength(complete, "utf8") }
}

function resolveFiles(agentHome: string, job: JobView, entry: Entry | undefined): string[] {
  const own = jobSessionFiles(agentHome, job.id)
  if (own.length > 0) return own
  if (entry !== undefined && entry.files.length > 0) return entry.files
  const session = resolveJobSession(agentHome, job.id)
  return session === undefined ? [] : [session]
}

function readAppend(entry: Entry, file: string): void {
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(file)
  } catch {
    entry.tails.delete(file)
    return
  }
  if (!info.isFile()) return
  const tail = entry.tails.get(file)
  if (tail !== undefined && (tail.ino !== info.ino || info.size < tail.from)) {
    entry.tails.clear()
    entry.usage = undefined
  }
  const from = entry.tails.get(file)?.from ?? 0
  if (info.size <= from) return
  const read = readTail(file, from, info.size)
  if (read.text === "") return
  for (const line of read.text.split("\n")) {
    entry.usage = mergeJobUsage(entry.usage, usageOfLine(line, entry.sinceTs))
  }
  entry.tails.set(file, { from: read.end, ino: info.ino })
}

function entryFor(agentHome: string, job: JobView): Entry {
  const key = `${agentHome}\u0000${job.id}`
  const hit = cache.get(key)
  if (hit !== undefined) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const entry: Entry = {
    at: 0,
    files: [],
    sinceTs: job.continuedFrom === undefined ? undefined : job.startedAt === "" ? undefined : job.startedAt,
    tails: new Map(),
    usage: undefined,
  }
  while (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (oldest.done === true) break
    cache.delete(oldest.value)
  }
  cache.set(key, entry)
  return entry
}

export function liveJobUsage(agentHome: string | undefined, job: JobView): JobUsage | undefined {
  if (job.usage !== undefined) return job.usage
  if (agentHome === undefined) return undefined
  const entry = entryFor(agentHome, job)
  const now = Date.now()
  if (entry.files.length === 0 || now - entry.at >= RESOLVE_MS) {
    entry.files = resolveFiles(agentHome, job, entry)
    entry.at = now
  }
  for (const file of entry.files) readAppend(entry, file)
  return entry.usage
}

