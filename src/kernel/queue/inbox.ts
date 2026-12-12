import { isFocusNoticeData } from "../events/notice.ts"
import type { FocusNoticeData } from "../events/notice.ts"
import { DEFAULT_MAX_WATCHDOG_RENEWALS } from "../focus/watchdog.ts"
import type { WatchdogPromptItem } from "../focus/watchdog.ts"
import { oneLine } from "../text.ts"

export const DEFAULT_MAX_INBOX_PENDING = 32

export const MAX_INBOX_PENDING_LIMIT = 256

export const DEFAULT_NOTICE_REPORT_DEBOUNCE_MS = 1500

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
}

export interface NoticeReportBatch {
  ids: string[]
  seqs: number[]
  toSeq: number
  text: string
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
  }
}

export function noticeCursorIn(raw: string | undefined, tailSeq: number): number {
  if (raw === undefined) return tailSeq
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) ? parsed : tailSeq
}

export const NOTICE_REPORT_TRIGGER_PREFIX = "[ctrl] 自动验收汇报"

export function noticeReportLead(count: number): string {
  const head = count === 1 ? "后台 Focus 刚交付了 1 条终态结果" : `后台 Focus 刚交付了 ${count} 条终态结果`
  return `${NOTICE_REPORT_TRIGGER_PREFIX}：${head}，请用一轮简短回答向用户汇报。这不是用户的新需求，不要开始新的实现工作。`
}

export function noticeReportBlock(notice: InboxNotice): string {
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
  ].join("\n")
}

export const NOTICE_REPORT_RULES = [
  "汇报要求：",
  "1. 先核实真实落地状态：用 job_status / focus_list 核对对应 job 与 focus，必要时看 evidence 里的路径或命令输出，不要只相信这条通知。",
  "2. 用简洁中文说明实际结果与关键证据；review 还没给出结案声明、代码已合但没重启、failed 的失败原因都要直接点明。",
  "3. 给出明确的下一步建议；需要用户拍板时直接问，或用 ask_user 提供选项。",
  "4. 不要复读原始日志碎片；用户已经在时间线上看过这条通知。",
].join("\n")

export const NOTICE_DECISION_KINDS: readonly string[] = ["failed", "review", "blocked_user"]

export const NOTICE_ESCALATION_RULES = [
  "分级处置（先自己判断，不要把能自己修的事也丢给人）：",
  "1. 自己能直接补齐/修复的明确问题（review 还没结案就补结案声明、缺一句追加说明、任务可以原样重派）→ 用 focus_amend / focus_set 修正或重派，然后用一句话告诉用户你做了什么。",
  "2. 确定性失败、重试已经耗尽、或者需要人拍板方向 → 立刻调用 ask_user 并绑定该 focus_id：写一句人话根因诊断，再给 2~3 个一键选项（例如 [\"按建议修复并重派\", \"改方向/补充要求\", \"放弃这条任务\"]）。这会把这条任务点亮成「等你处理」，不要只在对话里随口问。",
].join("\n")

export function noticeNeedsDecision(notice: InboxNotice): boolean {
  return notice.asking !== true && NOTICE_DECISION_KINDS.includes(notice.kind)
}

export function coalesceNoticeReport(notices: readonly InboxNotice[]): NoticeReportBatch | undefined {
  const ordered = [...notices].sort((left, right) => left.seq - right.seq)
  const last = ordered[ordered.length - 1]
  if (last === undefined) return undefined
  const blocks = ordered.map(noticeReportBlock)
  const rules = ordered.some(noticeNeedsDecision) ? `${NOTICE_REPORT_RULES}\n${NOTICE_ESCALATION_RULES}` : NOTICE_REPORT_RULES
  return {
    ids: ordered.map((notice) => notice.id),
    seqs: ordered.map((notice) => notice.seq),
    toSeq: last.seq,
    text: `${noticeReportLead(ordered.length)}\n\n${blocks.join("\n\n")}\n\n${rules}`,
  }
}

export interface WatchdogPromptBatch {
  ids: string[]
  text: string
}

export const WATCHDOG_PROMPT_PREFIX = "[ctrl] 看门狗体检"

export const WATCHDOG_PROMPT_LIMIT = 6

export const WATCHDOG_TITLE_CHARS = 60

export const WATCHDOG_PROMPT_RULES = [
  "处置规则（按顺序判断，不要空转，也不要复述这条提醒）：",
  "1. 先用 job_status / focus_list 核实真实状态，不要相信这条自动提醒。",
  "2. 确实健康、还在推进、续命未到上限 → 调 focus_heartbeat 续期一次，然后用一句话说明在等什么，结束这一轮。",
  "3. 自己能补齐的小问题（review 没结案、可追加说明、可重派）→ 直接 focus_amend / focus_set 处理，用一句话说结果。",
  "4. 续命已达上限，或真的卡住、失败、需要人来定方向 → 立刻调用 ask_user 并绑定该 focus_id，给一句人话诊断和 2~3 个明确选项（重派 / 改方向 / 放弃），把它推进「等你处理」。",
].join("\n")

export function watchdogPromptLead(count: number): string {
  const head = count === 1 ? "1 条 focus 已经停滞到点" : `${count} 条 focus 已经停滞到点`
  return `${WATCHDOG_PROMPT_PREFIX}：${head}，请先核实它到底还在不在推进。这不是用户的新需求，不要开始新的实现工作。`
}

export function watchdogPromptBlock(item: WatchdogPromptItem, maxRenewals: number): string {
  const cap = item.maxRenewals > 0 ? item.maxRenewals : maxRenewals
  const lines = [
    `focusId: ${item.id}`,
    `state: ${item.state}`,
    `title: ${oneLine(item.title, WATCHDOG_TITLE_CHARS)}`,
  ]
  if (item.stage !== undefined && item.stage !== "") lines.push(`stage: ${oneLine(item.stage)}`)
  if (item.checkpoint !== undefined && item.checkpoint !== "") lines.push(`checkpoint: ${oneLine(item.checkpoint)}`)
  lines.push(`stalled: ${item.stalledMinutes} 分钟没有推进`)
  const spent = cap > 0 && item.renewals >= cap
  lines.push(`renewals: ${item.renewals}/${cap}${spent ? "（已续满，禁止再续命）" : ""}`)
  if (item.note !== undefined && item.note !== "") lines.push(`last note: ${oneLine(item.note)}`)
  if (item.leaseJobId !== undefined && item.leaseJobId !== "") lines.push(`lease job: ${item.leaseJobId}`)
  return lines.join("\n")
}

export function coalesceWatchdogPrompt(
  items: readonly WatchdogPromptItem[],
  maxRenewals: number = DEFAULT_MAX_WATCHDOG_RENEWALS,
): WatchdogPromptBatch | undefined {
  const cap = Number.isFinite(maxRenewals) ? Math.max(0, Math.trunc(maxRenewals)) : DEFAULT_MAX_WATCHDOG_RENEWALS
  const ordered = [...items]
    .filter((item) => item.id !== "")
    .sort((left, right) => right.stalledMinutes - left.stalledMinutes || left.id.localeCompare(right.id))
    .slice(0, WATCHDOG_PROMPT_LIMIT)
  if (ordered.length === 0) return undefined
  const blocks = ordered.map((item) => watchdogPromptBlock(item, cap))
  return {
    ids: ordered.map((item) => item.id),
    text: `${watchdogPromptLead(ordered.length)}\n\n${blocks.join("\n\n")}\n\n${WATCHDOG_PROMPT_RULES}`,
  }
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
