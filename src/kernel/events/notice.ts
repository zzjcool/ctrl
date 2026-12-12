import { oneLine } from "../text.ts"

export const FOCUS_NOTICE_KINDS = ["done", "review", "blocked_user", "failed", "dropped"] as const

export type FocusNoticeKind = (typeof FOCUS_NOTICE_KINDS)[number]

export const FOCUS_NOTICE_TEXT_MAX = 600

export type FocusNoticeData = {
  focusId: string
  kind: FocusNoticeKind
  title: string
  summary: string
  jobId?: string
  proposalId?: string
  questionId?: string
  evidence?: string[]
}

export function isFocusNoticeKind(value: unknown): value is FocusNoticeKind {
  return typeof value === "string" && (FOCUS_NOTICE_KINDS as readonly string[]).includes(value)
}

export function isFocusNoticeData(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false
  const data = value as Record<string, unknown>
  if (typeof data.focusId !== "string" || data.focusId.trim() === "") return false
  if (!isFocusNoticeKind(data.kind)) return false
  if (typeof data.title !== "string" || typeof data.summary !== "string") return false
  for (const key of NOTICE_ID_KEYS) {
    const field = data[key]
    if (field !== undefined && typeof field !== "string") return false
  }
  if (data.evidence === undefined) return true
  return Array.isArray(data.evidence) && data.evidence.every((entry) => typeof entry === "string")
}

const NOTICE_ID_KEYS = ["jobId", "proposalId", "questionId"] as const

export function focusNoticeRefs(data: FocusNoticeData): string[] {
  const refs: string[] = []
  if (data.jobId !== undefined && data.jobId !== "") refs.push(`job ${data.jobId}`)
  if (data.proposalId !== undefined && data.proposalId !== "") refs.push(`proposal ${data.proposalId}`)
  if (data.questionId !== undefined && data.questionId !== "") refs.push(`question ${data.questionId}`)
  return refs
}

export function focusNoticeHead(data: FocusNoticeData): string {
  const title = oneLine(data.title, FOCUS_NOTICE_TEXT_MAX)
  const summary = oneLine(data.summary, FOCUS_NOTICE_TEXT_MAX)
  return `[focus ${oneLine(data.focusId)} ${data.kind}] ${title} — ${summary}`
}

export function focusNoticeEvidence(data: FocusNoticeData): string[] {
  return (data.evidence ?? []).map((entry) => oneLine(entry).slice(0, FOCUS_NOTICE_TEXT_MAX)).filter((entry) => entry !== "")
}

export function focusNoticeLine(data: FocusNoticeData): string {
  const parts = [...focusNoticeRefs(data), ...focusNoticeEvidence(data)]
  const head = focusNoticeHead(data)
  return parts.length === 0 ? head : `${head} · ${parts.join(" · ")}`
}

export function focusNoticeBody(value: unknown): string | undefined {
  if (isFocusNoticeData(value)) return focusNoticeLine(value as FocusNoticeData)
  if (value === null || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const parts = [record.focusId, record.kind, record.title, record.summary]
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry !== "")
  return parts.length === 0 ? undefined : parts.join(" ")
}
