import type { SessionEvent } from "../engine/types.ts"
import { VIEW_IMAGE_KIND, imageMarkerPaths } from "../shared/media-markers.ts"

type CardKind =
  | "session"
  | "user"
  | "view_image"
  | "assistant"
  | "thinking"
  | "tool"
  | "memory"
  | "recall"
  | "compaction"
  | "focus_notice"
  | "error"
  | "pending"

type ToolCardStatus = "running" | "ok" | "error"

interface CardWindow {
  from: number
  to: number
}

interface CardBase {
  kind: CardKind
  seq: number
  seqs: number[]
  ts: string
}

interface SessionCard extends CardBase {
  kind: "session"
  cwd: string
  model: string
}

interface UserCard extends CardBase {
  kind: "user"
  text: string
  system: boolean
}

interface ViewImageCard extends CardBase {
  kind: "view_image"
  text: string
  paths: string[]
}

interface AssistantCard extends CardBase {
  kind: "assistant"
  text: string
}

export interface ThinkingCard extends CardBase {
  kind: "thinking"
  text: string
}

export interface ToolCard extends CardBase {
  kind: "tool"
  callId: string
  name: string
  status: ToolCardStatus
  args?: unknown
  output?: string
  durationMs?: number
  startedAt?: string
  endedAt?: string
}

interface MemoryCard extends CardBase {
  kind: "memory"
  memoryKind: string
  text: string
}

interface RecallCard extends CardBase {
  kind: "recall"
  query: string
  memoryIds: string[]
}

export interface CompactionCard extends CardBase {
  kind: "compaction"
  summary: string
  firstKeptSeq: number
}

interface FocusNoticeCard extends CardBase {
  kind: "focus_notice"
  focusId: string
  noticeKind: string
  title: string
  summary: string
  jobId?: string
  proposalId?: string
  questionId?: string
  evidence?: string[]
}

export interface ErrorCard extends CardBase {
  kind: "error"
  message: string
  fatal: boolean
}

interface PendingCard extends CardBase {
  kind: "pending"
  model: string
  step: number
}

export type Card =
  | SessionCard
  | UserCard
  | ViewImageCard
  | AssistantCard
  | ThinkingCard
  | ToolCard
  | MemoryCard
  | RecallCard
  | CompactionCard
  | FocusNoticeCard
  | ErrorCard
  | PendingCard

type ToolResultEvent = SessionEvent & { type: "tool_result" }

const SYSTEM_TEXT_MARK = "[ctrl]"

