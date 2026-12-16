export const COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS = 24_000

const TRUNCATION_MARKER_RESERVE = 160

const HEAD_SHARE = 0.55

export interface CompactionSummaryEvent {
  preparation?: {
    previousSummary?: string
  } | undefined
}

export function boundCompactionPreviousSummary(event: CompactionSummaryEvent): void {
  const preparation = event.preparation
  if (preparation === undefined) return
  const previous = preparation.previousSummary
  if (typeof previous !== "string" || previous.length <= COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS) return
  const budget = Math.max(0, COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS - TRUNCATION_MARKER_RESERVE)
  const headLength = Math.floor(budget * HEAD_SHARE)
  const tailLength = budget - headLength
  const omitted = previous.length - headLength - tailLength
  const marker = `\n\n[compaction summary truncated: ${omitted} characters of earlier history omitted]\n\n`
  preparation.previousSummary = `${previous.slice(0, headLength)}${marker}${previous.slice(previous.length - tailLength)}`
}
