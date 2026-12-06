import { readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "./db.ts"
import { addMemoryEdge } from "./edges.ts"
import { errorMessage } from "./events.ts"
import {
  META_MEMORIES_ADDED_SINCE_GC,
  mapRow,
  supersedeMemory,
  updateMemory,
  type MemoryRow,
} from "./memories.ts"
import { normalizeMemoryText } from "./memory-text.ts"

export const GC_MEMORIES_SINCE = META_MEMORIES_ADDED_SINCE_GC

export const GC_LAST_AT = "gc_last_at"

export const GC_CURSOR = "gc.cursor"

export const GC_NEW_MEMORIES_THRESHOLD = 100

export const GC_MAX_INTERVAL_MS = 7 * 24 * 60 * 60_000

export const GC_SIMILARITY_THRESHOLD = 0.8

export const GC_MIN_TOKENS = 3

export const GC_CANDIDATE_LIMIT = 2000

export const GC_CLUSTER_LIMIT = 32

export const GC_REFINE_MAX_CHARS = 500

export const GC_REFINE_MAX_TOKENS = 200

export const DREAM_RUN_KEEP = 200

export const DREAM_RUN_KEEP_MS = 30 * 24 * 60 * 60_000

export const MAX_PROFILE_HISTORY = 30

export const PROFILE_HISTORY_DIRNAME = "profile.history"

export const PROFILE_HISTORY_SUFFIX = ".md"

export const GC_REFINE_INSTRUCTIONS =
  "Several memories say nearly the same thing. Merge them into ONE durable statement. " +
  "Reply with that statement and nothing else — no prose, no JSON, no code fence. " +
  "Keep every fact they share, drop nothing that is still true, and write it in the language they are written in."

export interface GcLlm {
  complete(request: {
    messages: Array<{ role: "system" | "user" | "assistant" | "tool"; content: string }>
    maxTokens?: number
  }): Promise<{ text: string }>
}

export interface GcOptions {
  agentHome?: string
  now?: Date
  llm?: GcLlm
  signal?: AbortSignal
  warn?: (message: string) => void
}

export interface GcResult {
  ran: boolean
  reason: string
  clusters: number
  merged: number
  prunedRuns: number
  prunedHistory: number
}

export type GcGateReason = "memories" | "interval" | "none" | "first"

export interface GcGate {
  reason: GcGateReason
  since: number
  lastAt?: string
}

function idleResult(ran: boolean, reason: string): GcResult {
  return { ran, reason, clusters: 0, merged: 0, prunedRuns: 0, prunedHistory: 0 }
}

export function gcGate(db: DatabaseSync, now: Date): GcGate {
  let since = 0
  let lastAt: string | undefined
  try {
    const raw = readMeta(db, GC_MEMORIES_SINCE)
    const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
    since = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    lastAt = readMeta(db, GC_LAST_AT)
  } catch {
    return { reason: "none", since: 0 }
  }
  if (since >= GC_NEW_MEMORIES_THRESHOLD) return { reason: "memories", since, ...(lastAt !== undefined ? { lastAt } : {}) }
  if (lastAt === undefined || lastAt.trim() === "") return { reason: "first", since }
  const at = Date.parse(lastAt)
  if (!Number.isFinite(at)) return { reason: "interval", since, lastAt }
  return { reason: now.getTime() - at >= GC_MAX_INTERVAL_MS ? "interval" : "none", since, lastAt }
}

const POLARITY_MARKERS = [
  "绝不",
  "不要",
  "不能",
  "不可",
  "禁止",
  "禁用",
  "关闭",
  "开启",
  "启用",
  "不",
  "没",
  "无",
  "非",
  "别",
  "勿",
  "禁",
  "只",
  "cannot",
  "never",
  "without",
  "disable",
  "disabled",
  "enable",
  "enabled",
  "dont",
  "don't",
  "not",
  "no",
] as const

export function memoryTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const normalized = normalizeMemoryText(text)
  for (const match of normalized.matchAll(/[a-z0-9_]+/gu)) {
    if (match[0] !== "") tokens.add(match[0])
  }
  const runs = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []
  for (const run of runs) {
    const points = Array.from(run)
    if (points.length === 1) {
      tokens.add(points[0]!)
      continue
    }
    for (let index = 0; index + 2 <= points.length; index += 1) {
      tokens.add(points.slice(index, index + 2).join(""))
    }
  }
  return tokens
}

