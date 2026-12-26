import { t } from "./i18n.js"
import { DASH, countText } from "./format.js"
import { statCard } from "./ui.js"
import { fill } from "./web-utils.js"
import { observeRangeOf } from "./observe-range.js"

export function renderHostToday(node, rangeKey, source) {
  const range = observeRangeOf(rangeKey)
  const dropped = source === null ? null : source.focusDropped
  const active = source === null ? null : source.focusActive
  const focusNote = dropped === null || active === null ? DASH : t("observe.dropped-0-in-progress-1", [countText(dropped), countText(active)])
  const focusDispatched = source === null ? null : source.focusDispatched
  const workerDispatched = source === null ? null : source.workerDispatched
  const total = source === null ? null : source.workerTotal
  const running = source === null ? null : source.workerRunning
  const succeeded = source === null ? null : source.workerSucceeded
  const failed = source === null ? null : source.workerFailed
  const timeout = source === null ? null : source.workerTimeout
  const killed = source === null ? null : source.workerKilled
  const parts = []
  if (succeeded !== null) parts.push(t("observe.0-succeeded", [countText(succeeded)]))
  if (failed !== null) parts.push(t("observe.failed-0", [countText(failed)]))
  if (timeout !== null) parts.push(t("observe.timed-out-0", [countText(timeout)]))
  if (killed !== null && killed > 0) parts.push(t("observe.other-terminations-0", [countText(killed)]))
  if (running !== null) parts.push(t("focus.running-0", [countText(running)]))
  const emptyText = range.key === "today" ? t("observe.no-dispatches-today") : t("observe.no-dispatches-in-range")
  const workerNote = total === 0 ? emptyText : parts.length === 0 ? DASH : parts.join(" · ")
  fill(node, [
    statCard({
      label: t("observe.0-focus-resolved", [range.title]),
      value: countText(source === null ? null : source.focusDone),
      note: focusNote,
      emphasis: true,
    }),
    statCard({
      label: t("observe.0-worker-dispatches", [range.title]),
      value: countText(total),
      note: workerNote,
      emphasis: true,
    }),
    statCard({
      label: t("observe.0-focus-dispatches", [range.title]),
      value: countText(focusDispatched),
      note: t("observe.number-of-times-the-focus-agent-actually-sta"),
    }),
    statCard({
      label: t("observe.0-dispatched-workers", [range.title]),
      value: countText(workerDispatched),
      note: t("observe.counts-each-worker-dispatch-including-queued"),
    }),
  ])
}
