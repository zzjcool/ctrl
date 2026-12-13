import type { DatabaseSync } from "node:sqlite"
import type { SessionEvent } from "../engine/types.ts"
import { evidenceText, getFocus, markFocusDelivered } from "../memory/focus.ts"
import type { FocusItem, FocusState } from "../memory/focus.ts"
import { readMeta, writeMeta } from "../memory/db.ts"
import { readJobLog, readJobOutcome } from "../jobs/store.ts"
import type { JobOutcome, JobState, JobView } from "../jobs/store.ts"
import type { FocusNoticeData, FocusNoticeKind } from "../kernel/events/notice.ts"
import { cleanNoticeSummary, extractReadableSummary, structuredNoticeSummary } from "../kernel/events/notice.ts"
import { parseStructuredFocusOutcome } from "../kernel/focus/outcome.ts"
import type { FocusOutcomeDeclaration } from "../kernel/focus/outcome.ts"
import { TRANSIENT_RETRY_SIGNAL } from "../kernel/focus/watchdog.ts"
import { oneLine } from "../shared/strings.ts"

export const FOCUS_NOTICE_META_PREFIX = "focus_notice:"

export const FOCUS_NOTICE_SUMMARY_MAX = 240

export const PENDING_WAKE_FOCUS_ID = "pending-wake"

export const DELIVERY_UNREAD_KINDS: ReadonlySet<FocusNoticeKind> = new Set<FocusNoticeKind>([
  "done",
  "review",
  "failed",
  "dropped",
])

export interface FocusNoticeSink {
  appendFocusNotice(input: FocusNoticeData): SessionEvent
}

export interface FocusNoticeWriter {
  db: () => DatabaseSync | undefined
  session: () => FocusNoticeSink
  publish?: (event: SessionEvent, notice: FocusNoticeData) => void
  publishFocus?: (item: FocusItem) => void
  warn?: (line: string) => void
}

export type FocusNoticeWriteResult =
  | { kind: "written"; event: SessionEvent }
  | { kind: "duplicate" }
  | { kind: "failed"; error: string }

export interface JobNoticeInput {
  job: JobView
  focus?: FocusItem
  outcome?: JobOutcome
  detail?: string
}

const ATTENTION_FOCUS_STATES: ReadonlySet<FocusState> = new Set<FocusState>(["done", "dropped", "review", "blocked"])

export function noticeKindOfState(state: FocusState): FocusNoticeKind {
  switch (state) {
    case "done":
      return "done"
    case "dropped":
      return "dropped"
    case "review":
      return "review"
    case "blocked":
      return "blocked_user"
    default:
      return "failed"
  }
}

export function noticeKindOfJobState(state: JobState): FocusNoticeKind {
  switch (state) {
    case "exited":
      return "done"
    case "killed":
      return "dropped"
    default:
      return "failed"
  }
}

export function jobNeedsNotice(job: JobView, focus: FocusItem | undefined): boolean {
  if (focus === undefined) return true
  if (awaitingTransientRetry(focus)) return false
  if (ATTENTION_FOCUS_STATES.has(focus.state)) return true
  return job.state === "failed" || job.state === "lost" || job.state === "killed"
}

export function awaitingTransientRetry(focus: FocusItem): boolean {
  if (focus.state !== "blocked") return false
  const refs = focus.blockedBy ?? []
  if (refs.length === 0) return false
  return refs.every((ref) => ref.kind === "signal" && ref.name === TRANSIENT_RETRY_SIGNAL)
}

export function jobNotice(input: JobNoticeInput): FocusNoticeData {
  const { job, focus } = input
  const kind = noticeKindOf(input)
  const evidence = evidenceOf(job, focus)
  return {
    focusId: focus === undefined ? job.id : focus.id,
    kind,
    title: focus === undefined ? oneLine(job.task) : oneLine(focus.title ?? focus.text),
    summary: summaryOf(kind, input),
    jobId: job.id,
    ...(focus?.parentProposalId === undefined ? {} : { proposalId: focus.parentProposalId }),
    ...(evidence.length === 0 ? {} : { evidence }),
  }
}

function noticeKindOf(input: JobNoticeInput): FocusNoticeKind {
  const focus = input.focus
  return focus === undefined ? noticeKindOfJobState(input.job.state) : noticeKindOfState(focus.state)
}