function numericSignature(text: string): string {
  const matches = normalizeMemoryText(text).match(/\d+(?:[._:-]\d+)*/gu) ?? []
  return [...new Set(matches)].sort().join(",")
}

function polaritySignature(text: string): string {
  const normalized = normalizeMemoryText(text)
  const found: string[] = []
  const asciiWords = new Set(normalized.match(/[a-z']+/gu) ?? [])
  for (const marker of POLARITY_MARKERS) {
    if (/^[a-z']+$/u.test(marker)) {
      if (asciiWords.has(marker)) found.push(marker)
    } else if (normalized.includes(marker)) {
      found.push(marker)
    }
  }
  return found.join(",")
}

export function tokenSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) {
    if (right.has(token)) shared += 1
  }
  const union = left.size + right.size - shared
  return union <= 0 ? 0 : shared / union
}

export function memoryClusters(
  rows: MemoryRow[],
  opts: { threshold?: number; minTokens?: number; limit?: number } = {},
): MemoryRow[][] {
  const threshold = clampUnit(opts.threshold ?? GC_SIMILARITY_THRESHOLD, GC_SIMILARITY_THRESHOLD)
  const minTokens = Math.max(1, Math.floor(opts.minTokens ?? GC_MIN_TOKENS))
  const limit = Math.max(1, Math.floor(opts.limit ?? GC_CLUSTER_LIMIT))
  const prepared = rows
    .filter((row) => row.supersededBy === undefined)
    .map((row) => ({
      row,
      tokens: memoryTokens(row.text),
      numbers: numericSignature(row.text),
      polarity: polaritySignature(row.text),
    }))
    .filter((entry) => entry.tokens.size >= minTokens)
  const taken = new Set<string>()
  const clusters: MemoryRow[][] = []
  for (let index = 0; index < prepared.length && clusters.length < limit; index += 1) {
    const anchor = prepared[index]
    if (anchor === undefined || taken.has(anchor.row.id)) continue
    const members = [anchor]
    for (let other = index + 1; other < prepared.length; other += 1) {
      const candidate = prepared[other]
      if (candidate === undefined || taken.has(candidate.row.id)) continue
      if (candidate.row.kind !== anchor.row.kind) continue
      if (candidate.numbers !== anchor.numbers) continue
      if (candidate.polarity !== anchor.polarity) continue
      if (tokenSimilarity(anchor.tokens, candidate.tokens) < threshold) continue
      members.push(candidate)
    }
    if (members.length < 2) continue
    for (const member of members) taken.add(member.row.id)
    clusters.push(members.map((member) => member.row))
  }
  return clusters
}

export function clusterKeeper(cluster: MemoryRow[]): MemoryRow | undefined {
  return [...cluster].sort(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) ||
      right.importance - left.importance ||
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.id.localeCompare(right.id),
  )[0]
}

export function liveMemories(db: DatabaseSync, opts: { after?: string; limit?: number } = {}): MemoryRow[] {
  const limit = Math.max(1, Math.floor(opts.limit ?? GC_CANDIDATE_LIMIT))
  const after = opts.after ?? ""
  try {
    if (after === "") {
      const rows = db
        .prepare("SELECT * FROM memories WHERE superseded_by IS NULL ORDER BY id ASC LIMIT ?")
        .all(limit) as unknown[]
      return rows.map((row) => mapRow(row))
    }
    const rows = db
      .prepare("SELECT * FROM memories WHERE superseded_by IS NULL AND id > ? ORDER BY id ASC LIMIT ?")
      .all(after, limit) as unknown[]
    const remaining = limit - rows.length
    if (remaining <= 0) return rows.map((row) => mapRow(row))
    const wrapped = db
      .prepare("SELECT * FROM memories WHERE superseded_by IS NULL AND id <= ? ORDER BY id ASC LIMIT ?")
      .all(after, remaining) as unknown[]
    return [...rows, ...wrapped].map((row) => mapRow(row))
  } catch {
    return []
  }
}

async function refineCluster(
  keeper: MemoryRow,
  others: MemoryRow[],
  opts: { llm?: GcLlm; warn?: (message: string) => void },
): Promise<string | undefined> {
  const llm = opts.llm
  if (llm === undefined || others.length === 0) return undefined
  const texts = [keeper.text, ...others.map((row) => row.text)]
  let reply: { text: string }
  try {
    reply = await llm.complete({
      messages: [
        { role: "system", content: GC_REFINE_INSTRUCTIONS },
        { role: "user", content: texts.map((text, index) => `${index + 1}. ${text}`).join("\n") },
      ],
      maxTokens: GC_REFINE_MAX_TOKENS,
    })
  } catch (error) {
    opts.warn?.(`memory gc: refine failed: ${errorMessage(error)}`)
    return undefined
  }
  const text = typeof reply?.text === "string" ? reply.text.trim() : ""
  if (text === "" || Array.from(text).length > GC_REFINE_MAX_CHARS) return undefined
  if (text.includes("{") || text.includes("```")) return undefined
  return text
}

async function mergeCluster(
  db: DatabaseSync,
  cluster: MemoryRow[],
  opts: { now: Date; llm?: GcLlm; warn?: (message: string) => void },
): Promise<number> {
  const keeper = clusterKeeper(cluster)
  if (keeper === undefined) return 0
  const others = cluster.filter((row) => row.id !== keeper.id)
  if (others.length === 0) return 0
  const refined = await refineCluster(keeper, others, opts)
  let merged = 0
  let begun = false
  try {
    db.exec("SAVEPOINT gc_merge_cluster")
    begun = true
    if (refined !== undefined && refined !== keeper.text) {
      try {
        updateMemory(db, keeper.id, { text: refined }, opts.now)
      } catch (error) {
        opts.warn?.(`memory gc: refine skipped for ${keeper.id}: ${errorMessage(error)}`)
      }
    }
    for (const row of others) {
      if (!supersedeMemory(db, row.id, keeper.id, opts.now)) continue
      addMemoryEdge(db, keeper.id, row.id, "refines", opts.now)
      merged += 1
    }
    db.exec("RELEASE gc_merge_cluster")
  } catch (error) {
    if (begun) {
      try {
        db.exec("ROLLBACK TO gc_merge_cluster")
        db.exec("RELEASE gc_merge_cluster")
      } catch {

      }
    }
    throw error
  }
  return merged
}

export function pruneDreamRuns(db: DatabaseSync, now: Date = new Date()): number {
  let rows: Array<{ id: string; started_at: unknown }> = []
  try {
    rows = db
      .prepare("SELECT id, started_at FROM dream_runs ORDER BY started_at DESC, id DESC")
      .all() as Array<{ id: string; started_at: unknown }>
  } catch {
    return 0
  }
  if (rows.length <= 1) return 0
  const newest = rows[0]?.id
  const cutoff = now.getTime() - DREAM_RUN_KEEP_MS
  const keep = new Set<string>()
  for (let index = 0; index < Math.min(rows.length, DREAM_RUN_KEEP); index += 1) {
    const id = rows[index]?.id
    if (typeof id === "string") keep.add(id)
  }
  for (const row of rows) {
    if (typeof row.id !== "string" || typeof row.started_at !== "string") continue
    const at = Date.parse(row.started_at)
    if (Number.isFinite(at) && at >= cutoff) keep.add(row.id)
  }
  const toDelete = rows
    .map((row) => (typeof row.id === "string" ? row.id : ""))
    .filter((id) => id !== "" && id !== newest && !keep.has(id))
  if (toDelete.length === 0) return 0
  const remove = db.prepare("DELETE FROM dream_runs WHERE id = ?")
  let pruned = 0
  let begun = false
  try {
    db.exec("SAVEPOINT gc_prune_dream_runs")
    begun = true
    for (const id of toDelete) {
      const result = remove.run(id)
      pruned += Number(result.changes ?? 0)
    }
    db.exec("RELEASE gc_prune_dream_runs")
  } catch (error) {
    if (begun) {
      try {
        db.exec("ROLLBACK TO gc_prune_dream_runs")
        db.exec("RELEASE gc_prune_dream_runs")
      } catch {

      }
    }
    throw error
  }
  return pruned
}

export function trimProfileHistory(agentHome: string, keep: number = MAX_PROFILE_HISTORY): string[] {
  const dir = join(agentHome, PROFILE_HISTORY_DIRNAME)
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(PROFILE_HISTORY_SUFFIX))
      .sort()
  } catch {
    return []
  }
  const limit = Math.max(1, Math.floor(keep))
  if (names.length <= limit) return []
  const newest = names[names.length - 1]
  const removed: string[] = []
  for (const name of names.slice(0, names.length - limit)) {
    if (name === newest) continue
    try {
      rmSync(join(dir, name), { force: true })
      removed.push(name)
    } catch {

    }
  }
  return removed
}

