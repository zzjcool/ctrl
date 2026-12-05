import type { DatabaseSync } from "node:sqlite"
import type { AgentMemory, MemoryEntry, MemoryHit, MemoryKind, MemoryQuery } from "../engine/durable.ts"
import { clipChars } from "./events.ts"
import { getRelatedMemories } from "./edges.ts"
import {
  DEFAULT_MEMORY_LIMIT,
  LESSON_KIND,
  addMemory,
  isMemoryKind,
  memoryScore,
  searchMemoriesScored,
  type MemoryRow,
} from "./memories.ts"
import { reinforceMemory } from "./decay.ts"
import { memoryOrigin } from "./provenance.ts"
import type { QueryEmbedder } from "./embeddings.ts"

const ENGINE_KINDS: readonly MemoryKind[] = ["fact", "preference", "decision", "event", "skill", "lesson"]

const KIND_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  skill: ["skill", LESSON_KIND],
}

export const LESSON_RECALL_BOOST = 1.2

export const EVENT_FALLBACK_BELOW = 3

export const EVENT_RECALL_LIMIT = 3

export const EVENT_RECALL_CHARS = 400

export const EVENT_REFRESH_INTERVAL_MS = 15_000

export const RELATED_RECALL_SCALE = 0.5

export interface AgentMemoryInput {
  kind: MemoryKind
  text: string
  tags?: string[]

  salience?: number
}

export interface AgentEventHit {
  seq: number
  ts: string
  type: string
  body: string
  score: number
}

export interface AgentEventIndex {
  search(query: string, opts?: { limit?: number; beforeSeq?: number }): AgentEventHit[]
  importEvents(): unknown
}

export interface SqliteAgentMemoryOptions {

  db: DatabaseSync | undefined

  defaultLimit?: number
  now?: () => Date
  warn?: (message: string) => void

  events?: AgentEventIndex
  embedder?: QueryEmbedder
}

