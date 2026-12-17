import { DASH, countText } from "./format.js"
import { statCard } from "./ui.js"
import { fill } from "./web-utils.js"
import { observeRangeOf } from "./observe-range.js"

export function renderHostToday(node, rangeKey, source) {
  const range = observeRangeOf(rangeKey)
  const dropped = source === null ? null : source.focusDropped
  const active = source === null ? null : source.focusActive
  const focusNote = dropped === null || active === null ? DASH : `已放弃 ${countText(dropped)} · 进行中 ${countText(active)}`
  const focusDispatched = source === null ? null : source.focusDispatched
  const workerDispatched = source === null ? null : source.workerDispatched
  const total = source === null ? null : source.workerTotal
  const running = source === null ? null : source.workerRunning
  const succeeded = source === null ? null : source.workerSucceeded
  const failed = source === null ? null : source.workerFailed
  const timeout = source === null ? null : source.workerTimeout
  const killed = source === null ? null : source.workerKilled
  const parts = []
  if (succeeded !== null) parts.push(`成功 ${countText(succeeded)}`)
  if (failed !== null) parts.push(`失败 ${countText(failed)}`)
  if (timeout !== null) parts.push(`超时 ${countText(timeout)}`)
  if (killed !== null && killed > 0) parts.push(`其他结束 ${countText(killed)}`)
  if (running !== null) parts.push(`在跑 ${countText(running)}`)
  const emptyText = range.key === "today" ? "今日无派单" : "范围内无派单"
  const workerNote = total === 0 ? emptyText : parts.length === 0 ? DASH : parts.join(" · ")
  fill(node, [
    statCard({
      label: `${range.title} Focus 解决`,
      value: countText(source === null ? null : source.focusDone),
      note: focusNote,
      emphasis: true,
    }),
    statCard({
      label: `${range.title} Worker 派单`,
      value: countText(total),
      note: workerNote,
      emphasis: true,
    }),
    statCard({
      label: `${range.title} 派发 Focus`,
      value: countText(focusDispatched),
      note: "按时间范围统计 focus agent 真正开始运行的次数",
    }),
    statCard({
      label: `${range.title} 派发 Worker`,
      value: countText(workerDispatched),
      note: "按时间范围统计每次 worker 派发（含排队）",
    }),
  ])
}