function gcCursor(db: DatabaseSync): string | undefined {
  try {
    const raw = readMeta(db, GC_CURSOR)
    return raw !== undefined && raw !== "" ? raw : undefined
  } catch {
    return undefined
  }
}

export async function runGc(db: DatabaseSync, opts: GcOptions = {}): Promise<GcResult> {
  const now = opts.now ?? new Date()
  const result = idleResult(true, "forced")
  const warn = opts.warn ?? (() => undefined)
  const cursor = gcCursor(db)
  const candidates = liveMemories(db, cursor === undefined ? {} : { after: cursor })
  for (const cluster of memoryClusters(candidates, { limit: GC_CLUSTER_LIMIT })) {
    if (opts.signal?.aborted === true) break
    try {
      const merged = await mergeCluster(db, cluster, {
        now,
        ...(opts.llm !== undefined ? { llm: opts.llm } : {}),
        warn,
      })
      if (merged <= 0) continue
      result.clusters += 1
      result.merged += merged
    } catch (error) {
      warn(`memory gc: cluster skipped: ${errorMessage(error)}`)
    }
  }
  try {
    result.prunedRuns = pruneDreamRuns(db, now)
  } catch (error) {
    warn(`memory gc: dream_runs trim skipped: ${errorMessage(error)}`)
  }
  if (opts.agentHome !== undefined) result.prunedHistory = trimProfileHistory(opts.agentHome).length
  try {
    writeMeta(db, GC_LAST_AT, now.toISOString())
    writeMeta(db, GC_MEMORIES_SINCE, "0")
    const next = candidates.at(-1)?.id
    if (opts.signal?.aborted !== true && next !== undefined) writeMeta(db, GC_CURSOR, next)
  } catch (error) {
    warn(`memory gc: watermark not recorded: ${errorMessage(error)}`)
  }
  return result
}

export async function maybeRunGc(db: DatabaseSync, opts: GcOptions = {}): Promise<GcResult> {
  const now = opts.now ?? new Date()
  const gate = gcGate(db, now)
  if (gate.reason === "none") return idleResult(false, "not-due")
  if (gate.reason === "first") {
    try {
      writeMeta(db, GC_LAST_AT, now.toISOString())
    } catch (error) {
      opts.warn?.(`memory gc: watermark not recorded: ${errorMessage(error)}`)
    }
    return idleResult(false, "seeded")
  }
  const result = await runGc(db, { ...opts, now })
  return { ...result, reason: gate.reason }
}

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(1, value))
}

export function gcWatermarks(db: DatabaseSync): { since: number; lastAt?: string } {
  let since = 0
  try {
    const raw = readMeta(db, GC_MEMORIES_SINCE)
    const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
    since = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    since = 0
  }
  try {
    const lastAt = readMeta(db, GC_LAST_AT)
    return lastAt !== undefined && lastAt.trim() !== "" ? { since, lastAt } : { since }
  } catch {
    return { since }
  }
}
