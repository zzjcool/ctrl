import {
  DEFAULT_MEMORY_EDGE_KIND,
  cleanEdgeKind,
  type MemoryEdge,
  type MemoryEdgeInput,
} from "./domain.ts"
import { insertMemoryEdgeRow, memoryRowsPresent, readMemoryEdgeRows, type MemoryDb } from "./store-sqlite.ts"

export {
  DEFAULT_MEMORY_EDGE_KIND,
  MEMORY_EDGE_KINDS,
  cleanEdgeKind,
  isMemoryEdgeKind,
} from "./domain.ts"

export type { MemoryEdge, MemoryEdgeInput, MemoryEdgeKind } from "./domain.ts"

export function addMemoryEdge(
  db: MemoryDb,
  fromId: string,
  toId: string,
  kind: string = DEFAULT_MEMORY_EDGE_KIND,
  now: Date = new Date(),
): boolean {
  if (fromId === "" || toId === "" || fromId === toId) return false
  const clean = cleanEdgeKind(kind) ?? DEFAULT_MEMORY_EDGE_KIND
  try {
    if (memoryRowsPresent(db, [fromId, toId]) < 2) return false
    return insertMemoryEdgeRow(db, fromId, toId, clean, now.toISOString()) > 0
  } catch {
    return false
  }
}

export function addMemoryEdges(db: MemoryDb, edges: readonly MemoryEdgeInput[], now: Date = new Date()): number {
  let written = 0
  for (const edge of edges) {
    const from = typeof edge.from === "string" ? edge.from.trim() : ""
    const to = typeof edge.to === "string" ? edge.to.trim() : ""
    if (from === "" || to === "") continue
    if (addMemoryEdge(db, from, to, edge.kind ?? DEFAULT_MEMORY_EDGE_KIND, now)) written += 1
  }
  return written
}

export function edgesFor(db: MemoryDb, id: string): MemoryEdge[] {
  const out: MemoryEdge[] = []
  try {
    for (const row of readMemoryEdgeRows(db, id)) {
      const fromId = typeof row.from_id === "string" ? row.from_id : ""
      const toId = typeof row.to_id === "string" ? row.to_id : ""
      const kind = typeof row.kind === "string" ? row.kind : DEFAULT_MEMORY_EDGE_KIND
      if (fromId === "" || toId === "") continue
      out.push({ fromId, toId, kind })
    }
  } catch {
    return []
  }
  return out
}
