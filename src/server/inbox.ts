import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { makeUserMessage, openSession } from "../engine/durable.ts"
import type { SessionEvent } from "../engine/durable.ts"
import {
  coalesceInboxMessages,
  DEFAULT_NOTICE_REPORT_DEBOUNCE_MS,
  inboxBackpressureReached,
  inboxCancellationsKept,
  inboxCancellationsOf,
  inboxCancellationsText,
  inboxCursorIn,
  inboxIdempotencyHit,
  inboxIdempotencyKept,
  inboxIdempotencyOf,
  inboxIdempotencyRecorded,
  inboxIdempotencyText,
  inboxMessagesIn,
  inboxNoticesIn,
  inboxTailSeq,
  isInboxUserMessage,
  noticeCursorIn,
  planNoticeReport,
  reportedNoticeKindsIn,
} from "../kernel/queue/inbox.ts"
import type { InboxBatch, InboxIdempotency, InboxMessage, InboxNotice, NoticeReportBatch } from "../kernel/queue/inbox.ts"
import { readMeta, writeMeta } from "../memory/db.ts"
import { openQuestions } from "../memory/questions.ts"
import { bumpLoopMetric } from "../memory/metrics.ts"
import { getIntSetting } from "../settings/settings.ts"
import { errorMessage } from "../shared/strings.ts"
import { LOG_ID } from "./agents.ts"
import { HttpError, sendJson } from "./http.ts"
import { methodNotAllowed, NOTICE_REPORT_MESSAGE_KIND } from "./route-shared.ts"
import type { AppContext, InboxTurnOutcome, InboxTurnStart } from "./route-shared.ts"

export { DEFAULT_MAX_INBOX_PENDING } from "../kernel/queue/inbox.ts"

export const INBOX_CONSUMED_KEY = "inbox_consumed_seq"

export const INBOX_CANCELLED_KEY = "inbox_cancelled_seqs"

export const INBOX_IDEMPOTENCY_KEY = "inbox_idempotency"

export const INBOX_NOTICE_REPORTED_KEY = "inbox_notice_reported_seq"

export interface InboxState {
  consumedSeq: number
  limit: number
  pending: number
  messages: InboxMessage[]
  cancelled: number[]
  idempotency: InboxIdempotency[]
  reportedNoticeSeq: number
  notices: InboxNotice[]
}

export interface InboxEnqueueInput {
  text: string
  idempotencyKey?: string
}

export interface InboxEnqueueReply {
  accepted: true
  seq: number
  pending: number
  running: boolean
  deduped: boolean
}

export interface InboxCancelReply {
  cancelled: true
  seq: number
  pending: number
}

export interface InboxView {
  consumedSeq: number
  pending: number
  limit: number
  items: Array<{ seq: number; ts: string; text: string }>
}

const holds = new WeakMap<AppContext, true>()

const noticeTimers = new WeakMap<AppContext, ReturnType<typeof setTimeout>>()

export function inboxHeld(ctx: AppContext): boolean {
  return holds.get(ctx) === true
}

export function releaseInboxHold(ctx: AppContext): void {
  holds.delete(ctx)
}

export function holdInbox(ctx: AppContext): void {
  holds.set(ctx, true)
}

function inboxDb(ctx: AppContext): DatabaseSync | undefined {
  try {
    return ctx.memory.handle()
  } catch (error) {
    process.stderr.write(`ctrl: the inbox store is unavailable: ${errorMessage(error)}\n`)
    return undefined
  }
}

function inboxEvents(ctx: AppContext): SessionEvent[] {
  return openSession(LOG_ID, { home: ctx.agentHome }).events()
}

function noticesWithAsking(db: DatabaseSync | undefined, notices: InboxNotice[]): InboxNotice[] {
  if (db === undefined || notices.length === 0) return notices
  const asking = new Set<string>()
  try {
    for (const question of openQuestions(db)) {
      if (question.focusId !== undefined) asking.add(question.focusId)
    }
  } catch (error) {
    process.stderr.write(`ctrl: the open questions could not be read: ${errorMessage(error)}\n`)
    return notices
  }
  return notices.map((notice) => (asking.has(notice.focusId) ? { ...notice, asking: true } : notice))
}

