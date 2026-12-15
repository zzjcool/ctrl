import type { SessionEvent } from "../engine/types.ts"
import { isRecord } from "../shared/strings.ts"
import { DEFAULT_MEMORY_STATE, MEMORY_STATES, type MemoryState } from "./state.ts"
import { asInteger, asNumber, asString, newPrefixedId } from "./values.ts"

export const MEMORY_KINDS = ["fact", "preference", "decision", "event", "skill", "lesson"] as const

export type MemoryKindName = (typeof MEMORY_KINDS)[number]

export const DEFAULT_MEMORY_KIND: MemoryKindName = "fact"

export const LESSON_KIND: MemoryKindName = "lesson"

export const DEFAULT_IMPORTANCE = 0.5

export { DEFAULT_MEMORY_STATE, MEMORY_STATES } from "./state.ts"
export type { MemoryState } from "./state.ts"

export const ACTIVE_MEMORY_STATES: readonly MemoryState[] = ["raw", "live"]

export const MAX_MEMORY_TEXT = 2_000

export const DEFAULT_MEMORY_LIMIT = 20

export const MAX_MEMORY_LIMIT = 100

export const MAX_MEMORY_TAGS = 12

export const PROTECTED_IMPORTANCE = 0.9

export const ABSORB_ATTEMPTS = 5

export const SQLITE_CONSTRAINT_UNIQUE = 2067

export const MEMORY_EDGE_KINDS = ["refines", "contradicts", "supports", "derives", "related"] as const

export type MemoryEdgeKind = (typeof MEMORY_EDGE_KINDS)[number]

export const DEFAULT_MEMORY_EDGE_KIND: MemoryEdgeKind = "related"

export interface MemoryReason {
  op: string
  evidence: string[]
  note?: string
  runId?: string
}

export interface MemoryRow {
  id: string
  kind: string
  text: string
  tags: string[]
  importance: number
  state: MemoryState
  createdAt: string
  updatedAt: string
  accessCount: number
  pinned: boolean
  lastRecalledAt?: string
  intoId?: string
  reason?: MemoryReason
  sourceFrom?: number
  sourceTo?: number
  origin?: string
}

export interface MemoryEdge {
  fromId: string
  toId: string
  kind: string
}

export interface MemoryEdgeInput {
  from?: string
  to?: string
  text?: string
  kind?: string
}

export interface AddMemoryInput {
  text: string
  kind?: string
  tags?: string[]
  importance?: number
  sourceSeqs?: number[]
  id?: string
  origin?: string
  now?: Date
}

export interface AddMemoryResult {
  memory: MemoryRow
  created: boolean
}

export interface MergeInput {
  tags: string[]
  importance: number
  seqs: number[]
  stamp: string
  origin?: string
}

export interface MergedFields {
  tags: string[]
  importance: number
  sourceFrom?: number
  sourceTo?: number
  origin?: string
}

export interface ListMemoriesOptions {
  states?: readonly MemoryState[]
  kind?: string
  query?: string
  limit?: number
  now?: Date
}

export interface MemoryPatch {
  pinned?: boolean
}

export interface StateChangeOptions {
  intoId?: string
  reason?: MemoryReason
}

export interface RebuildDegradation {
  sourcesCompacted: number
  sourcesMissing: number
}

export interface PlannedWrite {
  id: string
  kind: string
  text: string
  at: Date
  from: number
  to: number
}

export interface RebuildPlan {
  writes: PlannedWrite[]
  degraded: RebuildDegradation
  firstKeptSeq?: number
}

export interface FoldedMemory {
  tags: string[]
  importance: number
  pinned: boolean
  accessCount: number
  lastRecalledAt?: string
}

export function isMemoryKind(value: unknown): value is MemoryKindName {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value)
}

export function isMemoryState(value: unknown): value is MemoryState {
  return typeof value === "string" && (MEMORY_STATES as readonly string[]).includes(value)
}

export function isActiveState(value: unknown): value is MemoryState {
  return value === "raw" || value === "live"
}

