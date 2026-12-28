import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { makeUserMessage, openSession } from "../engine/durable.ts"
import type { SessionEvent } from "../engine/durable.ts"
import { draft } from "../engine/log.ts"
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
} from "../kernel/queue/inbox.ts"
import type { InboxBatch, InboxIdempotency, InboxMessage, InboxNotice, NoticeReportBatch } from "../kernel/queue/inbox.ts"
import { deleteMeta, readMeta, writeMeta } from "../memory/db.ts"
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

const INBOX_CANCELLED_KEY = "inbox_cancelled_seqs"

const INBOX_ACTIVE_KEY = "inbox_active_batch"

const INBOX_IDEMPOTENCY_KEY = "inbox_idempotency"

const INBOX_NOTICE_REPORTED_KEY = "inbox_notice_reported_seq"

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

interface InboxActiveBatch {
  from: number
  to: number
  count: number
}

interface InboxEnqueueInput {
  text: string
  idempotencyKey?: string
}

interface InboxEnqueueReply {
  accepted: true
  seq: number
  pending: number
  running: boolean
  deduped: boolean
}

interface InboxCancelReply {
  cancelled: true
  seq: number
  pending: number
}

interface InboxView {
  consumedSeq: number
  pending: number
  limit: number
  items: Array<{ seq: number; ts: string; text: string }>
}

const holds = new WeakMap<AppContext, true>()

const noticeTimers = new WeakMap<AppContext, ReturnType<typeof setTimeout>>()

function inboxHeld(ctx: AppContext): boolean {
  return holds.get(ctx) === true
}

function releaseInboxHold(ctx: AppContext): void {
  holds.delete(ctx)
}

function holdInbox(ctx: AppContext): void {
  holds.set(ctx, true)
}

function activeBatchOf(ctx: AppContext): InboxActiveBatch | undefined {
  const db = inboxDb(ctx)
  if (db === undefined) return undefined
  const raw = readMeta(db, INBOX_ACTIVE_KEY)
  if (raw === undefined) return undefined
  try {
    const parsed = JSON.parse(raw) as { from?: unknown; to?: unknown; count?: unknown }
    const from = typeof parsed.from === "number" && Number.isFinite(parsed.from) ? Math.trunc(parsed.from) : undefined
    const to = typeof parsed.to === "number" && Number.isFinite(parsed.to) ? Math.trunc(parsed.to) : undefined
    if (from === undefined || to === undefined) return undefined
    const count = typeof parsed.count === "number" && Number.isFinite(parsed.count) && parsed.count > 0 ? Math.trunc(parsed.count) : 0
    return { from, to, count }
  } catch {
    return undefined
  }
}

function activeInboxCount(ctx: AppContext): number {
  return activeBatchOf(ctx)?.count ?? 0
}

function clearActiveBatch(ctx: AppContext): void {
  const db = inboxDb(ctx)
  if (db === undefined) return
  deleteMeta(db, INBOX_ACTIVE_KEY)
}

