import { isFocusNoticeData } from "../events/notice.ts"
import type { FocusNoticeData } from "../events/notice.ts"

export const DEFAULT_MAX_INBOX_PENDING = 32

export const DEFAULT_NOTICE_REPORT_DEBOUNCE_MS = 30_000

export const INBOX_IDEMPOTENCY_WINDOW = 64

const INBOX_SYSTEM_PREFIX = "[ctrl]"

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
  source?: "queued" | "legacy"
  clientMessageId?: string
}

export interface InboxBatch {
  ids: string[]
  seqs: number[]
  toSeq: number
  toId: string
  text: string
  single: boolean
}

interface InboxCursor {
  consumedSeq: number
}

export interface InboxNotice {
  id: string
  seq: number
  ts: string
  focusId: string
  kind: string
  title: string
  summary: string
  asking?: boolean
  jobId?: string
  proposalId?: string
  questionId?: string
  evidence?: string[]
  finalReply?: string
}

export interface NoticeReportBatch {
  ids: string[]
  seqs: number[]
  toSeq: number
  text: string
}

interface NoticeReportPlan {
  report?: NoticeReportBatch
  toSeq: number
  suppressed: number
}

export interface InboxIdempotency {
  key: string
  seq: number
}

interface InboxWindow {
  consumedSeq: number
  cancelled?: readonly number[]
}

function inboxBatchHeader(count: number): string {
  return `${count} messages arrived while the previous turn was running, merged into one input oldest first:`
}

function inboxMessageBlock(message: InboxMessage): string {
  return `[seq ${message.seq} · ${message.ts}]\n${message.text}`
}

export function isInboxUserMessage(event: InboxEvent): boolean {
  if (event.type !== "user_message") return false
  const data = event.data
  if (data === null || typeof data !== "object") return false
  const record = data as { text?: unknown; kind?: unknown; inboxConsumed?: unknown }
  if (typeof record.text !== "string") return false
  if (record.inboxConsumed === true) return false
  if (typeof record.kind === "string" && record.kind !== "") return false
  const text = record.text.trim()
  return text !== "" && !text.startsWith(INBOX_SYSTEM_PREFIX)
}

function clientMessageIdOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

export function isInboxQueuedMessage(event: InboxEvent): boolean {
  if (event.type !== "queued_message") return false
  const data = event.data
  if (data === null || typeof data !== "object") return false
  const text = typeof (data as { text?: unknown }).text === "string" ? String((data as { text: string }).text).trim() : ""
  return text !== "" && !text.startsWith(INBOX_SYSTEM_PREFIX)
}

