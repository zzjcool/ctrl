import { newPrefixedId } from "./values.ts"
import { getMemory, type MemoryRow } from "./memories.ts"
import { memoryOpSnapshot } from "./memory-op-snapshot.ts"
import {
  deleteMemoryEdgeRowsFor,
  deleteMemoryRow,
  insertMemoryOp,
  withMemorySavepoint,
  type MemoryDb,
} from "./store-sqlite.ts"
import { unindexMemory } from "./memory-fts.ts"

export interface PurgeOutcome {
  ok: boolean
  missing?: boolean
  reason?: string
}

export function purgeMemory(db: MemoryDb, id: string, now: Date = new Date()): PurgeOutcome {
  const existing = getMemory(db, id)
  if (existing === undefined) return { ok: false, missing: true, reason: `no memory ${id}` }
  if (existing.state !== "deleted") {
    return { ok: false, reason: `memory ${id} is ${existing.state}, not deleted: delete it first, then purge the tombstone` }
  }
  withMemorySavepoint(db, "memories_purge", () => {
    insertMemoryOp(db, {
      id: newPrefixedId("mop", now),
      at: now.toISOString(),
      op: "purge",
      actor: "human",
      targets: JSON.stringify([id]),
      createdId: null,
      before: JSON.stringify([memoryOpSnapshot(existing as MemoryRow)]),
      after: "[]",
      accepted: 1,
    })
    unindexMemory(db, id)
    deleteMemoryEdgeRowsFor(db, id)
    deleteMemoryRow(db, id)
  })
  return { ok: true }
}