export function readInboxState(ctx: AppContext): InboxState {
  const events = inboxEvents(ctx)
  const limit = getIntSetting("maxInboxPending")
  const tail = inboxTailSeq(events)
  const db = inboxDb(ctx)
  if (db === undefined) {
    return { consumedSeq: tail, limit, pending: 0, messages: [], cancelled: [], idempotency: [], reportedNoticeSeq: tail, notices: [] }
  }
  const stored = readMeta(db, INBOX_CONSUMED_KEY)
  const { consumedSeq } = inboxCursorIn(stored, tail)
  if (stored === undefined) writeMeta(db, INBOX_CONSUMED_KEY, String(consumedSeq))
  const cancelled = inboxCancellationsKept(inboxCancellationsOf(readMeta(db, INBOX_CANCELLED_KEY)), consumedSeq)
  const idempotency = inboxIdempotencyOf(readMeta(db, INBOX_IDEMPOTENCY_KEY))
  const messages = inboxMessagesIn(events, { consumedSeq, cancelled })
  const storedNotice = readMeta(db, INBOX_NOTICE_REPORTED_KEY)
  const reportedNoticeSeq = noticeCursorIn(storedNotice, tail)
  if (storedNotice === undefined) writeMeta(db, INBOX_NOTICE_REPORTED_KEY, String(reportedNoticeSeq))
  const notices = noticesWithAsking(db, inboxNoticesIn(events, reportedNoticeSeq))
  return { consumedSeq, limit, pending: messages.length, messages, cancelled, idempotency, reportedNoticeSeq, notices }
}

export async function handleInboxRoute(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  seqSegment: string | undefined,
): Promise<void> {
  if (seqSegment === undefined) {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return
    }
    sendJson(response, 200, inboxViewOf(readInboxState(ctx)))
    return
  }
  if (method !== "DELETE") {
    methodNotAllowed(response, method)
    return
  }
  const seq = Number.parseInt(seqSegment, 10)
  if (!Number.isInteger(seq)) throw new HttpError(400, "the inbox seq must be an integer")
  sendJson(response, 200, cancelInboxMessage(ctx, seq))
}

export function inboxViewOf(state: InboxState): InboxView {
  return {
    consumedSeq: state.consumedSeq,
    pending: state.pending,
    limit: state.limit,
    items: state.messages.map((message) => ({ seq: message.seq, ts: message.ts, text: message.text })),
  }
}

export function publishInbox(ctx: AppContext): void {
  try {
    const state = readInboxState(ctx)
    ctx.eventBus?.publish("inbox.update", {
      consumedSeq: state.consumedSeq,
      pending: state.pending,
      limit: state.limit,
    })
  } catch (error) {
    process.stderr.write(`ctrl: the inbox state could not be published: ${errorMessage(error)}\n`)
  }
}

export function noteConsumedTurnMessage(ctx: AppContext, event: SessionEvent): void {
  if (!isInboxUserMessage(event)) return
  const db = inboxDb(ctx)
  if (db === undefined) return
  const raw = readMeta(db, INBOX_CONSUMED_KEY)
  if (raw === undefined) return
  const { consumedSeq } = inboxCursorIn(raw, -1)
  if (event.seq <= consumedSeq) return
  const cancelled = inboxCancellationsOf(readMeta(db, INBOX_CANCELLED_KEY))
  if (cancelled.includes(event.seq)) return
  writeMeta(db, INBOX_CANCELLED_KEY, inboxCancellationsText(inboxCancellationsKept([...cancelled, event.seq], consumedSeq)))
}

function idempotencyKeyOf(value: string | undefined): string | undefined {
  const key = typeof value === "string" ? value.trim() : ""
  return key === "" ? undefined : key.slice(0, 128)
}

function storeIdempotency(ctx: AppContext, state: InboxState, key: string | undefined, seq: number): void {
  const db = inboxDb(ctx)
  if (db === undefined) return
  const recorded = inboxIdempotencyRecorded(state.idempotency, key, seq, state.consumedSeq)
  if (recorded.length === 0) return
  writeMeta(db, INBOX_IDEMPOTENCY_KEY, inboxIdempotencyText(recorded))
}