export function isMemoryEdgeKind(value: unknown): value is MemoryEdgeKind {
  return typeof value === "string" && (MEMORY_EDGE_KINDS as readonly string[]).includes(value)
}

export function cleanEdgeKind(value: unknown): MemoryEdgeKind | undefined {
  if (typeof value !== "string") return undefined
  const kind = value.trim().toLowerCase()
  return isMemoryEdgeKind(kind) ? kind : undefined
}

export function cleanKindHint(value: unknown): MemoryKindName | undefined {
  if (typeof value !== "string") return undefined
  const kind = value.trim().toLowerCase()
  return isMemoryKind(kind) ? kind : undefined
}

export function cleanStateHint(value: unknown): MemoryState | undefined {
  if (typeof value !== "string") return undefined
  const state = value.trim().toLowerCase()
  return isMemoryState(state) ? state : undefined
}

export function newMemoryId(now: Date = new Date()): string {
  return newPrefixedId("mem", now)
}

export function isProtectedMemory(row: Pick<MemoryRow, "pinned" | "importance" | "kind">): boolean {
  if (row.pinned) return true
  if (row.importance >= PROTECTED_IMPORTANCE) return true
  return row.kind === "decision"
}

export function isActiveHashConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if ((error as { errcode?: unknown }).errcode !== SQLITE_CONSTRAINT_UNIQUE) return false
  const message = error.message.toLowerCase()
  return message.includes("memories_active_hash") || message.includes("memories.normalized_hash")
}

export function mapRow(raw: unknown): MemoryRow {
  const row = isRecord(raw) ? raw : {}
  const created = asString(row.created_at) ?? ""
  const lastRecalled = asString(row.last_recalled_at)
  const intoId = asString(row.into_id)
  const reason = parseReason(asString(row.reason))
  const state = cleanStateHint(row.state) ?? DEFAULT_MEMORY_STATE
  const sourceFrom = asInteger(row.source_from)
  const sourceTo = asInteger(row.source_to)
  const origin = asString(row.origin)
  return {
    id: asString(row.id) ?? "",
    kind: asString(row.kind) ?? DEFAULT_MEMORY_KIND,
    text: asString(row.text) ?? "",
    tags: parseTags(asString(row.tags)),
    importance: asNumber(row.importance) ?? DEFAULT_IMPORTANCE,
    state,
    createdAt: created,
    updatedAt: asString(row.updated_at) ?? created,
    accessCount: asInteger(row.access_count) ?? 0,
    pinned: (asInteger(row.pinned) ?? 0) === 1,
    ...(lastRecalled !== undefined ? { lastRecalledAt: lastRecalled } : {}),
    ...(intoId !== undefined && intoId !== "" ? { intoId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(sourceFrom !== undefined ? { sourceFrom } : {}),
    ...(sourceTo !== undefined ? { sourceTo } : {}),
    ...(origin !== undefined && origin !== "" ? { origin } : {}),
  }
}

export function parseTags(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : []
  } catch {
    return []
  }
}

export function parseReason(raw: string | undefined): MemoryReason | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return undefined
    const op = asString(parsed.op) ?? ""
    if (op === "") return undefined
    const evidence = Array.isArray(parsed.evidence)
      ? parsed.evidence.filter((entry): entry is string => typeof entry === "string")
      : []
    const note = asString(parsed.note)
    const runId = asString(parsed.runId)
    return { op, evidence, ...(note !== undefined ? { note } : {}), ...(runId !== undefined ? { runId } : {}) }
  } catch {
    return undefined
  }
}

export function cleanTags(tags: string[] | undefined): string[] {
  if (tags === undefined) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const tag of tags) {
    if (typeof tag !== "string") continue
    const clean = tag.trim().slice(0, 64)
    if (clean === "" || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_MEMORY_TAGS) break
  }
  return out
}

export function cleanSeqs(seqs: number[] | undefined): number[] {
  if (seqs === undefined) return []
  const clean = seqs.filter((seq) => Number.isFinite(seq)).map((seq) => Math.trunc(seq))
  if (clean.length === 0) return []
  return [Math.min(...clean), Math.max(...clean)]
}