function rollbackActiveBatch(ctx: AppContext): void {
  const db = inboxDb(ctx)
  if (db === undefined) return
  const active = activeBatchOf(ctx)
  if (active === undefined) {
    deleteMeta(db, INBOX_ACTIVE_KEY)
    return
  }
  const stored = readMeta(db, INBOX_CONSUMED_KEY)
  const current = stored === undefined ? active.from : inboxCursorIn(stored, active.from).consumedSeq
  writeMeta(db, INBOX_CONSUMED_KEY, String(Math.min(current, active.from)))
  deleteMeta(db, INBOX_ACTIVE_KEY)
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

function inboxViewOf(state: InboxState): InboxView {
  return {
    consumedSeq: state.consumedSeq,
    pending: state.pending,
    limit: state.limit,
    items: state.messages.map((message) => ({ seq: message.seq, ts: message.ts, text: message.text })),
  }
}

function publishInbox(ctx: AppContext): void {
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
  const active = activeBatchOf(ctx)
  if (active !== undefined && event.seq > active.from && event.seq <= active.to) return
  const cancelled = inboxCancellationsOf(readMeta(db, INBOX_CANCELLED_KEY))
  if (cancelled.includes(event.seq)) return
  writeMeta(db, INBOX_CANCELLED_KEY, inboxCancellationsText(inboxCancellationsKept([...cancelled, event.seq], consumedSeq)))
  publishInbox(ctx)
}

function idempotencyKeyOf(value: string | undefined): string | undefined {
  const key = typeof value === "string" ? value.trim() : ""
  return key === "" ? undefined : key.slice(0, 128)
}

function existingClientMessageSeq(events: readonly SessionEvent[], key: string): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || (event.type !== "queued_message" && event.type !== "user_message")) continue
    const data = event.data as { clientMessageId?: unknown; inboxQueuedSeq?: unknown }
    if (typeof data.clientMessageId !== "string" || data.clientMessageId !== key) continue
    if (event.type === "user_message" && typeof data.inboxQueuedSeq === "number" && Number.isFinite(data.inboxQueuedSeq)) {
      return Math.trunc(data.inboxQueuedSeq)
    }
    return event.seq
  }
  return undefined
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
  const reserved = state.pending + activeInboxCount(ctx)
  const hit = inboxIdempotencyHit(state.idempotency, key)
  if (hit !== undefined) {
    return { accepted: true, seq: hit.seq, pending: reserved, running, deduped: true }
  }
  if (key !== undefined) {
    const existing = existingClientMessageSeq(inboxEvents(ctx), key)
    if (existing !== undefined) {
      storeIdempotency(ctx, state, key, existing)
      return { accepted: true, seq: existing, pending: reserved, running, deduped: true }
    }
  }
  if (inboxBackpressureReached(reserved, state.limit)) {
    bumpLoopMetric(inboxDb(ctx), "inboxRejected429")
    throw new HttpError(429, `the inbox already holds ${reserved} pending messages, its limit is ${state.limit}`, {
      pending: reserved,
      limit: state.limit,
    })
  }
  const queued = key === undefined ? { text } : { text, clientMessageId: key }
  const event = openSession(LOG_ID, { home: ctx.agentHome }).append(draft("queued_message", queued))
  storeIdempotency(ctx, state, key, event.seq)
  ctx.eventBus?.publish("events.append", { seq: event.seq })
  publishInbox(ctx)
  releaseInboxHold(ctx)
  scheduleInboxDrain(ctx)
  return { accepted: true, seq: event.seq, pending: reserved + 1, running, deduped: false }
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

function canonicalInboxMessage(message: InboxMessage, event: SessionEvent): InboxMessage {
  const data = event.data as { clientMessageId?: unknown }
  const stored = typeof data.clientMessageId === "string" && data.clientMessageId.trim() !== "" ? data.clientMessageId.trim() : undefined
  const clientMessageId = stored ?? message.clientMessageId
  return {
    id: event.id,
    seq: event.seq,
    ts: event.ts,
    text: message.text,
    ...(clientMessageId === undefined ? {} : { clientMessageId }),
  }
}

function materializeInboxMessages(ctx: AppContext, messages: readonly InboxMessage[]): { messages: InboxMessage[]; appended: SessionEvent[] } {
  const events = inboxEvents(ctx)
  const existing = new Map<number, SessionEvent>()
  for (const event of events) {
    if (event.type !== "user_message") continue
    const queuedSeq = (event.data as { inboxQueuedSeq?: unknown }).inboxQueuedSeq
    if (typeof queuedSeq === "number" && Number.isFinite(queuedSeq)) existing.set(queuedSeq, event)
  }
  const session = messages.some((message) => message.source === "queued") ? openSession(LOG_ID, { home: ctx.agentHome }) : undefined
  const canonical: InboxMessage[] = []
  const appended: SessionEvent[] = []
  for (const message of messages) {
    if (message.source !== "queued" || session === undefined) {
      canonical.push(message)
      continue
    }
    const prior = existing.get(message.seq)
    if (prior !== undefined) {
      canonical.push(canonicalInboxMessage(message, prior))
      continue
    }
    const userDraft = makeUserMessage(message.text)
    const data = userDraft.data as { text: string; inboxConsumed?: boolean; inboxQueuedSeq?: number; clientMessageId?: string }
    data.inboxConsumed = true
    data.inboxQueuedSeq = message.seq
    if (message.clientMessageId !== undefined) data.clientMessageId = message.clientMessageId
    const event = session.append(userDraft)
    appended.push(event)
    canonical.push(canonicalInboxMessage(message, event))
  }
  return { messages: canonical, appended }
}