const KIND_SENTENCE: Record<FocusNoticeKind, string> = {
  done: "任务已完成",
  review: "任务待验收",
  blocked_user: "任务等你确认",
  failed: "任务执行失败",
  dropped: "任务已放弃",
}

const MECHANICAL_EVIDENCE =
  /^(?:job|proposal|focus)\s+\S+$|^worker\b|^exit\b|^第\s*\d+\s*轮|^拆成\s*\d+|^依赖同批子任务|^完成阶段：|^applied:/u

function fallbackSummary(kind: FocusNoticeKind, jobId: string | undefined): string {
  const sentence = KIND_SENTENCE[kind]
  return jobId === undefined || jobId === "" ? sentence : `${sentence}（worker ${jobId}）`
}

function summaryOf(kind: FocusNoticeKind, input: JobNoticeInput): string {
  const declared = declaredSummaryOf(input)
  if (declared !== "") return declared
  const parked = parkedSummaryOf(input.focus)
  if (parked !== "") return parked
  const tail = tailSummaryOf(input.detail)
  if (tail !== "") return tail
  const evidence = evidenceSummaryOf(input.focus)
  if (evidence !== "") return evidence
  return fallbackSummary(kind, input.job.id)
}

function declaredSummaryOf(input: JobNoticeInput): string {
  const recorded = cleanNoticeSummary(input.outcome?.detail ?? "", FOCUS_NOTICE_SUMMARY_MAX)
  if (recorded !== "") return recorded
  return structuredNoticeSummary(input.detail ?? "", FOCUS_NOTICE_SUMMARY_MAX)
}

function parkedSummaryOf(focus: FocusItem | undefined): string {
  if (focus === undefined) return ""
  if (focus.state === "blocked" || focus.state === "review") {
    return cleanNoticeSummary(focus.why ?? focus.checkpoint ?? "", FOCUS_NOTICE_SUMMARY_MAX)
  }
  if (focus.state === "dropped") return cleanNoticeSummary(focus.reason ?? "", FOCUS_NOTICE_SUMMARY_MAX)
  return ""
}

function tailSummaryOf(detail: string | undefined): string {
  if (detail === undefined) return ""
  return extractReadableSummary(detail.split("\n"), FOCUS_NOTICE_SUMMARY_MAX)
}

function evidenceSummaryOf(focus: FocusItem | undefined): string {
  for (const entry of [...(focus?.evidence ?? [])].reverse()) {
    const text = evidenceText(entry)
    if (MECHANICAL_EVIDENCE.test(text)) continue
    const readable = extractReadableSummary([text], FOCUS_NOTICE_SUMMARY_MAX)
    if (readable !== "") return readable
  }
  return ""
}

function evidenceOf(job: JobView, focus: FocusItem | undefined): string[] {
  const evidence = (focus?.evidence ?? []).map((entry) => evidenceText(entry)).filter((entry) => entry.trim() !== "")
  return [...evidence.slice(0, 4), exitLine(job)]
}

function exitLine(job: JobView): string {
  const code = job.code
  if (code === undefined || code === null) return `exit ${job.state}`
  return `exit ${job.state} ${code}`
}

export function pendingWakeNotice(text: string): FocusNoticeData {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  const head = cleanNoticeSummary(lines[0] ?? "", FOCUS_NOTICE_SUMMARY_MAX) || "applied self-edit"
  const body = extractReadableSummary(lines.slice(1), FOCUS_NOTICE_SUMMARY_MAX) || head
  return {
    focusId: PENDING_WAKE_FOCUS_ID,
    kind: "review",
    title: oneLine(head, FOCUS_NOTICE_SUMMARY_MAX),
    summary: body,
  }
}

export function focusNoticeDedupKey(notice: FocusNoticeData): string {
  return `${notice.focusId}\u0000${notice.kind}\u0000${notice.jobId ?? ""}`
}

export function focusNoticeDayKey(notice: FocusNoticeData, day: string): string {
  return `${focusNoticeDedupKey(notice)}\u0000${day}`
}

export function alreadyRecorded(db: DatabaseSync | undefined, key: string): boolean {
  if (db === undefined) return false
  try {
    return readMeta(db, `${FOCUS_NOTICE_META_PREFIX}${key}`) !== undefined
  } catch {
    return false
  }
}

