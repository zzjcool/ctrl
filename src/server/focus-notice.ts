import type { DatabaseSync } from "node:sqlite"
import type { SessionEvent } from "../engine/types.ts"
import { evidenceText, getFocus } from "../memory/focus.ts"
import type { FocusItem, FocusState } from "../memory/focus.ts"
import { readMeta, writeMeta } from "../memory/db.ts"
import { readJobOutcome } from "../jobs/store.ts"
import type { JobOutcome, JobState, JobView } from "../jobs/store.ts"
import type { FocusNoticeData, FocusNoticeKind } from "../kernel/events/notice.ts"
import { oneLine } from "../shared/strings.ts"

export const FOCUS_NOTICE_META_PREFIX = "focus_notice:"

export const FOCUS_NOTICE_SUMMARY_MAX = 240

export const PENDING_WAKE_FOCUS_ID = "pending-wake"

export interface FocusNoticeSink {
  appendFocusNotice(input: FocusNoticeData): SessionEvent
}

export interface FocusNoticeWriter {
  db: () => DatabaseSync | undefined
  session: () => FocusNoticeSink
  publish?: (event: SessionEvent, notice: FocusNoticeData) => void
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
  if (ATTENTION_FOCUS_STATES.has(focus.state)) return true
  return job.state === "failed" || job.state === "lost" || job.state === "killed"
}

export function jobNotice(input: JobNoticeInput): FocusNoticeData {
  const { job, focus, outcome } = input
  const kind = focus === undefined ? noticeKindOfJobState(job.state) : noticeKindOfState(focus.state)
  const evidence = evidenceOf(job, focus)
  return {
    focusId: focus === undefined ? job.id : focus.id,
    kind,
    title: focus === undefined ? oneLine(job.task) : oneLine(focus.title ?? focus.text),
    summary: summaryOf(input),
    jobId: job.id,
    ...(focus?.parentProposalId === undefined ? {} : { proposalId: focus.parentProposalId }),
    ...(evidence.length === 0 ? {} : { evidence }),
  }
}

function summaryOf(input: JobNoticeInput): string {
  const { job, focus, outcome, detail } = input
  const reasons = [
    outcome === undefined ? "" : oneLine(outcome.detail),
    focus?.state === "blocked" ? oneLine(focus.why ?? "") : "",
    focus?.state === "dropped" ? oneLine(focus.reason ?? "") : "",
    detail === undefined ? "" : oneLine(detail),
    focus === undefined ? `worker ${job.id} ${job.state}` : "",
  ].filter((line) => line !== "")
  if (reasons.length > 0) return clip(reasons[0] as string)
  if (focus !== undefined) return clip(`${focus.state} — worker ${job.id} ${job.state}`)
  return clip(`${job.state} — worker ${job.id}`)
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

function clip(text: string): string {
  const flat = oneLine(text, FOCUS_NOTICE_SUMMARY_MAX)
  return flat === "" ? "no detail" : flat
}

export function pendingWakeNotice(text: string): FocusNoticeData {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  const head = lines[0] ?? "applied self-edit"
  return {
    focusId: PENDING_WAKE_FOCUS_ID,
    kind: "review",
    title: oneLine(head, FOCUS_NOTICE_SUMMARY_MAX),
    summary: clip(lines.slice(1).join(" ") || head),
  }
}

export function focusNoticeDedupKey(notice: FocusNoticeData): string {
  return `${notice.focusId}\u0000${notice.kind}\u0000${notice.jobId ?? ""}`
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

export function writeFocusNotice(writer: FocusNoticeWriter, notice: FocusNoticeData): FocusNoticeWriteResult {
  const dedupe = focusNoticeDedupKey(notice)
  const db = safeDb(writer)
  if (alreadyRecorded(db, dedupe)) return { kind: "duplicate" }
  let event: SessionEvent
  try {
    event = writer.session().appendFocusNotice(notice)
  } catch (error) {
    return { kind: "failed", error: errorMessageOf(error) }
  }
  recordNotice(db, dedupe, event.ts)
  try {
    writer.publish?.(event, notice)
  } catch (error) {
    writer.warn?.(`could not publish the focus notice for ${notice.focusId}: ${errorMessageOf(error)}`)
  }
  return { kind: "written", event }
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
  try {
    return readJobOutcome(agentHome, job.id)
  } catch {
    return undefined
  }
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