export function inboxMessagesIn(events: readonly InboxEvent[], window: InboxWindow): InboxMessage[] {
  const cancelled = new Set(window.cancelled ?? [])
  const messages: InboxMessage[] = []
  for (const event of events) {
    if (event.seq <= window.consumedSeq) continue
    if (cancelled.has(event.seq)) continue
    const queued = isInboxQueuedMessage(event)
    if (!queued && !isInboxUserMessage(event)) continue
    const data = event.data as { text: string; clientMessageId?: unknown }
    const clientMessageId = clientMessageIdOf(data.clientMessageId)
    messages.push({
      id: event.id,
      seq: event.seq,
      ts: event.ts,
      text: data.text,
      source: queued ? "queued" : "legacy",
      ...(clientMessageId === undefined ? {} : { clientMessageId }),
    })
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

export function inboxNoticesIn(events: readonly InboxEvent[], reportedSeq: number): InboxNotice[] {
  const notices: InboxNotice[] = []
  for (const event of events) {
    if (event.seq <= reportedSeq) continue
    if (event.type !== "focus_notice") continue
    if (!isFocusNoticeData(event.data)) continue
    notices.push(inboxNoticeOf(event, event.data as FocusNoticeData))
  }
  return notices.sort((left, right) => left.seq - right.seq)
}

function inboxNoticeOf(event: InboxEvent, data: FocusNoticeData): InboxNotice {
  return {
    id: event.id,
    seq: event.seq,
    ts: event.ts,
    focusId: data.focusId,
    kind: data.kind,
    title: data.title,
    summary: data.summary,
    ...(data.jobId === undefined || data.jobId === "" ? {} : { jobId: data.jobId }),
    ...(data.proposalId === undefined || data.proposalId === "" ? {} : { proposalId: data.proposalId }),
    ...(data.questionId === undefined || data.questionId === "" ? {} : { questionId: data.questionId }),
    ...(data.evidence === undefined || data.evidence.length === 0 ? {} : { evidence: [...data.evidence] }),
    ...(data.finalReply === undefined ? {} : { finalReply: data.finalReply }),
  }
}

export function noticeCursorIn(raw: string | undefined, tailSeq: number): number {
  if (raw === undefined) return tailSeq
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) ? parsed : tailSeq
}

const NOTICE_REPORT_TRIGGER_PREFIX = "[ctrl] 自动验收汇报"

function noticeReportLead(count: number, hasFinalReply: boolean): string {
  const head = count === 1 ? "后台 Focus 刚交付了 1 条终态结果" : `后台 Focus 刚交付了 ${count} 条终态结果`
  const action = hasFinalReply
    ? "请核实后直接原样交付其中的 finalReply（Focus 最终交付原文；若含 ```intelligent-ui 围栏必须完整保留），不要改写成摘要或重复摘要；不含 finalReply 的通知再简短汇报"
    : "请核实后向用户简短汇报"
  return (
    `${NOTICE_REPORT_TRIGGER_PREFIX}：${head}，${action}。这不是用户发来的新需求，不要凭空开辟无关实现；` +
    "但若这次交付完成了用户已批准多阶段任务的全部前置子项（或解锁了既定的下一阶段），应在本轮直接调用 focus_open / focus_message 推进下一步，切勿只在正文预告「接下来我开…」却不调工具。"
  )
}

function noticeReportBlock(notice: InboxNotice): string {
  const evidence = notice.evidence === undefined ? "无" : notice.evidence.join(" | ")
  return [
    `[seq ${notice.seq} · ${notice.ts}]`,
    `focusId: ${notice.focusId}`,
    `kind: ${notice.kind}`,
    `title: ${notice.title}`,
    `summary: ${notice.summary}`,
    `jobId: ${notice.jobId ?? "无"}`,
    `proposalId: ${notice.proposalId ?? "无"}`,
    `questionId: ${notice.questionId ?? "无"}`,
    `evidence: ${evidence}`,
    ...(notice.finalReply === undefined ? [] : ["finalReply:", notice.finalReply]),
  ].join("\n")
}

const NOTICE_REPORT_RULES = [
  "汇报要求：",
  "1. 先核实真实落地状态：用 job_status / focus_inspect 核对对应 job 与 focus（多条时用 ids / focus_ids 批量核实），必要时看 evidence 里的路径或命令输出，不要只相信这条通知。",
  "2. 用简洁中文说明实际结果与关键证据；review 还没给出结案声明、代码已合但没重启、failed 的失败原因都要直接点明。",
  "3. 若下一步属于用户已批准的后续阶段且前置已齐备，本轮直接调用 focus_open / focus_message 推进并写明新 focusId；否则给出明确下一步建议，需要用户拍板时用 ask_user 提供选项。",
  "4. 不要复读原始日志碎片；用户已经在时间线上看过这条通知。",
].join("\n")

const FINAL_REPLY_RULES = [
  "finalReply 交付要求（本批只有含 finalReply 的交付时，以本节为准）：",
  "1. 本批通知中带有 finalReply 的，你的回复必须原样交付该 finalReply 全文（Focus 的最终交付原文）：保留完整的 ```intelligent-ui 围栏、所有行、缩进与闭合标签，禁止省略、改写、拆散或压缩。",
  "2. 不要再复述 summary，也不要重复输出同一张卡片；仅在怀疑交付未落地时才调用 focus_inspect 核实，核实通过后仍原样交付 finalReply。",
  "3. 若同一批还有不含 finalReply 的通知或 failed/review/blocked_user 通知，再对它们按普通汇报要求核实并简短补充。",
].join("\n")

const NOTICE_DECISION_KINDS: readonly string[] = ["failed", "review", "blocked_user"]

const NOTICE_ESCALATION_RULES = [
  "分级处置（先自己判断，不要把能自己修的事也丢给人）：",
  "1. 自己能直接补齐/修复的明确问题（review 还没结案就补结案声明、缺一句追加说明、任务可以原样重派）→ 用 focus_message / focus_update 修正或重派，然后用一句话告诉用户你做了什么。",
  "2. 确定性失败、重试已经耗尽、或者需要人拍板方向 → 立刻调用 ask_user 并绑定该 focus_id：写一句人话根因诊断，再给 2~3 个一键选项（例如 [\"按建议修复并重派\", \"改方向/补充要求\", \"放弃这条任务\"]）。这会把这条任务点亮成「等你处理」，不要只在对话里随口问。",
].join("\n")

function noticeNeedsDecision(notice: InboxNotice): boolean {
  return notice.asking !== true && NOTICE_DECISION_KINDS.includes(notice.kind)
}

function coalesceNoticeReport(notices: readonly InboxNotice[]): NoticeReportBatch | undefined {
  const ordered = [...notices].sort((left, right) => left.seq - right.seq)
  const last = ordered[ordered.length - 1]
  if (last === undefined) return undefined
  const hasFinalReply = ordered.some((notice) => notice.finalReply !== undefined)
  const blocks = ordered.map(noticeReportBlock)
  const needsOtherRules = ordered.some((notice) => notice.finalReply === undefined || noticeNeedsDecision(notice))
  const baseRules = ordered.some(noticeNeedsDecision) ? `${NOTICE_REPORT_RULES}\n${NOTICE_ESCALATION_RULES}` : NOTICE_REPORT_RULES
  const rules = hasFinalReply ? (needsOtherRules ? `${FINAL_REPLY_RULES}\n${baseRules}` : FINAL_REPLY_RULES) : baseRules
  return {
    ids: ordered.map((notice) => notice.id),
    seqs: ordered.map((notice) => notice.seq),
    toSeq: last.seq,
    text: `${noticeReportLead(ordered.length, hasFinalReply)}\n\n${blocks.join("\n\n")}\n\n${rules}`,
  }
}

export function planNoticeReport(notices: readonly InboxNotice[]): NoticeReportPlan | undefined {
  const ordered = [...notices].sort((left, right) => left.seq - right.seq)
  const last = ordered[ordered.length - 1]
  if (last === undefined) return undefined
  const latest = new Map<string, InboxNotice>()
  for (const notice of ordered) latest.set(notice.focusId, notice)
  const selected = [...latest.values()]
  const suppressed = ordered.length - selected.length
  selected.sort((left, right) => left.seq - right.seq)
  const coalesced = coalesceNoticeReport(selected)
  if (coalesced === undefined) return { toSeq: last.seq, suppressed }
  return { report: { ...coalesced, toSeq: last.seq }, toSeq: last.seq, suppressed }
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