export function clamp01(value: unknown, fallback: number): number {
  const parsed = asNumber(value)
  if (parsed === undefined) return fallback
  return Math.max(0, Math.min(1, parsed))
}

export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

export function cleanMemoryOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim().slice(0, 200)
  return clean === "" ? undefined : clean
}

export function mergeOrigins(first: string | undefined, second: string | undefined): string | undefined {
  const parts: string[] = []
  for (const raw of [first, second]) {
    if (raw === undefined) continue
    for (const part of raw.split(",")) {
      const clean = part.trim()
      if (clean === "" || parts.includes(clean)) continue
      parts.push(clean)
    }
  }
  if (parts.length === 0) return undefined
  return parts.join(",").slice(0, 500)
}

export function mergedFields(row: MemoryRow, merge: MergeInput): MergedFields {
  const sourceFrom = merge.seqs.length === 0 ? row.sourceFrom : merge.seqs[0]
  const sourceTo = merge.seqs.length === 0 ? row.sourceTo : merge.seqs[1]
  const origin = mergeOrigins(row.origin, merge.origin)
  return {
    tags: cleanTags([...row.tags, ...merge.tags]),
    importance: Math.max(row.importance, merge.importance),
    ...(sourceFrom === undefined ? {} : { sourceFrom }),
    ...(sourceTo === undefined ? {} : { sourceTo }),
    ...(origin === undefined ? {} : { origin }),
  }
}

export function latestStamp(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return left >= right ? left : right
}

export function foldMemories(keeper: MemoryRow, absorbed: readonly MemoryRow[]): FoldedMemory {
  const folded = absorbed.reduce<MemoryRow>(
    (into, row) => ({
      ...into,
      tags: cleanTags([...into.tags, ...row.tags]),
      importance: Math.max(into.importance, row.importance),
      pinned: into.pinned || row.pinned,
      accessCount: Math.max(into.accessCount, row.accessCount),
      lastRecalledAt: latestStamp(into.lastRecalledAt, row.lastRecalledAt),
    }),
    keeper,
  )
  return {
    tags: folded.tags,
    importance: folded.importance,
    pinned: folded.pinned,
    accessCount: folded.accessCount,
    ...(folded.lastRecalledAt === undefined ? {} : { lastRecalledAt: folded.lastRecalledAt }),
  }
}

export function planRebuildWrites(events: readonly SessionEvent[]): RebuildPlan {
  const ordered = [...events].sort((left, right) => left.seq - right.seq)
  const writes: PlannedWrite[] = []
  const degraded: RebuildDegradation = { sourcesCompacted: 0, sourcesMissing: 0 }
  let turnSeq: number | undefined
  let firstKeptSeq: number | undefined
  for (const event of ordered) {
    if (event.type === "user_message") {
      turnSeq = event.seq
      continue
    }
    if (event.type === "compaction") {
      firstKeptSeq = event.data.firstKeptSeq
      continue
    }
    if (event.type !== "memory_write") continue
    const missing = turnSeq === undefined
    const from = turnSeq ?? event.seq
    const compacted = firstKeptSeq !== undefined && firstKeptSeq > from
    if (missing) degraded.sourcesMissing += 1
    else if (compacted) degraded.sourcesCompacted += 1
    writes.push({
      id: event.data.memoryId,
      kind: event.data.kind,
      text: event.data.text,
      at: eventDate(event.ts),
      from,
      to: event.seq,
    })
  }
  return { writes, degraded, ...(firstKeptSeq === undefined ? {} : { firstKeptSeq }) }
}

export function eventDate(ts: string): Date {
  const parsed = new Date(ts)
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed
}

export function degradeForWrite(write: PlannedWrite, firstKeptSeq: number | undefined): keyof RebuildDegradation | undefined {
  if (firstKeptSeq !== undefined && firstKeptSeq > write.from) return "sourcesCompacted"
  return undefined
}
