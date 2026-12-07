import { els } from "./store.js"
import { el } from "./web-utils.js"
import { DASH, agoText, countText, ratioText, stampText, tokenText } from "./format.js"

const COMPACTION_STOPS = {
  "batch-empty": "批已空",
  "no-progress": "无进展",
  "round-cap": "轮次上限",
  budget: "预算",
  failed: "失败",
  aborted: "被中止",
  running: "运行中",
}

function fill(node, rows) {
  if (!node) return
  node.replaceChildren(...rows)
}

export function sayLine(pairs) {
  const line = el("p", "observe-say")
  for (const [index, pair] of pairs.entries()) {
    const item = el("span")
    if (index > 0) item.append(el("i", null, "·"))
    item.append(el("span", null, pair.label), el("b", null, pair.value))
    line.append(item)
  }
  return line
}

function memoryParts(memory) {
  if (memory === null) return []
  return [
    sayLine([
      { label: "记忆", value: countText(memory.memories) },
      { label: "未整理", value: countText(memory.raw) },
      { label: "关联边", value: countText(memory.edges) },
      { label: "摘要", value: countText(memory.summaries) },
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
    { label: "上次压缩", value: `${stopped} · ${when}` },
    { label: "连续失败", value: countText(compaction.failures) },
    { label: "需要处理", value: compaction.needsAttention ? "是" : "否" },
    { label: "待批提案", value: countText(compaction.pendingProposals) },
  ]
  if (compaction.running === true) {
    const pid = compaction.claim === null || compaction.claim.pid === null ? DASH : String(compaction.claim.pid)
    pairs.push({ label: "进行中", value: `pid ${pid}` })
  }
  if (compaction.retryAfter !== null) pairs.push({ label: "退避到", value: stampText(compaction.retryAfter) })
  return [sayLine(pairs)]
}

function metricParts(metrics) {
  if (metrics === null || metrics === undefined) return []
  const raw = metrics.raw
  const live = metrics.live
  const oldest = raw.count === 0 ? DASH : agoText(raw.oldestAt)
  const ratio = metrics.ratio
  const rejected = metrics.rejected
  const rollbacks = metrics.rollbacks
  const lines = [
    sayLine([
      { label: "raw 积压", value: `${countText(raw.count)} 条 · ${countText(raw.chars)} 字 · 最老 ${oldest}` },
      { label: "live", value: `${countText(live.count)} 条 · ${countText(live.chars)} 字` },
    ]),
    sayLine([
      { label: "压缩比", value: ratio.value === null ? DASH : ratioText(ratio.value) },
      { label: "分子 live 字符", value: countText(ratio.numerator) },
      { label: "分母 raw+live 字符", value: countText(ratio.denominator) },
    ]),
    sayLine([
      { label: "幻觉 id", value: countText(rejected.inventedIds) },
      { label: "可见集/锚点拒绝", value: `${countText(rejected.visibility)} / ${countText(rejected.anchors)} op` },
      { label: "回滚", value: `${countText(rollbacks.total)}（人工 ${countText(rollbacks.human)} · agent ${countText(rollbacks.agent)}）` },
    ]),
  ]
  const totals = metrics.runs.totals
  const last = metrics.runs.recent.length === 0 ? null : metrics.runs.recent[0]
  lines.push(
    last === null
      ? sayLine([{ label: "最近一轮", value: "还没有跑过压缩" }])
      : sayLine([
          { label: "最近一轮", value: `${COMPACTION_STOPS[last.stopped] ?? last.stopped} · 回合 ${countText(last.rounds)}` },
          { label: "接受/拒绝", value: `${countText(last.opsAccepted)} / ${countText(last.opsRejected)}` },
          { label: "消化", value: countText(last.digested) },
          { label: "token 进/出", value: `${tokenText(last.tokensIn)} / ${tokenText(last.tokensOut)}` },
          { label: "字符 进/出", value: `${countText(last.charsIn)} / ${countText(last.charsOut)}` },
        ]),
  )
  lines.push(
    sayLine([
      { label: "合计轮次", value: countText(totals.runs) },
      { label: "回合", value: countText(totals.rounds) },
      { label: "接受/拒绝", value: `${countText(totals.opsAccepted)} / ${countText(totals.opsRejected)}` },
      { label: "消化", value: countText(totals.digested) },
      { label: "幻觉 id", value: countText(totals.hallucinated) },
      { label: "token 进/出", value: `${tokenText(totals.tokensIn)} / ${tokenText(totals.tokensOut)}` },
    ]),
  )
  return lines
}

export function renderMemory(memory) {
  fill(els.observeRing, memory === null ? [] : memoryParts(memory))
}
