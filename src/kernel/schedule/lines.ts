import type { FocusItem, SchedulerHeldReason, SchedulerPumpReason, SchedulerTickSource } from "../focus/types.ts"
import { oneLine } from "../text.ts"

export const SCHEDULER_PREFIX = "[ctrl] 下一步："

export const SCHEDULER_TIDY_PREFIX = "[ctrl] 没有可派出的 focus："

export const SCHEDULER_SKIP_LINE = "scheduler skipped: turn or job running"

export const SCHEDULER_SKIP_JOB_LINE = "scheduler skipped: job running"

export const SCHEDULER_UNLOCK_LINES = 3

export function schedulerSkipLine(reason: SchedulerHeldReason, source: SchedulerTickSource): string {
  const line = reason === "turnRunning" ? SCHEDULER_SKIP_LINE : SCHEDULER_SKIP_JOB_LINE
  return `${line} (from ${source})`
}

export function schedulerTidyMessage(reason: SchedulerPumpReason, ready: number): string {
  const head = `${SCHEDULER_TIDY_PREFIX}${reason}（${idleCount(ready)} 条 ready），这一轮的 focus 都派不出去。`
  return [
    head,
    "",
    "自动派单要么今天把这批 focus 的次数用完了，要么它们连续失败正在退避；再等下去 focus 也不会自己动。",
    "这一轮请你整理 focus 面板，让下一轮有东西可派：",
    "- 确实已经做完的，用 focus_set 把 state 设为 done，并把核实到的证据写进 evidence；",
    "- 还差一点的，用 focus_set 写清楚差什么，state 保持 open；",
    "- 做不了的，用 focus_set 设成 dropped 并写 reason；",
    "- 确实还有活要干，就用 focus_set 补一条能直接上手的 open 项。",
    "该自己定的直接定，遇到只有用户能定的岔路就用 ask_user 挂起来等用户判断；处理完就结束这一轮。",
  ].join("\n")
}

export function schedulerMessage(item: FocusItem, unlocked: FocusItem[], reasons: string[]): string {
  const lines = [`${SCHEDULER_PREFIX}${oneLine(item.text)}`]
  const reason = reasons.length === 0 ? "依赖已满足" : reasons.join("，")
  lines.push("", `为什么现在能做：${reason}`)
  if (unlocked.length > 0) {
    const texts = unlocked.slice(0, SCHEDULER_UNLOCK_LINES).map((entry) => oneLine(entry.text))
    lines.push("", `做完能解锁：${texts.join("、")}`)
  }
  return lines.join("\n")
}

export function schedulerIdleLine(
  ready: number,
  waiting: number,
  top: { kind: string; count: number } | undefined,
  dispatchable?: number,
): string {
  const suffix = top === undefined ? "" : ` (top: ${top.kind} × ${top.count})`
  const readyText =
    dispatchable === undefined
      ? `${idleCount(ready)} ready`
      : `${idleCount(ready)} ready (${idleCount(dispatchable)} dispatchable today)`
  return `scheduler idle — ${readyText}, ${idleCount(waiting)} waiting${suffix}`
}

function idleCount(value: number): number {
  return Math.max(0, Math.trunc(value))
}
