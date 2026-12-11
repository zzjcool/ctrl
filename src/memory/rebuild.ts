import type { SessionEvent } from "../engine/types.ts"
import { planRebuildWrites, type PlannedWrite, type RebuildDegradation } from "./domain.ts"
import { ensureMemoryIndex } from "./memory-fts.ts"
import { addMemory, countMemories, getMemory, setMemorySources, type MemoryRow } from "./memories.ts"
import {
  clearMemoryEdges,
  clearMemoryRows,
  countMemoryEdgeRows,
  countMemoryFtsRows,
  withMemorySavepoint,
  type MemoryDb,
} from "./store-sqlite.ts"

export type { RebuildDegradation } from "./domain.ts"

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

export function rebuildMemories(db: MemoryDb, events: readonly SessionEvent[]): MemoryRebuildReport {
  const plan = planRebuildWrites(events)
  let created = 0
  let absorbed = 0
  let skipped = 0
  withMemorySavepoint(db, "memories_rebuild", () => {
    clearMemoryEdges(db)
    clearMemoryRows(db)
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
  })
  return {
    events: events.length,
    writes: plan.writes.length,
    created,
    absorbed,
    skipped,
    degraded: plan.degraded,
    ...(plan.firstKeptSeq === undefined ? {} : { firstKeptSeq: plan.firstKeptSeq }),
    memories: countMemories(db, []),
    edges: countEdges(db),
    indexed: countIndexed(db),
  }
}

function applyWrite(db: MemoryDb, write: PlannedWrite, text: string): "created" | "absorbed" {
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

function mergeSources(db: MemoryDb, existing: MemoryRow, from: number, to: number): void {
  const nextFrom = Math.min(existing.sourceFrom ?? from, from)
  const nextTo = Math.max(existing.sourceTo ?? to, to)
  if (existing.sourceFrom === nextFrom && existing.sourceTo === nextTo) return
  setMemorySources(db, existing.id, nextFrom, nextTo)
}

function countEdges(db: MemoryDb): number {
  try {
    return countMemoryEdgeRows(db)
  } catch {
    return 0
  }
}

function countIndexed(db: MemoryDb): number {
  try {
    return countMemoryFtsRows(db) ?? 0
  } catch {
    return 0
  }
}
