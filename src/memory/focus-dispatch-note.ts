import { isTerminalFocusState } from "../kernel/focus/rules.ts"
import type { FocusItem } from "../kernel/focus/types.ts"
import type { RefSource } from "./focus-read.ts"
import { unmetRefsText } from "./focus-resolve.ts"

export interface FocusDispatchabilityNote {
  attempts: number
  dispatchedToday: number
  whyNotDispatchable: string | null
}

export type FocusDispatchabilityLookup = () => ReadonlyMap<string, FocusDispatchabilityNote>

const REASON_TEXT: Record<string, string> = {
  "agent-in-progress": "主对话正在做",
  "in-flight": "worker 在跑",
  "backed-off": "连续失败退避中",
  "no-worker": "没有可用的 worker",
  "no-slot": "worker 槽位已满",
}

export function focusDispatchNote(
  item: FocusItem,
  entry: FocusDispatchabilityNote | undefined,
  source: RefSource,
  now: number,
): string {
  const why = entry?.whyNotDispatchable ?? ""
  if (why === "" || entry === undefined || isTerminalFocusState(item.state)) return ""
  const detail = dispatchDetail(why, entry, item, source, now)
  return detail === "" ? `未派发=${why}` : `未派发=${why}(${detail})`
}

function dispatchDetail(
  why: string,
  entry: FocusDispatchabilityNote,
  item: FocusItem,
  source: RefSource,
  now: number,
): string {
  if (why === "attempts-exhausted") return `今日尝试 ${entry.attempts} 次已用尽，派单 ${entry.dispatchedToday} 次`
  if (why === "not-ready") return notReadyDetail(item, source, now)
  return REASON_TEXT[why] ?? ""
}

function notReadyDetail(item: FocusItem, source: RefSource, now: number): string {
  const detail = unmetRefsText(source, item.blockedBy ?? [], now)
  return detail === "" ? "没有可派单的就绪条件" : `等 ${detail}`
}