export function enqueueUserMessage(ctx: AppContext, input: InboxEnqueueInput): InboxEnqueueReply {
  const text = input.text.trim()
  if (text === "") throw new HttpError(400, "text must be a non-empty string")
  const key = idempotencyKeyOf(input.idempotencyKey)
  const state = readInboxState(ctx)
  const running = ctx.turns.isRunning(LOG_ID)
  const hit = inboxIdempotencyHit(state.idempotency, key)
  if (hit !== undefined) {
    return { accepted: true, seq: hit.seq, pending: state.pending, running, deduped: true }
  }
  if (inboxBackpressureReached(state.pending, state.limit)) {
    bumpLoopMetric(inboxDb(ctx), "inboxRejected429")
    throw new HttpError(429, `the inbox already holds ${state.pending} pending messages, its limit is ${state.limit}`, {
      pending: state.pending,
      limit: state.limit,
    })
  }
  const event = openSession(LOG_ID, { home: ctx.agentHome }).appendUserMessage(text)
  storeIdempotency(ctx, state, key, event.seq)
  ctx.eventBus?.publish("events.append", { seq: event.seq })
  publishInbox(ctx)
  releaseInboxHold(ctx)
  scheduleInboxDrain(ctx)
  return { accepted: true, seq: event.seq, pending: state.pending + 1, running, deduped: false }
}

export function cancelInboxMessage(ctx: AppContext, seq: number): InboxCancelReply {
  const state = readInboxState(ctx)
  if (state.cancelled.includes(seq)) return { cancelled: true, seq, pending: state.pending }
  const target = state.messages.find((message) => message.seq === seq)
  if (target === undefined) {
    const known = inboxMessagesIn(inboxEvents(ctx), { consumedSeq: -1 }).some((message) => message.seq === seq)
    throw new HttpError(
      known ? 409 : 404,
      known ? `inbox message ${seq} is already consumed` : `no inbox message at seq ${seq}`,
    )
  }
  const db = inboxDb(ctx)
  if (db === undefined) throw new HttpError(503, "the inbox store is unavailable")
  const cancelled = inboxCancellationsKept([...state.cancelled, seq], state.consumedSeq)
  writeMeta(db, INBOX_CANCELLED_KEY, inboxCancellationsText(cancelled))
  publishInbox(ctx)
  return { cancelled: true, seq, pending: state.pending - 1 }
}

export function drainInbox(ctx: AppContext): void {
  if (inboxHeld(ctx)) return
  if (ctx.turns.isRunning(LOG_ID)) return
  const start = ctx.inboxStart
  if (start === undefined) return
  const state = readInboxState(ctx)
  if (startHumanBatch(ctx, start, state)) return
  startNoticeReport(ctx, start, state)
}

function startHumanBatch(ctx: AppContext, start: InboxTurnStart, state: InboxState): boolean {
  const batch = coalesceInboxMessages(state.messages)
  if (batch === undefined) return false
  const started = start({
    text: batch.text,
    adopt: batch.ids,
    skip: state.cancelled,
    originSeqs: batch.seqs,
    toSeq: batch.toSeq,
    onSettled: (outcome) => settleInboxBatch(ctx, batch, outcome),
  })
  if (!started) return true
  const absorbed = state.notices.filter((notice) => notice.seq <= batch.toSeq)
  const lastNotice = absorbed[absorbed.length - 1]
  if (lastNotice !== undefined) advanceNoticeCursor(ctx, lastNotice.seq)
  if (batch.ids.length > 1) bumpLoopMetric(inboxDb(ctx), "inboxCoalescedBatches")
  return true
}

function startNoticeReport(ctx: AppContext, start: InboxTurnStart, state: InboxState): boolean {
  const plan = planNoticeReport(state.notices, reportedNoticeKindsIn(inboxEvents(ctx), state.reportedNoticeSeq))
  if (plan === undefined) return false
  if (noticeTimers.has(ctx)) return true
  if (plan.report === undefined) {
    advanceNoticeCursor(ctx, plan.toSeq)
    publishInbox(ctx)
    return false
  }
  const report = plan.report
  const trigger = appendKindTrigger(ctx, report.text, NOTICE_REPORT_MESSAGE_KIND)
  return start({
    text: report.text,
    adopt: [trigger.id],
    skip: [],
    originSeqs: [],
    toSeq: trigger.seq,
    kind: NOTICE_REPORT_MESSAGE_KIND,
    onSettled: (outcome) => settleNoticeReport(ctx, report, outcome),
  })
}

