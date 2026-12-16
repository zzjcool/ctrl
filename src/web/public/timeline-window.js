export const TIMELINE_WINDOW = 400

export function timelineLimit(limit) {
  return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : TIMELINE_WINDOW
}

export function pruneTimeline(state, limit = TIMELINE_WINDOW) {
  const outcome = { removed: [], droppedTools: 0, droppedSeen: 0 }
  if (!state || !Array.isArray(state.rows)) return outcome
  const cap = timelineLimit(limit)
  const overflow = state.rows.length - cap
  if (overflow <= 0) return outcome
  outcome.removed = state.rows.splice(0, overflow)
  const seen = state.seen instanceof Set ? state.seen : null
  const tools = state.tools instanceof Map ? state.tools : null
  for (const row of outcome.removed) {
    const seqs = new Set()
    if (row && typeof row.seq === "number") seqs.add(row.seq)
    if (row && Array.isArray(row.seqs)) {
      for (const value of row.seqs) if (typeof value === "number") seqs.add(value)
    }
    for (const seq of seqs) {
      if (seen !== null && seen.delete(seq) === true) outcome.droppedSeen += 1
    }
    const ids = row && Array.isArray(row.callIds) ? row.callIds : []
    for (const id of ids) {
      if (tools !== null && tools.delete(id) === true) outcome.droppedTools += 1
    }
  }
  const first = state.rows[0]
  state.oldest = first && typeof first.seq === "number" ? first.seq : null
  state.exhausted = false
  return outcome
}
