export interface SnapshotRow {
  id: string
  kind: string
  state: string
  intoId?: string | null
  text: string
  tags: readonly string[]
  importance: number
  pinned: boolean
  accessCount: number
  lastRecalledAt?: string | null
  sourceFrom?: number | null
  sourceTo?: number | null
}

export function memoryOpSnapshot(row: SnapshotRow, state: string = row.state): Record<string, unknown> {
  return {
    snapshot: "memory",
    id: row.id,
    kind: row.kind,
    state,
    into_id: row.intoId ?? null,
    text: row.text,
    tags: [...row.tags],
    importance: row.importance,
    pinned: row.pinned,
    access_count: row.accessCount,
    last_recalled_at: row.lastRecalledAt ?? null,
    source_from: row.sourceFrom ?? null,
    source_to: row.sourceTo ?? null,
  }
}
