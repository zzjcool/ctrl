import type { FocusItem } from "../memory/focus.ts"
import type { FocusNoticeKind } from "../kernel/events/notice.ts"
import type { SchedulerPumpReason } from "../kernel/focus/types.ts"
import { oneLine } from "../kernel/text.ts"
import { errorMessage } from "../shared/strings.ts"

export interface AttentionSink {
  noteAttention?: (input: { focusId: string; kind: FocusNoticeKind; title: string; summary: string }) => void
  log: (line: string) => void
}

export function schedulerAttentionNote(
  reason: SchedulerPumpReason,
  ready: number,
  maxAttempts: number,
  backoff: number,
): string | undefined {
  if (reason === "all-exhausted") {
    const cap = Number.isFinite(maxAttempts) ? String(maxAttempts) : "∞"
    return `派单次数已经用完（每天 ${cap} 次），${ready} 条 ready 卡在这里等人工决定`
  }
  if (reason === "backed-off") return `连续 ${backoff} 次派单失败正在退避，${ready} 条 ready 卡在这里等人工决定`
  return undefined
}

export function noteFocusAttention(
  deps: AttentionSink,
  reason: SchedulerPumpReason,
  stuck: FocusItem | undefined,
  ready: number,
  maxAttempts: number,
  backoff: number,
): void {
  if (stuck === undefined) return
  const note = deps.noteAttention
  if (note === undefined) return
  const summary = schedulerAttentionNote(reason, ready, maxAttempts, backoff)
  if (summary === undefined) return
  try {
    note({ focusId: stuck.id, kind: "blocked_user", title: oneLine(stuck.title ?? stuck.text), summary })
  } catch (error) {
    deps.log(`scheduler could not note ${stuck.id} for attention: ${errorMessage(error)}`)
  }
}