function dataOf(event: SessionEvent): Record<string, unknown> {
  const data = event.data
  return data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {}
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value)
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => textOf(entry)) : []
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function noticeRefsOf(
  data: Record<string, unknown>,
): Pick<FocusNoticeCard, "jobId" | "proposalId" | "questionId" | "evidence"> {
  const refs: Pick<FocusNoticeCard, "jobId" | "proposalId" | "questionId" | "evidence"> = {}
  const jobId = optionalText(data.jobId)
  const proposalId = optionalText(data.proposalId)
  const questionId = optionalText(data.questionId)
  if (jobId !== undefined) refs.jobId = jobId
  if (proposalId !== undefined) refs.proposalId = proposalId
  if (questionId !== undefined) refs.questionId = questionId
  if (Array.isArray(data.evidence)) refs.evidence = stringsOf(data.evidence)
  return refs
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function durationOf(start: string, end: string): { durationMs?: number } {
  const from = Date.parse(start)
  const to = Date.parse(end)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return {}
  return { durationMs: to - from }
}

function inWindow(event: SessionEvent, window: CardWindow | undefined): boolean {
  if (window === undefined) return true
  return event.seq >= window.from && event.seq <= window.to
}

function toolCard(call: SessionEvent, result: ToolResultEvent | undefined): ToolCard {
  const callData = dataOf(call)
  const callId = textOf(callData.callId)
  const name = textOf(callData.name)
  if (result === undefined) {
    return { kind: "tool", seq: call.seq, seqs: [call.seq], ts: call.ts, callId, name, args: callData.args, status: "running" }
  }
  const resultData = dataOf(result)
  const startedAt = optionalText(resultData.startedAt) ?? call.ts
  const endedAt = optionalText(resultData.endedAt) ?? result.ts
  const durationMs = typeof resultData.durationMs === "number" && Number.isFinite(resultData.durationMs) && resultData.durationMs >= 0
    ? { durationMs: Math.round(resultData.durationMs) }
    : durationOf(startedAt, endedAt)
  return {
    kind: "tool",
    seq: call.seq,
    seqs: [call.seq, result.seq],
    ts: call.ts,
    callId,
    name: name === "" ? textOf(resultData.name) : name,
    args: callData.args,
    status: resultData.ok === true ? "ok" : "error",
    output: textOf(resultData.output),
    ...durationMs,
    ...(startedAt !== "" ? { startedAt } : {}),
    ...(endedAt !== "" ? { endedAt } : {}),
  }
}

function resultCard(result: ToolResultEvent): ToolCard {
  const data = dataOf(result)
  return {
    kind: "tool",
    seq: result.seq,
    seqs: [result.seq],
    ts: result.ts,
    callId: textOf(data.callId),
    name: textOf(data.name),
    status: data.ok === true ? "ok" : "error",
    output: textOf(data.output),
  }
}

function assistantCards(event: SessionEvent): Card[] {
  const data = dataOf(event)
  const text = textOf(data.text)
  const thinking = textOf(data.thinking)
  const spoken: AssistantCard = { kind: "assistant", seq: event.seq, seqs: [event.seq], ts: event.ts, text }
  const thought: ThinkingCard = { kind: "thinking", seq: event.seq, seqs: [event.seq], ts: event.ts, text: thinking }
  if (thinking.trim() === "") return [spoken]
  if (text.trim() === "") return [thought]
  return [thought, spoken]
}

function resultFor(
  call: SessionEvent,
  results: Map<string, ToolResultEvent[]>,
  taken: Set<number>,
): ToolResultEvent | undefined {
  const list = results.get(textOf(dataOf(call).callId))
  if (list === undefined) return undefined
  return list.find((result) => result.seq > call.seq && !taken.has(result.seq))
}

function focusNoticeCard(event: SessionEvent, data: Record<string, unknown>): FocusNoticeCard {
  return {
    kind: "focus_notice",
    seq: event.seq,
    seqs: [event.seq],
    ts: event.ts,
    focusId: textOf(data.focusId),
    noticeKind: textOf(data.kind),
    title: textOf(data.title),
    summary: textOf(data.summary),
    ...noticeRefsOf(data),
  }
}

function userMessageCard(event: SessionEvent, data: Record<string, unknown>): Card {
  const text = textOf(data.text)
  if (textOf(data.kind) === VIEW_IMAGE_KIND) {
    return { kind: "view_image", seq: event.seq, seqs: [event.seq], ts: event.ts, text, paths: imageMarkerPaths(text) }
  }
  return { kind: "user", seq: event.seq, seqs: [event.seq], ts: event.ts, text, system: text.startsWith(SYSTEM_TEXT_MARK) }
}

function cardsOf(event: SessionEvent, call: ToolResultEvent | undefined): Card[] {
  const data = dataOf(event)
  switch (event.type) {
    case "session_created":
      return [
        {
          kind: "session",
          seq: event.seq,
          seqs: [event.seq],
          ts: event.ts,
          cwd: textOf(data.cwd),
          model: textOf(data.model),
        },
      ]
    case "user_message":
      return [userMessageCard(event, data)]
    case "assistant_message":
      return assistantCards(event)
    case "assistant_pending":
      return [
        {
          kind: "pending",
          seq: event.seq,
          seqs: [event.seq],
          ts: event.ts,
          model: textOf(data.model),
          step: numberOr(data.step, 0),
        },
      ]
    case "tool_call":
      return [toolCard(event, call)]
    case "tool_result":
      return [resultCard(event)]
    case "memory_write":
      return [
        {
          kind: "memory",
          seq: event.seq,
          seqs: [event.seq],
          ts: event.ts,
          memoryKind: textOf(data.kind),
          text: textOf(data.text),
        },
      ]
    case "memory_recall":
      return [
        {
          kind: "recall",
          seq: event.seq,
          seqs: [event.seq],
          ts: event.ts,
          query: textOf(data.query),
          memoryIds: stringsOf(data.memoryIds),
        },
      ]
    case "compaction":
      return [
        {
          kind: "compaction",
          seq: event.seq,
          seqs: [event.seq],
          ts: event.ts,
          summary: textOf(data.summary),
          firstKeptSeq: numberOr(data.firstKeptSeq, 0),
        },
      ]
    case "focus_notice":
      return [focusNoticeCard(event, data)]
    case "error":
      return [
        { kind: "error", seq: event.seq, seqs: [event.seq], ts: event.ts, message: textOf(data.message), fatal: data.fatal === true },
      ]
    default:
      return []
  }
}

export function projectCards(events: readonly SessionEvent[], window?: CardWindow): Card[] {
  const ordered = events.filter((event) => inWindow(event, window)).slice().sort((a, b) => a.seq - b.seq)
  const results = new Map<string, ToolResultEvent[]>()
  for (const event of ordered) {
    if (event.type !== "tool_result") continue
    const callId = textOf(dataOf(event).callId)
    if (callId === "") continue
    const list = results.get(callId)
    if (list === undefined) results.set(callId, [event])
    else list.push(event)
  }
  const taken = new Set<number>()
  const cards: Card[] = []
  for (const event of ordered) {
    if (taken.has(event.seq)) continue
    const call = event.type === "tool_call" ? resultFor(event, results, taken) : undefined
    for (const card of cardsOf(event, call)) {
      for (const seq of card.seqs) taken.add(seq)
      cards.push(card)
    }
  }
  return cards
}
