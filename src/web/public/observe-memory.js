import { t, onLocaleChange } from "./i18n.js"
import { els } from "./store.js"
import { el, fill } from "./web-utils.js"
import { DASH, agoText, countText, ratioText, stampText, tokenText } from "./format.js"

let COMPACTION_STOPS = {
  "batch-empty": t("observe.batch-empty"),
  "no-progress": t("observe.no-progress"),
  "round-cap": t("observe.round-limit"),
  budget: t("observe.budget"),
  failed: t("tools.failed"),
  aborted: t("observe.aborted"),
  running: t("tools.running"),
}
onLocaleChange(() => { COMPACTION_STOPS = {
  "batch-empty": t("observe.batch-empty"),
  "no-progress": t("observe.no-progress"),
  "round-cap": t("observe.round-limit"),
  budget: t("observe.budget"),
  failed: t("tools.failed"),
  aborted: t("observe.aborted"),
  running: t("tools.running"),
} })

export function sayLine(pairs) {
  const line = el("p", "observe-say")
  for (const [index, pair] of pairs.entries()) {
    const item = el("span")
    if (index > 0) item.append(el("i", null, "·"))
    item.append(el("span", null, pair.label), el("b", null, pair.value))
    if (pair.title !== undefined) item.title = pair.title
    line.append(item)
  }
  return line
}

function memoryParts(memory) {
  if (memory === null) return []
  return [
    sayLine([
      { label: t("observe.memory-2"), value: countText(memory.memories) },
      { label: t("memory.raw"), value: countText(memory.raw) },
      { label: t("observe.edges"), value: countText(memory.edges) },
      { label: t("observe.summaries"), value: countText(memory.summaries) },
    ]),
    ...compactionParts(memory),
    ...metricParts(memory.metrics),
  ]
}

function compactionParts(memory) {
  const compaction = memory.compaction
  if (compaction === null || compaction === undefined) return []
  const last = compaction.last
  const stopped = last === null ? DASH : COMPACTION_STOPS[last.stopped] ?? last.stopped
  const when = last === null ? DASH : agoText(last.startedAt)
  const pairs = [
    { label: t("observe.last-compaction"), value: `${stopped} · ${when}` },
    { label: t("observe.consecutive-failures"), value: countText(compaction.failures) },
    { label: t("observe.needs-attention"), value: compaction.needsAttention ? t("observe.yes") : t("observe.no") },
  ]
  if (compaction.running === true) {
    const pid = compaction.claim === null || compaction.claim.pid === null ? DASH : String(compaction.claim.pid)
    pairs.push({ label: t("focus.in-progress"), value: `pid ${pid}` })
  }
  if (compaction.retryAfter !== null) pairs.push({ label: t("observe.backoff-until"), value: stampText(compaction.retryAfter) })
  return [sayLine(pairs)]
}

function rejectParts(rejected, rollbacks) {
  const codes = ["visibility", "anchors", "evidence", "protected", "other"].map((name) => countText(rejected[name]))
  return sayLine([
    { label: t("observe.rejected-ops-visible-set-anchor-evidence-pro"), value: codes.join(" / ") },
    { label: t("observe.hallucinated-ids"), value: t("observe.0-1-ops", [countText(rejected.inventedIds), countText(rejected.invented)]) },
    { label: t("memory.roll-back"), value: t("observe.0-manual-1-agent-2-other-3", [countText(rollbacks.total), countText(rollbacks.human), countText(rollbacks.agent), countText(rollbacks.other)]) },
  ])
}

function runParts(runs) {
  const totals = runs.totals
  const last = runs.recent.length === 0 ? null : runs.recent[0]
  const newest =
    last === null
      ? sayLine([{ label: t("observe.latest-round"), value: t("observe.no-compaction-has-run-yet") }])
      : sayLine([
          { label: t("observe.latest-round"), value: t("observe.0-round-1", [COMPACTION_STOPS[last.stopped] ?? last.stopped, countText(last.rounds)]) },
          { label: t("observe.accepted-rejected"), value: `${countText(last.opsAccepted)} / ${countText(last.opsRejected)}` },
          { label: t("observe.digested"), value: countText(last.digested) },
          { label: t("observe.token-in-out"), value: `${tokenText(last.tokensIn)} / ${tokenText(last.tokensOut)}` },
          { label: t("observe.characters-in-out"), value: `${countText(last.charsIn)} / ${countText(last.charsOut)}` },
        ])
  const totalsLine = sayLine([
    { label: t("observe.total-rounds"), value: countText(totals.runs) },
    { label: t("charts.turn"), value: countText(totals.rounds) },
    { label: t("observe.accepted-rejected"), value: `${countText(totals.opsAccepted)} / ${countText(totals.opsRejected)}` },
    { label: t("observe.digested"), value: countText(totals.digested) },
    { label: t("observe.hallucinated-ids"), value: countText(totals.hallucinated) },
    { label: t("observe.token-in-out"), value: `${tokenText(totals.tokensIn)} / ${tokenText(totals.tokensOut)}` },
  ])
  return [newest, totalsLine]
}

function windowParts(metrics) {
  const window = metrics.window
  return sayLine([
    {
      label: t("observe.metric-window"),
      value: t("observe.within-the-last-0-operations-last-1-compacti", [countText(window.memoryOps), countText(window.compactionRuns)]),
      title: t("observe.older-records-have-been-trimmed-metrics-only"),
    },
    { label: t("observe.trimmed"), value: t("observe.0-older-operations-excluded", [countText(window.opsTrimmed)]) },
    { label: t("observe.compaction-history"), value: t("observe.0-rounds-details-show-the-latest-round", [countText(metrics.runs.count)]) },
  ])
}

function metricParts(metrics) {
  if (metrics === null || metrics === undefined) return []
  const raw = metrics.raw
  const live = metrics.live
  const oldest = raw.count === 0 ? DASH : agoText(raw.oldestAt)
  const ratio = metrics.ratio
  return [
    sayLine([
      { label: t("observe.raw-backlog"), value: t("observe.0-items-1-chars-oldest-2", [countText(raw.count), countText(raw.chars), oldest]) },
      { label: "live", value: t("observe.0-items-1-chars", [countText(live.count), countText(live.chars)]) },
    ]),
    sayLine([
      { label: t("observe.compression-ratio"), value: ratio.value === null ? DASH : ratioText(ratio.value), title: ratio.definition },
      { label: t("observe.numerator-live-chars"), value: countText(ratio.numerator) },
      { label: t("observe.denominator-raw-live-characters"), value: countText(ratio.denominator) },
    ]),
    rejectParts(metrics.rejected, metrics.rollbacks),
    ...runParts(metrics.runs),
    windowParts(metrics),
  ]
}

export function renderMemory(memory) {
  fill(els.observeRing, memory === null ? [] : memoryParts(memory))
}