function startHumanBatch(ctx: AppContext, start: InboxTurnStart, state: InboxState): boolean {
  const materialized = materializeInboxMessages(ctx, state.messages)
  const coalesced = coalesceInboxMessages(materialized.messages)
  const sourceLast = state.messages[state.messages.length - 1]
  if (coalesced === undefined || sourceLast === undefined) return false
  const batch = { ...coalesced, toSeq: sourceLast.seq, toId: sourceLast.id }
  const lastAppended = materialized.appended[materialized.appended.length - 1]
  if (lastAppended !== undefined) ctx.eventBus?.publish("events.append", { seq: lastAppended.seq })
  const active = beginActiveBatch(ctx, batch)
  let started = false
  try {
    started = start({
      text: batch.text,
      adopt: batch.ids,
      skip: state.cancelled,
      originSeqs: batch.seqs,
      toSeq: batch.toSeq,
      onSettled: (outcome) => settleInboxBatch(ctx, batch, outcome),
    })
  } catch (error) {
    if (active) rollbackActiveBatch(ctx)
    throw error
  }
  if (!started) {
    if (active) rollbackActiveBatch(ctx)
    return true
  }
  publishInbox(ctx)
  const absorbed = state.notices.filter((notice) => notice.seq <= batch.toSeq)
  const lastNotice = absorbed[absorbed.length - 1]
  if (lastNotice !== undefined) advanceNoticeCursor(ctx, lastNotice.seq)
  if (batch.ids.length > 1) bumpLoopMetric(inboxDb(ctx), "inboxCoalescedBatches")
  return true
}

function beginActiveBatch(ctx: AppContext, batch: InboxBatch): boolean {
  const db = inboxDb(ctx)
  if (db === undefined) return false
  const stored = readMeta(db, INBOX_CONSUMED_KEY)
  const current = stored === undefined ? readInboxState(ctx).consumedSeq : inboxCursorIn(stored, -1).consumedSeq
  writeMeta(
    db,
    INBOX_ACTIVE_KEY,
    JSON.stringify({ from: current, to: batch.toSeq, count: batch.seqs.length } satisfies InboxActiveBatch),
  )
  advanceInboxCursor(ctx, batch, false)
  return true
}

function startNoticeReport(ctx: AppContext, start: InboxTurnStart, state: InboxState): boolean {
  const plan = planNoticeReport(state.notices)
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
  rollbackActiveBatch(ctx)
  const state = readInboxState(ctx)
  if (state.messages.length > 0) scheduleInboxDrain(ctx)
  if (state.notices.length > 0) scheduleNoticeReport(ctx)
}

function settleInboxBatch(ctx: AppContext, batch: InboxBatch, outcome: InboxTurnOutcome): void {
  advanceInboxCursor(ctx, batch, true)
  clearActiveBatch(ctx)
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

function advanceInboxCursor(ctx: AppContext, batch: InboxBatch, prune: boolean): void {
  const db = inboxDb(ctx)
  if (db === undefined) return
  const stored = readMeta(db, INBOX_CONSUMED_KEY)
  const current = stored === undefined ? readInboxState(ctx).consumedSeq : inboxCursorIn(stored, -1).consumedSeq
  const consumedSeq = Math.max(current, batch.toSeq)
  writeMeta(db, INBOX_CONSUMED_KEY, String(consumedSeq))
  if (!prune) return
  writeMeta(db, INBOX_CANCELLED_KEY, inboxCancellationsText(inboxCancellationsKept(inboxCancellationsOf(readMeta(db, INBOX_CANCELLED_KEY)), consumedSeq)))
  const idempotency = inboxIdempotencyKept(inboxIdempotencyOf(readMeta(db, INBOX_IDEMPOTENCY_KEY)), consumedSeq)
  if (idempotency.length === 0) return
  writeMeta(db, INBOX_IDEMPOTENCY_KEY, inboxIdempotencyText(idempotency))
}
