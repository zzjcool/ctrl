import type { DatabaseSync } from "node:sqlite"
import { getFocus, hasAppliedEvidence, transitionFocus } from "../memory/focus.ts"
import type { FocusEvidence, FocusItem } from "../memory/focus.ts"
import { FOCUS_OUTCOME_MARKER } from "./scheduler.ts"
import { oneLine } from "../shared/strings.ts"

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

export const FOCUS_OUTCOME_TEMPLATE_DETAILS = [
  "一句话证据（改了哪些文件、跑了什么命令、输出是什么）",
  "还差什么",
  "为什么做不了",
] as const

const OUTCOME_LINE = new RegExp(`${FOCUS_OUTCOME_MARKER}\\s*[:：]?\\s*(done|partial|dropped)\\b(.*)$`, "iu")

const DETAIL_PREFIX = /^[\s—–\-:：*]+/u

export function isTemplateOutcomeLine(line: string): boolean {
  const match = OUTCOME_LINE.exec(line)
  if (match === null) return false
  const detail = outcomeDetail(match[2] ?? "")
  return (FOCUS_OUTCOME_TEMPLATE_DETAILS as readonly string[]).includes(detail)
}

export function parseFocusOutcome(text: string): FocusOutcomeReading | undefined {
  let reading: FocusOutcomeReading | undefined
  for (const line of text.split("\n")) {
    const match = OUTCOME_LINE.exec(line)
    if (match === null) continue
    const candidate = { outcome: match[1].toLowerCase() as FocusOutcome, detail: outcomeDetail(match[2] ?? "") }
    if (isTemplateOutcomeLine(line)) continue
    reading = candidate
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
  if (hasAppliedEvidence(item)) return item
  const detail = reading.detail
  const evidence: FocusEvidence[] = [...(item.evidence ?? []), { kind: "job", id: target.jobId }]
  if (detail !== "") evidence.push(detail)
  if (item.state === "blocked") {
    return transitionFocus(db, {
      id: item.id,
      evidence,
      source: "agent",
      now,
      system: true,
      systemReason: `worker ${target.jobId} reported an outcome on a parked focus`,
    })
  }
  if (reading.outcome === "done") {
    return transitionFocus(db, {
      id: item.id,
      state: "done",
      evidence,
      source: "agent",
      now,
      system: true,
      systemReason: `worker ${target.jobId} reported done`,
    })
  }
  if (reading.outcome === "dropped") {
    const reason = detail === "" ? `worker ${target.jobId} 报告做不了` : detail
    return transitionFocus(db, {
      id: item.id,
      state: "dropped",
      reason,
      evidence,
      source: "agent",
      now,
      system: true,
      systemReason: `worker ${target.jobId} reported dropped`,
    })
  }
  const text = partialText(item.text, detail)
  return transitionFocus(db, {
    id: item.id,
    state: "open",
    evidence,
    source: "agent",
    now,
    system: true,
    systemReason: `worker ${target.jobId} reported partial`,
    ...(text === item.text ? {} : { text }),
  })
}

function partialText(text: string, detail: string): string {
  if (detail === "") return text
  const missing = `（还差：${detail}）`
  return text.includes(missing) ? text : `${text}${missing}`
}

function outcomeDetail(raw: string): string {
  const text = oneLine(raw.replace(DETAIL_PREFIX, ""))
  return text.length > FOCUS_OUTCOME_DETAIL_MAX ? `${text.slice(0, FOCUS_OUTCOME_DETAIL_MAX)}…` : text
}
