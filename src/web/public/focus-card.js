import { el, oneLine } from "./web-utils.js"
import { toDate, timeLabel, absoluteTime } from "./time-format.js"
import { createChip } from "./chip.js"
import { paintMarkdownInline } from "./markdown.js"

const FOCUS_STATE_LABEL = { open: "待做", doing: "在跑", blocked: "等你", review: "待复核", done: "已完成", dropped: "已放弃" }

function focusCardText(item) {
  const title = typeof item.title === "string" ? item.title.trim() : ""
  const lines = String(item.text ?? "").split("\n").map((part) => part.trim())
  const heading = title !== "" ? title : lines.find((part) => part !== "") || ""
  const notice = typeof item.noticeSummary === "string" ? String(item.noticeSummary).replace(/\s+/gu, " ").trim() : ""
  if (notice !== "") return { heading, summary: notice }
  const kept = []
  for (const line of lines) {
    if (line === "" || line.startsWith("#")) continue
    if (/[：:]$/u.test(line) && line.length <= 12) continue
    if (heading !== "" && (line === heading || (heading.endsWith("…") && line.startsWith(heading.slice(0, -1))))) continue
    kept.push(line)
  }
  return { heading, summary: kept.join("\n") }
}

function focusCardChipEl(item) {
  const running = item.state === "doing"
  const label = FOCUS_STATE_LABEL[item.state] || item.state
  const doc = typeof document === "undefined" ? null : document
  return createChip({
    label,
    state: item.state,
    className: running ? "focus-state is-running" : "focus-state",
    title: running ? "doing · 在跑" : `${item.state} · ${label}`,
    doc,
  })
}

function focusCardBandEl(item) {
  const band = el("div", "focus-band")
  const at = toDate(item.updatedAt)
  const stamp = el("time", "focus-time", at === null ? "" : timeLabel(at))
  if (at !== null) stamp.title = absoluteTime(item.updatedAt)
  band.append(stamp)
  const link = el("a", "focus-agent-link", "对话")
  link.href = `#/focus/${encodeURIComponent(item.id)}/agent`
  link.dataset.focusId = String(item.id)
  link.title = "和这个 focus 的 agent 对话"
  band.append(link)
  const open = el("button", "focus-detail-open", "详情")
  open.type = "button"
  open.title = "点开看详情"
  band.append(open)
  return band
}

function focusCardEl(item, depth, notes, rerender) {
  const level = Number.isFinite(depth) && depth > 0 ? Math.trunc(depth) : 1
  const finishedLabel = item.state === "done" ? "已完成" : item.state === "dropped" ? "已放弃" : ""
  const finished = finishedLabel !== ""
  const classes = level > 1 ? "focus-item is-chain-child" : "focus-item"
  const row = el("li", finished ? `${classes} is-finished` : classes)
  row.dataset.id = item.id
  row.dataset.state = item.state
  row.dataset.chainDepth = String(level)
  row.dataset.card = "large"
  row.tabIndex = 0
  row.title = finished ? `${finishedLabel} · 点开看详情` : "点开看详情"
  if (finished) row.setAttribute("aria-label", `${item.text}（${finishedLabel}）`)
  const text = focusCardText(item)
  const head = el("div", "focus-head")
  const name = paintMarkdownInline(el("span", "focus-title", text.heading), text.heading)
  name.title = text.heading
  head.append(name, focusCardChipEl(item))
  row.append(head)
  if (text.summary !== "") {
    const summary = paintMarkdownInline(el("span", "focus-text", text.summary), text.summary)
    summary.title = text.summary
    row.append(summary)
  }
  const extras = typeof notes === "function" ? notes(item, rerender) : []
  for (const node of extras) row.appendChild(node)
  row.append(focusCardBandEl(item))
  return row
}

function answeredRowEl(item) {
  const row = el("li", "focus-item focus-answered-row")
  row.dataset.id = item.id
  row.dataset.questionId = item.id
  if (item.focusId !== "") row.dataset.focusId = item.focusId
  row.dataset.state = item.status
  row.dataset.card = "large"
  row.tabIndex = 0
  row.title = "已回答 · 点开看详情"
  row.setAttribute("aria-label", `${oneLine(item.text)}（已回答）`)
  const head = el("div", "focus-head")
  const ask = el("span", "focus-title focus-answered-ask")
  paintMarkdownInline(ask, oneLine(item.title === "" ? item.text : item.title))
  const chip = createChip({ label: "已回答", state: "answered", tone: "ok", className: "focus-state", title: "answered", doc: typeof document === "undefined" ? null : document })
  head.append(ask, chip)
  row.append(head)
  const reply = el("span", "focus-text focus-answered-reply")
  paintMarkdownInline(reply, oneLine(item.answer === "" ? "（没有回答内容）" : item.answer))
  row.append(reply)
  const band = el("div", "focus-band")
  const at = toDate(item.at)
  const stamp = el("time", "focus-answered-time", at === null ? "" : timeLabel(at))
  if (at !== null) stamp.title = absoluteTime(item.at)
  band.append(stamp)
  const open = el("button", "focus-detail-open", "详情")
  open.type = "button"
  open.title = "点开看详情"
  band.append(open)
  row.append(band)
  return row
}

export { FOCUS_STATE_LABEL, focusCardText, focusCardChipEl, focusCardBandEl, focusCardEl, answeredRowEl }
