export const DEFAULT_MAX_INBOX_PENDING = 32

export const MAX_INBOX_PENDING_LIMIT = 256

export const INBOX_IDEMPOTENCY_WINDOW = 64

export const INBOX_SYSTEM_PREFIX = "[ctrl]"

export interface InboxEvent {
  id: string
  seq: number
  ts: string
  type: string
  data?: unknown
}

export interface InboxMessage {
  id: string
  seq: number
  ts: string
  text: string
}

export interface InboxBatch {
  ids: string[]
  seqs: number[]
  toSeq: number
  toId: string
  text: string
  single: boolean
}

export interface InboxCursor {
  consumedSeq: number
}

export interface InboxIdempotency {
  key: string
  seq: number
}

export interface InboxWindow {
  consumedSeq: number
  cancelled?: readonly number[]
}

export function inboxBatchHeader(count: number): string {
  return `${count} messages arrived while the previous turn was running, merged into one input oldest first:`
}

export function inboxMessageBlock(message: InboxMessage): string {
  return `[seq ${message.seq} · ${message.ts}]\n${message.text}`
}

export function isInboxUserMessage(event: InboxEvent): boolean {
  if (event.type !== "user_message") return false
  const data = event.data
  if (data === null || typeof data !== "object") return false
  const record = data as { text?: unknown; kind?: unknown }
  if (typeof record.text !== "string") return false
  if (typeof record.kind === "string" && record.kind !== "") return false
  const text = record.text.trim()
  return text !== "" && !text.startsWith(INBOX_SYSTEM_PREFIX)
}

export function inboxMessagesIn(events: readonly InboxEvent[], window: InboxWindow): InboxMessage[] {
  const cancelled = new Set(window.cancelled ?? [])
  const messages: InboxMessage[] = []
  for (const event of events) {
    if (event.seq <= window.consumedSeq) continue
    if (cancelled.has(event.seq)) continue
    if (!isInboxUserMessage(event)) continue
    const data = event.data as { text: string }
    messages.push({ id: event.id, seq: event.seq, ts: event.ts, text: data.text })
  }
  return messages.sort((left, right) => left.seq - right.seq)
}

export function coalesceInboxMessages(messages: readonly InboxMessage[]): InboxBatch | undefined {
  const ordered = [...messages].sort((left, right) => left.seq - right.seq)
  const first = ordered[0]
  const last = ordered[ordered.length - 1]
  if (first === undefined || last === undefined) return undefined
  const ids = ordered.map((message) => message.id)
  const seqs = ordered.map((message) => message.seq)
  if (ordered.length === 1) {
    return { ids, seqs, toSeq: last.seq, toId: last.id, text: first.text, single: true }
  }
  const blocks = ordered.map(inboxMessageBlock)
  return {
    ids,
    seqs,
    toSeq: last.seq,
    toId: last.id,
    text: `${inboxBatchHeader(ordered.length)}\n\n${blocks.join("\n\n")}`,
    single: false,
  }
}

export function inboxBackpressureReached(pending: number, limit: number): boolean {
  return limit > 0 && pending >= limit
}

export function inboxTailSeq(events: readonly { seq: number }[]): number {
  return events.reduce((max, event) => (event.seq > max ? event.seq : max), -1)
}

export function inboxCursorIn(raw: string | undefined, tailSeq: number): InboxCursor {
  if (raw === undefined) return { consumedSeq: tailSeq }
  const parsed = Number.parseInt(raw.trim(), 10)
  return { consumedSeq: Number.isFinite(parsed) ? parsed : tailSeq }
}

export function inboxCancellationsIn(parsed: unknown): number[] {
  if (!Array.isArray(parsed)) return []
  const seqs: number[] = []
  for (const value of parsed) {
    const seq = typeof value === "number" ? value : Number.NaN
    if (!Number.isFinite(seq)) continue
    seqs.push(Math.trunc(seq))
  }
  return seqs
}

export function inboxCancellationsOf(raw: string | undefined): number[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    return inboxCancellationsIn(JSON.parse(raw))
  } catch {
    return []
  }
}

export function inboxCancellationsText(seqs: readonly number[]): string {
  return JSON.stringify([...new Set(seqs)].sort((left, right) => left - right))
}

export function inboxCancellationsKept(seqs: readonly number[], consumedSeq: number): number[] {
  return [...new Set(seqs)].filter((seq) => seq > consumedSeq).sort((left, right) => left - right)
}

export function inboxIdempotencyIn(parsed: unknown): InboxIdempotency[] {
  if (!Array.isArray(parsed)) return []
  const entries: InboxIdempotency[] = []
  for (const entry of parsed) {
    if (entry === null || typeof entry !== "object") continue
    const record = entry as { key?: unknown; seq?: unknown }
    if (typeof record.key !== "string" || record.key === "") continue
    const seq = typeof record.seq === "number" ? record.seq : Number.NaN
    if (!Number.isFinite(seq)) continue
    entries.push({ key: record.key, seq: Math.trunc(seq) })
  }
  return entries
}

export function inboxIdempotencyOf(raw: string | undefined): InboxIdempotency[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    return inboxIdempotencyIn(JSON.parse(raw))
  } catch {
    return []
  }
}

export function inboxIdempotencyText(entries: readonly InboxIdempotency[]): string {
  return JSON.stringify(entries.map((entry) => ({ key: entry.key, seq: entry.seq })))
}

export function inboxIdempotencyHit(
  entries: readonly InboxIdempotency[],
  key: string | undefined,
): InboxIdempotency | undefined {
  if (key === undefined || key === "") return undefined
  return entries.find((entry) => entry.key === key)
}

export function inboxIdempotencyKept(
  entries: readonly InboxIdempotency[],
  consumedSeq: number,
  limit: number = INBOX_IDEMPOTENCY_WINDOW,
): InboxIdempotency[] {
  const live = entries.filter((entry) => entry.seq > consumedSeq)
  const window = limit > 0 ? limit : INBOX_IDEMPOTENCY_WINDOW
  return live.length > window ? live.slice(live.length - window) : live
}

export function inboxIdempotencyRecorded(
  entries: readonly InboxIdempotency[],
  key: string | undefined,
  seq: number,
  consumedSeq: number,
  limit: number = INBOX_IDEMPOTENCY_WINDOW,
): InboxIdempotency[] {
  if (key === undefined || key === "") return inboxIdempotencyKept(entries, consumedSeq, limit)
  const kept = entries.filter((entry) => entry.key !== key)
  return inboxIdempotencyKept([...kept, { key, seq }], consumedSeq, limit)
}
