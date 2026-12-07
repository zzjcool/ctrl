import type { DatabaseSync } from "node:sqlite"
import { mapRow, type MemoryRow } from "./memories.ts"

export const MEMORY_EDGE_KINDS = ["refines", "contradicts", "supports", "derives", "related"] as const

export type MemoryEdgeKind = (typeof MEMORY_EDGE_KINDS)[number]

export const DEFAULT_MEMORY_EDGE_KIND: MemoryEdgeKind = "related"

export const MAX_RELATED_MEMORIES = 20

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

export function isMemoryEdgeKind(value: unknown): value is MemoryEdgeKind {
  return typeof value === "string" && (MEMORY_EDGE_KINDS as readonly string[]).includes(value)
}

export function cleanEdgeKind(value: unknown): MemoryEdgeKind | undefined {
  if (typeof value !== "string") return undefined
  const kind = value.trim().toLowerCase()
  return isMemoryEdgeKind(kind) ? kind : undefined
}

export function addMemoryEdge(
  db: DatabaseSync,
  fromId: string,
  toId: string,
  kind: string = DEFAULT_MEMORY_EDGE_KIND,
  now: Date = new Date(),
): boolean {
  if (fromId === "" || toId === "" || fromId === toId) return false
  const clean = cleanEdgeKind(kind) ?? DEFAULT_MEMORY_EDGE_KIND
  try {
    const existing = db.prepare("SELECT id FROM memories WHERE id IN (?, ?)").all(fromId, toId)
    if (existing.length < 2) return false
    const result = db
      .prepare("INSERT OR IGNORE INTO memory_edges(from_id, to_id, kind, created_at) VALUES (?, ?, ?, ?)")
      .run(fromId, toId, clean, now.toISOString())
    return Number(result.changes ?? 0) > 0
  } catch {
    return false
  }
}

export function addMemoryEdges(db: DatabaseSync, edges: readonly MemoryEdgeInput[], now: Date = new Date()): number {
  let written = 0
  for (const edge of edges) {
    const from = typeof edge.from === "string" ? edge.from.trim() : ""
    const to = typeof edge.to === "string" ? edge.to.trim() : ""
    if (from === "" || to === "") continue
    if (addMemoryEdge(db, from, to, edge.kind ?? DEFAULT_MEMORY_EDGE_KIND, now)) written += 1
  }
  return written
}

export function edgesFor(db: DatabaseSync, id: string): MemoryEdge[] {
  const out: MemoryEdge[] = []
  try {
    const rows = db
      .prepare(
        "SELECT from_id, to_id, kind FROM memory_edges WHERE from_id = ? OR to_id = ? ORDER BY kind, from_id, to_id",
      )
      .all(id, id)
    for (const row of rows as Array<Record<string, unknown>>) {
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

export function getRelatedMemories(
  db: DatabaseSync,
  ids: readonly string[],
  opts: { limit?: number } = {},
): MemoryRow[] {
  const seeds = [...new Set(ids.filter((id) => typeof id === "string" && id !== ""))]
  if (seeds.length === 0) return []
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? MAX_RELATED_MEMORIES), MAX_RELATED_MEMORIES))
  const placeholders = seeds.map(() => "?").join(", ")
  const sql =
    "SELECT * FROM memories WHERE state IN ('raw', 'live') AND id NOT IN (" +
    placeholders +
    ") AND id IN (SELECT to_id FROM memory_edges WHERE from_id IN (" +
    placeholders +
    ") UNION SELECT from_id FROM memory_edges WHERE to_id IN (" +
    placeholders +
    ")) ORDER BY importance DESC, updated_at DESC, id LIMIT ?"
  try {
    const rows = db.prepare(sql).all(...seeds, ...seeds, ...seeds, limit)
    return rows.map((row) => mapRow(row))
  } catch {
    return []
  }
}
