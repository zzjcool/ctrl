import type { BlockedRef, FocusEvidence, FocusItem } from "./types.ts"
import { evidenceText } from "./rules.ts"
import { FOCUS_EVIDENCE_MAX_CHARS } from "./evidence.ts"
import { focusProgressSuffix } from "./progress.ts"
import { isStale } from "./state.ts"
import { oneLine } from "../text.ts"

const DAY_MS = 24 * 60 * 60 * 1000

export const DEFAULT_PROMPT_FOCUS_LIMIT = 20

export const WAITING_QUESTION_MAX = 60

export const BLOCKED_WHY_LINE_MAX = 40

export function focusAgeDays(updatedAt: string, now: Date): number {
  const at = Date.parse(updatedAt)
  if (!Number.isFinite(at)) return 0
  return Math.max(0, Math.floor((now.getTime() - at) / DAY_MS))
}

export function focusAgeBucket(days: number): string {
  if (days <= 1) return "0-1"
  if (days <= 3) return "2-3"
  if (days <= 7) return "4-7"
  return ">7"
}

export function clipFocusEvidence(value: FocusEvidence): string {
  const text = oneLine(evidenceText(value))
  return text.length > FOCUS_EVIDENCE_MAX_CHARS ? `${text.slice(0, FOCUS_EVIDENCE_MAX_CHARS)}…` : text
}

export function formatFocusLine(item: FocusItem, now: Date): string {
  const age = focusAgeBucket(focusAgeDays(item.updatedAt, now))
  const head = isStale(item, now) ? `- [stale ${age}d] ${item.state} ${item.id}` : `- [${item.state}] ${item.id}`
  const evidence =
    item.evidence === undefined || item.evidence.length === 0
      ? "no evidence"
      : `evidence: ${item.evidence.map(clipFocusEvidence).join(", ")}`
  return `${head}${focusKeyNote(item)} ${oneLine(item.text)}（${age}d, ${evidence}）${waitingOnUser(item)}${blockedWhySuffix(item)}${focusProgressSuffix(item)}`
}

function focusKeyNote(item: FocusItem): string {
  return item.key === undefined || item.key === "" ? "" : ` key=${item.key}`
}

function blockedWhySuffix(item: FocusItem): string {
  if (item.state !== "blocked") return ""
  const why = oneLine(item.why ?? "")
  if (why === "") return ""
  return ` why=${why.length > BLOCKED_WHY_LINE_MAX ? `${why.slice(0, BLOCKED_WHY_LINE_MAX)}…` : why}`
}

function waitingOnUser(item: FocusItem): string {
  if (item.state !== "blocked") return ""
  const ref = (item.blockedBy ?? []).find(
    (entry): entry is Extract<BlockedRef, { kind: "user" }> => entry.kind === "user" && entry.id !== undefined,
  )
  const question = ref === undefined ? "" : oneLine(ref.note).slice(0, WAITING_QUESTION_MAX)
  return question === "" ? "" : ` 等用户回答：${question}`
}