export function createSqliteAgentMemory(opts: SqliteAgentMemoryOptions): AgentMemory {
  const now = opts.now ?? (() => new Date())
  const defaultLimit = Math.max(1, opts.defaultLimit ?? DEFAULT_MEMORY_LIMIT)
  let warned = false
  let lastEventRefresh = Number.NEGATIVE_INFINITY
  const warnOnce = (message: string): void => {
    if (warned) return
    warned = true
    opts.warn?.(message)
  }

  const refreshEvents = (): void => {
    const events = opts.events
    if (events === undefined) return
    const at = now().getTime()
    if (at - lastEventRefresh < EVENT_REFRESH_INTERVAL_MS) return
    lastEventRefresh = at
    try {
      events.importEvents()
    } catch {

    }
  }

  const recallEvents = (query: string, room: number): MemoryHit[] => {
    const events = opts.events
    if (events === undefined || room <= 0) return []
    refreshEvents()
    let found: AgentEventHit[]
    try {
      found = events.search(query, { limit: Math.min(room, EVENT_RECALL_LIMIT) })
    } catch (error) {
      warnOnce(`event recall degraded: ${String(error)}`)
      return []
    }
    return found.map((hit) => ({
      entry: {
        id: `event:${hit.seq}`,
        seq: hit.seq,
        ts: hit.ts,
        kind: "event" as MemoryKind,
        text: clipChars(hit.body, EVENT_RECALL_CHARS),
        tags: hit.type === "" ? [] : [hit.type],
        salience: 0,
      },
      score: 0,
      source: "event" as const,
      sourceSeq: hit.seq,
    }))
  }

  return {
    remember(input: AgentMemoryInput): MemoryEntry {
      const db = opts.db
      if (db === undefined) throw new Error("memory database unavailable: cannot remember anything right now")
      const kind = isMemoryKind(input.kind) ? input.kind : "fact"
      const written = addMemory(db, {
        text: input.text,
        kind,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.salience !== undefined ? { importance: input.salience } : {}),
        now: now(),
      })
      return toEntry(written.memory, written.supersededIds)
    },

    recall(query: MemoryQuery): MemoryHit[] {
      const db = opts.db
      if (db === undefined) {
        warnOnce("memory recall degraded: the memory database is not open")
        return []
      }
      const at = now()
      const limit = Math.max(1, Math.min(query.limit ?? defaultLimit, 100))
      const scored = searchMemoriesScored(db, query.text, {
        limit: limit * 3,
        ...(query.includeSuperseded === true ? { includeSuperseded: true } : {}),
        ...(opts.embedder !== undefined ? { embedder: opts.embedder } : {}),
        now: at,
      })
      const kinds =
        query.kinds === undefined ? undefined : new Set<string>(query.kinds.filter(isEngineKind).flatMap(kindFamily))
      const primary = scored
        .filter((entry) => kinds === undefined || kinds.has(entry.row.kind) || kinds.has(engineKind(entry.row.kind)))
        .map((entry) => ({
          row: entry.row,
          score: entry.score * (entry.row.kind === LESSON_KIND ? LESSON_RECALL_BOOST : 1),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
      const minPrimary = primary.at(-1)?.score ?? 0
      const hits: MemoryHit[] = primary.map((hit) => ({ entry: toEntry(hit.row), score: hit.score, source: "memory" as const, origin: memoryOrigin(hit.row) }))
      for (const related of relatedHits(db, primary.map((hit) => hit.row.id), kinds, limit - hits.length, at, minPrimary)) {
        hits.push(related)
      }
      if (kinds !== undefined || hits.length >= EVENT_FALLBACK_BELOW) return hits
      return [...hits, ...recallEvents(query.text, limit - hits.length)]
    },
    reinforce: (ids) => reinforceIds(opts.db, ids, now()),
  }
}

function reinforceIds(db: DatabaseSync | undefined, ids: readonly string[], at: Date): void {
  if (db === undefined || ids.length === 0) return
  reinforceMemory(db, ids, at)
}

function relatedHits(
  db: DatabaseSync,
  primaryIds: string[],
  kinds: Set<string> | undefined,
  room: number,
  now: Date,
  minPrimary: number,
): MemoryHit[] {
  if (room <= 0 || primaryIds.length === 0) return []
  const seen = new Set(primaryIds)
  const out: MemoryHit[] = []
  for (const row of getRelatedMemories(db, primaryIds, { limit: room + seen.size })) {
    if (seen.has(row.id)) continue
    if (kinds !== undefined && !kinds.has(row.kind) && !kinds.has(engineKind(row.kind))) continue
    seen.add(row.id)
    const raw = memoryScore(row, now)
    const capped = minPrimary > 0 ? Math.min(raw, minPrimary) * RELATED_RECALL_SCALE : raw * RELATED_RECALL_SCALE
    out.push({ entry: toEntry(row), score: capped, source: "memory", origin: memoryOrigin(row) })
    if (out.length >= room) break
  }
  out.sort((a, b) => b.score - a.score)
  return out
}

export function engineKind(kind: string): MemoryKind {
  return isEngineKind(kind) ? kind : "fact"
}

export function kindFamily(kind: MemoryKind): readonly string[] {
  return KIND_FAMILIES[kind] ?? [kind]
}

function isEngineKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (ENGINE_KINDS as readonly string[]).includes(value)
}

export function toEntry(row: MemoryRow, supersededIds?: string[]): MemoryEntry {
  return {
    id: row.id,
    seq: row.sourceTo ?? row.sourceFrom ?? 0,
    ts: row.updatedAt !== "" ? row.updatedAt : row.createdAt,
    kind: engineKind(row.kind),
    text: row.text,
    tags: row.tags,
    salience: row.importance,
    ...(row.supersededBy !== undefined ? { supersededBy: row.supersededBy } : {}),
    ...(supersededIds !== undefined ? { supersededIds } : {}),
  }
}
