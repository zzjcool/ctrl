import type { DatabaseSync } from "node:sqlite"
import type { SessionEvent } from "../engine/types.ts"
import { ensureMemoryIndex } from "./memory-fts.ts"
import { addMemory, countMemories, getMemory, setMemorySources, type MemoryRow } from "./memories.ts"

export interface RebuildDegradation {
  sourcesCompacted: number
  sourcesMissing: number
}

export interface MemoryRebuildReport {
  events: number
  writes: number
  created: number
  absorbed: number
  skipped: number
  degraded: RebuildDegradation
  firstKeptSeq?: number
  memories: number
  edges: number
  indexed: number
}

interface PlannedWrite {
  id: string
  kind: string
  text: string
  at: Date
  from: number
  to: number
}

interface RebuildPlan {
  writes: PlannedWrite[]
  degraded: RebuildDegradation
  firstKeptSeq?: number
}

export function rebuildMemories(db: DatabaseSync, events: readonly SessionEvent[]): MemoryRebuildReport {
  const plan = planWrites(events)
  let created = 0
  let absorbed = 0
  let skipped = 0
  db.exec("SAVEPOINT memories_rebuild")
  try {
    db.exec("DELETE FROM memory_edges")
    db.exec("DELETE FROM memories")
    ensureMemoryIndex(db)
    for (const write of plan.writes) {
      const text = write.text.trim()
      if (text === "") {
        skipped += 1
        continue
      }
      if (applyWrite(db, write, text) === "created") created += 1
      else absorbed += 1
    }
    db.exec("RELEASE memories_rebuild")
  } catch (error) {
    db.exec("ROLLBACK TO memories_rebuild")
    db.exec("RELEASE memories_rebuild")
    throw error
  }
  return {
    events: events.length,
    writes: plan.writes.length,
    created,
    absorbed,
    skipped,
    degraded: plan.degraded,
    ...(plan.firstKeptSeq === undefined ? {} : { firstKeptSeq: plan.firstKeptSeq }),
    memories: countMemories(db, []),
    edges: countRows(db, "memory_edges"),
    indexed: countRows(db, "memories_fts"),
  }
}

function planWrites(events: readonly SessionEvent[]): RebuildPlan {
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

function applyWrite(db: DatabaseSync, write: PlannedWrite, text: string): "created" | "absorbed" {
  const id = write.id.trim()
  const existing = id === "" ? undefined : getMemory(db, id)
  if (existing !== undefined) {
    mergeSources(db, existing, write.from, write.to)
    return "absorbed"
  }
  const written = addMemory(db, {
    text,
    kind: write.kind,
    sourceSeqs: [write.from, write.to],
    ...(id === "" ? {} : { id }),
    now: write.at,
  })
  return written.created ? "created" : "absorbed"
}

function mergeSources(db: DatabaseSync, existing: MemoryRow, from: number, to: number): void {
  const nextFrom = Math.min(existing.sourceFrom ?? from, from)
  const nextTo = Math.max(existing.sourceTo ?? to, to)
  if (existing.sourceFrom === nextFrom && existing.sourceTo === nextTo) return
  setMemorySources(db, existing.id, nextFrom, nextTo)
}

function eventDate(ts: string): Date {
  const parsed = new Date(ts)
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed
}

function countRows(db: DatabaseSync, table: "memory_edges" | "memories_fts"): number {
  try {
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get()
    const n = row?.n
    return typeof n === "number" ? n : Number(n ?? 0)
  } catch {
    return 0
  }
}