function appendKindTrigger(ctx: AppContext, text: string, kind: string): { id: string; seq: number } {
  const draft = makeUserMessage(text)
  ;(draft as typeof draft & { data: { kind?: string } }).data.kind = kind
  const event = openSession(LOG_ID, { home: ctx.agentHome }).append(draft)
  ctx.eventBus?.publish("events.append", { seq: event.seq })
  return { id: event.id, seq: event.seq }
}

function settleNoticeReport(ctx: AppContext, report: NoticeReportBatch, outcome: InboxTurnOutcome): void {
  advanceNoticeCursor(ctx, report.toSeq)
  publishInbox(ctx)
  if (outcome.kind === "aborted" && readInboxState(ctx).pending > 0) holdInbox(ctx)
  scheduleInboxAfterSettle(ctx)
}

function scheduleInboxAfterSettle(ctx: AppContext): void {
  const state = readInboxState(ctx)
  if (state.messages.length > 0) {
    scheduleInboxDrain(ctx)
    return
  }
  if (state.notices.length > 0) {
    scheduleNoticeReport(ctx)
    return
  }
  scheduleInboxDrain(ctx)
}

export function scheduleNoticeReport(ctx: AppContext): void {
  if (noticeTimers.has(ctx)) return
  const timer = setTimeout(() => {
    noticeTimers.delete(ctx)
    drainSafely(ctx)
  }, noticeReportDebounceMs())
  timer.unref?.()
  noticeTimers.set(ctx, timer)
}

export function stopNoticeReport(ctx: AppContext): void {
  const timer = noticeTimers.get(ctx)
  if (timer === undefined) return
  clearTimeout(timer)
  noticeTimers.delete(ctx)
}

function noticeReportDebounceMs(): number {
  const value = getIntSetting("noticeReportDebounceMs")
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : DEFAULT_NOTICE_REPORT_DEBOUNCE_MS
}

export function scheduleInboxDrain(ctx: AppContext): void {
  const timer = setImmediate(() => drainSafely(ctx))
  timer.unref?.()
}

function drainSafely(ctx: AppContext): void {
  try {
    drainInbox(ctx)
  } catch (error) {
    process.stderr.write(`ctrl: the inbox drain failed: ${errorMessage(error)}\n`)
  }
}

export function resumeInbox(ctx: AppContext): void {
  releaseInboxHold(ctx)
  const state = readInboxState(ctx)
  if (state.messages.length > 0) scheduleInboxDrain(ctx)
  if (state.notices.length > 0) scheduleNoticeReport(ctx)
}

function settleInboxBatch(ctx: AppContext, batch: InboxBatch, outcome: InboxTurnOutcome): void {
  advanceInboxCursor(ctx, batch)
  if (outcome.kind !== "done") holdInbox(ctx)
  publishInbox(ctx)
  scheduleInboxAfterSettle(ctx)
}

function advanceNoticeCursor(ctx: AppContext, seq: number): void {
  const db = inboxDb(ctx)
  if (db === undefined) return
  const current = noticeCursorIn(readMeta(db, INBOX_NOTICE_REPORTED_KEY), -1)
  if (seq <= current) return
  writeMeta(db, INBOX_NOTICE_REPORTED_KEY, String(seq))
}

function advanceInboxCursor(ctx: AppContext, batch: InboxBatch): void {
  const db = inboxDb(ctx)
  if (db === undefined) return
  const current = readInboxState(ctx).consumedSeq
  const consumedSeq = Math.max(current, batch.toSeq)
  writeMeta(db, INBOX_CONSUMED_KEY, String(consumedSeq))
  writeMeta(db, INBOX_CANCELLED_KEY, inboxCancellationsText(inboxCancellationsKept(inboxCancellationsOf(readMeta(db, INBOX_CANCELLED_KEY)), consumedSeq)))
  const idempotency = inboxIdempotencyKept(inboxIdempotencyOf(readMeta(db, INBOX_IDEMPOTENCY_KEY)), consumedSeq)
  if (idempotency.length === 0) return
  writeMeta(db, INBOX_IDEMPOTENCY_KEY, inboxIdempotencyText(idempotency))
}
