import type { FocusItem } from "../memory/focus.ts"
import type { FocusNoticeKind } from "../kernel/events/notice.ts"
import type { SchedulerPumpReason } from "../kernel/focus/types.ts"
import { oneLine } from "../kernel/text.ts"
import { errorMessage } from "../shared/strings.ts"

export interface AttentionSink {
  noteAttention?: (input: {
    focusId: string
    kind: FocusNoticeKind
    title: string
    summary: string
    day?: string
  }) => void
  log: (line: string) => void
}

export function schedulerAttentionNote(
  reason: SchedulerPumpReason,
  ready: number,
  maxAttempts: number,
  backoff: number,
  day?: string,
): string | undefined {
  const dated = day === undefined ? "" : `（${day}）`
  if (reason === "all-exhausted") {
    const cap = Number.isFinite(maxAttempts) ? String(maxAttempts) : "∞"
    return `派单次数已经用完（每天 ${cap} 次）${dated}，${ready} 条 ready 卡住，已经叫醒 main 来定`
  }
  if (reason === "backed-off") return `连续 ${backoff} 次派单失败正在退避，${ready} 条 ready 卡住，已经叫醒 main 来定`
  return undefined
}

export function noteFocusAttention(
  deps: AttentionSink,
  reason: SchedulerPumpReason,
  stuck: FocusItem | undefined,
  ready: number,
  maxAttempts: number,
  backoff: number,
  day?: string,
): void {
  if (stuck === undefined) return
  const note = deps.noteAttention
  const summary = schedulerAttentionNote(reason, ready, maxAttempts, backoff, day)
  if (note === undefined || summary === undefined) return
  try {
    note({
      focusId: stuck.id,
      kind: "blocked_user",
      title: oneLine(stuck.title ?? stuck.text),
      summary,
      ...(day === undefined ? {} : { day }),
    })
  } catch (error) {
    deps.log(`scheduler could not note ${stuck.id} for attention: ${errorMessage(error)}`)
  }
}
