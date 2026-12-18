import { statSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { jobsByFocus, jobPaths, listJobIds, listJobs } from "../jobs/store.ts"
import type { FocusJobRef, JobView } from "../jobs/store.ts"
import { resolvePaths, storeFile } from "../engine/durable.ts"

export const HOT_CACHE_TTL_MS = 5000

const HOT_CACHE_MAX_ENTRIES = 256

const JOBS_CACHE_MAX = 32

interface CacheEntry {
  value: unknown
  expiresAt: number
}

interface PendingEntry {
  id: number
  promise: Promise<unknown>
}

interface JobsCacheEntry<T> {
  signature: string
  value: T
  expiresAt: number
}

const owners = new WeakMap<object, number>()

let nextOwnerId = 1

let pendingSeq = 0

let hotEpoch = 0

const entries = new Map<string, CacheEntry>()

const pending = new Map<string, PendingEntry>()

const jobsLists = new Map<string, JobsCacheEntry<JobView[]>>()

const jobsFocuses = new Map<string, JobsCacheEntry<Map<string, FocusJobRef[]>>>()

function ownerKey(owner: object): string {
  const known = owners.get(owner)
  if (known !== undefined) return String(known)
  const id = nextOwnerId
  nextOwnerId += 1
  owners.set(owner, id)
  return String(id)
}

function cacheKeyOf(owner: object, key: string): string {
  return `${ownerKey(owner)}\u0000${key}`
}

function trimEntries(): void {
  while (entries.size > HOT_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next()
    if (oldest.done === true) break
    entries.delete(oldest.value)
  }
}

export async function cachedHot<T>(
  owner: object,
  key: string | undefined,
  load: () => T | Promise<T>,
  ttlMs: number = HOT_CACHE_TTL_MS,
): Promise<T> {
  if (key === undefined) return await load()
  const fullKey = cacheKeyOf(owner, key)
  const now = Date.now()
  const cached = entries.get(fullKey)
  if (cached !== undefined) {
    if (cached.expiresAt > now) return cached.value as T
    entries.delete(fullKey)
  }
  const waiting = pending.get(fullKey)
  if (waiting !== undefined) return (await waiting.promise) as T
  const epoch = hotEpoch
  const id = ++pendingSeq
  const promise = (async (): Promise<T> => {
    try {
      const value = await load()
      if (epoch === hotEpoch) {
        entries.delete(fullKey)
        entries.set(fullKey, { value, expiresAt: Date.now() + ttlMs })
        trimEntries()
      }
      return value
    } finally {
      if (pending.get(fullKey)?.id === id) pending.delete(fullKey)
    }
  })()
  pending.set(fullKey, { id, promise: promise as Promise<unknown> })
  return await promise
}

export function cachedHotSync<T>(
  owner: object,
  key: string | undefined,
  load: () => T,
  ttlMs: number = HOT_CACHE_TTL_MS,
): T {
  if (key === undefined) return load()
  const fullKey = cacheKeyOf(owner, key)
  const now = Date.now()
  const cached = entries.get(fullKey)
  if (cached !== undefined) {
    if (cached.expiresAt > now) return cached.value as T
    entries.delete(fullKey)
  }
  const epoch = hotEpoch
  const value = load()
  if (epoch === hotEpoch) {
    entries.delete(fullKey)
    entries.set(fullKey, { value, expiresAt: Date.now() + ttlMs })
    trimEntries()
  }
  return value
}

export function invalidateHotCache(): void {
  hotEpoch += 1
  entries.clear()
  pending.clear()
  jobsLists.clear()
  jobsFocuses.clear()
}

export function __resetHotCacheForTests(): void {
  invalidateHotCache()
}

function fileStamp(file: string): string {
  try {
    const info = statSync(file, { bigint: true })
    return `${info.ino}:${info.size}:${info.mtimeNs}`
  } catch {
    return "-"
  }
}

export function memorySignature(db: DatabaseSync | undefined): string | undefined {
  if (db === undefined) return "none"
  try {
    const version = db.prepare("PRAGMA data_version").get() as Record<string, unknown> | undefined
    const changes = db.prepare("SELECT total_changes() AS n").get() as Record<string, unknown> | undefined
    const schema = db.prepare("PRAGMA schema_version").get() as Record<string, unknown> | undefined
    return `${String(version?.data_version ?? "")}:${String(changes?.n ?? "")}:${String(schema?.schema_version ?? "")}`
  } catch {
    return undefined
  }
}

function jobIdsSignature(
  agentHome: string,
  stamp: (paths: ReturnType<typeof jobPaths>) => string,
): string | undefined {
  if (agentHome === "") return "no-home"
  try {
    const ids = listJobIds(agentHome)
    return ids.map((id) => `${id}:${stamp(jobPaths(agentHome, id))}`).join("|")
  } catch {
    return undefined
  }
}

export function jobsMetaSignature(agentHome: string): string | undefined {
  return jobIdsSignature(agentHome, (paths) => fileStamp(paths.metaPath))
}

export function jobsSignature(agentHome: string): string | undefined {
  return jobIdsSignature(agentHome, (paths) => `${fileStamp(paths.metaPath)}:${fileStamp(paths.logPath)}`)
}

export function sessionSignature(agentHome: string, sessionId: string): string | undefined {
  try {
    const paths = resolvePaths(agentHome)
    const store = storeFile(paths)
    return `${fileStamp(paths.eventsFile(sessionId))}|${fileStamp(store)}:${fileStamp(`${store}-wal`)}`
  } catch {
    return undefined
  }
}

export function listJobsCached(
  agentHome: string,
  opts: { limit?: number; offset?: number } = {},
): JobView[] {
  const signature = jobsMetaSignature(agentHome)
  if (signature === undefined) return listJobs(agentHome, opts)
  const key = `${agentHome}\u0000${opts.limit ?? ""}\u0000${opts.offset ?? ""}`
  const now = Date.now()
  const hit = jobsLists.get(key)
  if (hit !== undefined && hit.signature === signature && hit.expiresAt > now) return hit.value
  const value = listJobs(agentHome, opts)
  jobsLists.delete(key)
  while (jobsLists.size >= JOBS_CACHE_MAX) {
    const oldest = jobsLists.keys().next()
    if (oldest.done === true) break
    jobsLists.delete(oldest.value)
  }
  jobsLists.set(key, { signature, value, expiresAt: now + HOT_CACHE_TTL_MS })
  return value
}

export function cachedJobsByFocus(agentHome: string): Map<string, FocusJobRef[]> {
  const signature = jobsMetaSignature(agentHome)
  if (signature === undefined) return jobsByFocus(agentHome)
  const now = Date.now()
  const hit = jobsFocuses.get(agentHome)
  if (hit !== undefined && hit.signature === signature && hit.expiresAt > now) return hit.value
  const value = jobsByFocus(agentHome)
  jobsFocuses.delete(agentHome)
  while (jobsFocuses.size >= JOBS_CACHE_MAX) {
    const oldest = jobsFocuses.keys().next()
    if (oldest.done === true) break
    jobsFocuses.delete(oldest.value)
  }
  jobsFocuses.set(agentHome, { signature, value, expiresAt: now + HOT_CACHE_TTL_MS })
  return value
}
