import type { DatabaseSync } from "node:sqlite"
import { getFocus, upsertFocus } from "../memory/focus.ts"
import type { FocusEvidence, FocusItem } from "../memory/focus.ts"
import { FOCUS_OUTCOME_MARKER } from "./scheduler.ts"

export const FOCUS_OUTCOME_VALUES = ["done", "partial", "dropped"] as const

export type FocusOutcome = (typeof FOCUS_OUTCOME_VALUES)[number]

export const FOCUS_OUTCOME_DETAIL_MAX = 160

export interface FocusOutcomeReading {
  outcome: FocusOutcome
  detail: string
}

export interface FocusOutcomeTarget {
  focusId: string
  jobId: string
}

const OUTCOME_LINE = new RegExp(`${FOCUS_OUTCOME_MARKER}\\s*[:：]?\\s*(done|partial|dropped)\\b(.*)$`, "iu")

const DETAIL_PREFIX = /^[\s—–\-:：*]+/u

export function parseFocusOutcome(text: string): FocusOutcomeReading | undefined {
  let reading: FocusOutcomeReading | undefined
  for (const line of text.split("\n")) {
    const match = OUTCOME_LINE.exec(line)
    if (match === null) continue
    reading = { outcome: match[1].toLowerCase() as FocusOutcome, detail: outcomeDetail(match[2] ?? "") }
  }
  return reading
}

export function applyFocusOutcome(
  db: DatabaseSync,
  target: FocusOutcomeTarget,
  reading: FocusOutcomeReading,
  now: Date = new Date(),
): FocusItem | undefined {
  const item = getFocus(db, target.focusId)
  if (item === undefined) return undefined
  if (item.state === "done" || item.state === "dropped") return undefined
  const detail = reading.detail
  const evidence: FocusEvidence[] = [...(item.evidence ?? []), { kind: "job", id: target.jobId }]
  if (detail !== "") evidence.push(detail)
  if (item.state === "blocked") {
    return upsertFocus(db, { id: item.id, evidence, source: "agent", now })
  }
  if (reading.outcome === "done") {
    return upsertFocus(db, { id: item.id, state: "done", evidence, source: "agent", now })
  }
  if (reading.outcome === "dropped") {
    const reason = detail === "" ? `worker ${target.jobId} 报告做不了` : detail
    return upsertFocus(db, { id: item.id, state: "dropped", reason, evidence, source: "agent", now })
  }
  const text = partialText(item.text, detail)
  return upsertFocus(db, {
    id: item.id,
    state: "open",
    evidence,
    source: "agent",
    now,
    ...(text === item.text ? {} : { text }),
  })
}

function partialText(text: string, detail: string): string {
  if (detail === "") return text
  const missing = `（还差：${detail}）`
  return text.includes(missing) ? text : `${text}${missing}`
}

function outcomeDetail(raw: string): string {
  const text = raw.replace(DETAIL_PREFIX, "").replace(/\s+/gu, " ").trim()
  return text.length > FOCUS_OUTCOME_DETAIL_MAX ? `${text.slice(0, FOCUS_OUTCOME_DETAIL_MAX)}…` : text
}
