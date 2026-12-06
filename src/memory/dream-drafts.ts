import type { DreamMemoryDraft } from "./dream-json.ts"

export const DREAM_MAX_DRAFTS_PER_RUN = 3

export const DREAM_MIN_IMPORTANCE = 0.5

export interface DreamDraftSelection {
  selected: DreamMemoryDraft[]
  filtered: number
  truncated: number
}

export interface DreamDraftPlan extends DreamDraftSelection {
  candidates: number
}

export function selectDreamDrafts(
  drafts: DreamMemoryDraft[],
  opts: { max?: number; minImportance?: number } = {},
): DreamDraftSelection {
  const max = Math.max(0, Math.floor(opts.max ?? DREAM_MAX_DRAFTS_PER_RUN))
  const floor = opts.minImportance ?? DREAM_MIN_IMPORTANCE
  const kept = drafts.filter((draft) => draft.importance === undefined || draft.importance >= floor)
  const ranked = kept
    .map((draft, index) => ({ draft, index, weight: draft.importance ?? 0 }))
    .sort((left, right) => right.weight - left.weight || left.index - right.index)
  const keep = new Set(ranked.slice(0, max).map((entry) => entry.index))
  return {
    selected: kept.filter((_, index) => keep.has(index)),
    filtered: drafts.length - kept.length,
    truncated: Math.max(0, kept.length - max),
  }
}

export function planDreamDrafts(
  drafts: DreamMemoryDraft[],
  warn: (message: string) => void,
  opts: { max?: number; minImportance?: number } = {},
): DreamDraftPlan {
  const selection = selectDreamDrafts(drafts, opts)
  if (selection.filtered > 0 || selection.truncated > 0) {
    warn(
      `dream: wrote ${selection.selected.length} of ${drafts.length} draft(s) — ${selection.filtered} under importance ${DREAM_MIN_IMPORTANCE}, ${selection.truncated} over the ${DREAM_MAX_DRAFTS_PER_RUN}-per-run cap`,
    )
  }
  return { ...selection, candidates: drafts.length }
}