export function recordNotice(db: DatabaseSync | undefined, key: string, at: string): void {
  if (db === undefined) return
  try {
    writeMeta(db, `${FOCUS_NOTICE_META_PREFIX}${key}`, at)
  } catch {}
}

export function writeFocusNotice(writer: FocusNoticeWriter, notice: FocusNoticeData, dedupeKey?: string): FocusNoticeWriteResult {
  const cleaned = cleanedNotice(notice)
  const dedupe = dedupeKey ?? focusNoticeDedupKey(cleaned)
  const db = safeDb(writer)
  if (alreadyRecorded(db, dedupe)) return { kind: "duplicate" }
  let event: SessionEvent
  try {
    event = writer.session().appendFocusNotice(cleaned)
  } catch (error) {
    return { kind: "failed", error: errorMessageOf(error) }
  }
  recordNotice(db, dedupe, event.ts)
  try {
    writer.publish?.(event, cleaned)
  } catch (error) {
    writer.warn?.(`could not publish the focus notice for ${notice.focusId}: ${errorMessageOf(error)}`)
  }
  const focus = noticeFocus(writer, db, cleaned, event)
  if (focus !== undefined) {
    try {
      writer.publishFocus?.(focus)
    } catch (error) {
      writer.warn?.(`could not publish the focus delivery for ${notice.focusId}: ${errorMessageOf(error)}`)
    }
  }
  return { kind: "written", event }
}

function noticeFocus(
  writer: FocusNoticeWriter,
  db: DatabaseSync | undefined,
  notice: FocusNoticeData,
  event: SessionEvent,
): FocusItem | undefined {
  if (db === undefined) return undefined
  try {
    if (!DELIVERY_UNREAD_KINDS.has(notice.kind)) return getFocus(db, notice.focusId)
    return markFocusDelivered(db, {
      focusId: notice.focusId,
      deliveredAt: event.ts,
      noticeSeq: event.seq,
      noticeSummary: notice.summary,
    })
  } catch (error) {
    writer.warn?.(`could not mark focus ${notice.focusId} delivered: ${errorMessageOf(error)}`)
    return undefined
  }
}

function cleanedNotice(notice: FocusNoticeData): FocusNoticeData {
  const summary = cleanNoticeSummary(notice.summary, FOCUS_NOTICE_SUMMARY_MAX)
  return { ...notice, summary: summary === "" ? fallbackSummary(notice.kind, notice.jobId) : summary }
}

export function focusOfJob(writer: FocusNoticeWriter, job: JobView): FocusItem | undefined {
  const focusId = job.focusId
  if (focusId === undefined || focusId.trim() === "") return undefined
  const db = safeDb(writer)
  if (db === undefined) return undefined
  try {
    return getFocus(db, focusId)
  } catch (error) {
    writer.warn?.(`could not read focus ${focusId}: ${errorMessageOf(error)}`)
    return undefined
  }
}

export function outcomeOfJob(agentHome: string, job: JobView): JobOutcome | undefined {
  const recorded = recordedOutcome(agentHome, job)
  return recorded === undefined ? declaredOutcome(agentHome, job) : recorded
}

function recordedOutcome(agentHome: string, job: JobView): JobOutcome | undefined {
  try {
    return readJobOutcome(agentHome, job.id)
  } catch {
    return undefined
  }
}

function declaredOutcome(agentHome: string, job: JobView): JobOutcome | undefined {
  const text = jobLogTail(agentHome, job.id)
  const detail = structuredNoticeSummary(text, FOCUS_NOTICE_SUMMARY_MAX)
  if (detail === "") return undefined
  const declaration = parseStructuredFocusOutcome(text)
  if (declaration === undefined) return undefined
  return { state: declaredState(declaration), detail, at: "" }
}

function jobLogTail(agentHome: string, jobId: string): string {
  try {
    return readJobLog(agentHome, jobId).text
  } catch {
    return ""
  }
}

function declaredState(declaration: FocusOutcomeDeclaration): JobOutcome["state"] {
  if (declaration.kind === "legacy") return declaration.reading.outcome
  if (declaration.outcome.outcome === "done") return "done"
  if (declaration.outcome.outcome === "dropped") return "dropped"
  return "partial"
}

function safeDb(writer: FocusNoticeWriter): DatabaseSync | undefined {
  try {
    return writer.db()
  } catch {
    return undefined
  }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
