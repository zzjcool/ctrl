export const TIMELINE_WINDOW: number

interface TimelineRow {
  seq?: number
  day?: string
  callIds?: string[]
  el?: unknown
}

interface TimelineWindowState {
  rows?: TimelineRow[]
  seen?: Set<number>
  tools?: Map<string, unknown>
  oldest?: number | null
  exhausted?: boolean
}

interface PruneOutcome {
  removed: TimelineRow[]
  droppedTools: number
  droppedSeen: number
}

export function timelineLimit(limit?: number): number

export function pruneTimeline(state: TimelineWindowState | null | undefined, limit?: number): PruneOutcome
