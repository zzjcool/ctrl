import { el } from "./web-utils.js"
import { markLoading, skeletonBox, skeletonLine } from "./skeleton.js"

const AGENT_SKELETON_ROWS = 5

function layoutOfWidth(width) {
  if (!Number.isFinite(width) || width <= 0) return "wide"
  if (width <= 640) return "narrow"
  if (width <= 980) return "compact"
  return "wide"
}

function measuredWidth(node) {
  if (node === null || node === undefined) return 0
  if (typeof node.getBoundingClientRect === "function") {
    const rect = node.getBoundingClientRect()
    if (rect !== null && rect !== undefined && rect.width > 0) return rect.width
  }
  const parent = node.parentElement
  if (parent && typeof parent.getBoundingClientRect === "function") {
    const rect = parent.getBoundingClientRect()
    if (rect !== null && rect !== undefined && rect.width > 0) return rect.width
  }
  return 0
}

function focusDetailLayout(host) {
  const width = measuredWidth(host)
  if (width > 0) return layoutOfWidth(width)
  const viewport = typeof window !== "undefined" && typeof window.innerWidth === "number" ? window.innerWidth : 0
  return layoutOfWidth(viewport)
}

function skeletonLines(className, widths) {
  const box = el("div", className || "skeleton-lines")
  const list = Array.isArray(widths) && widths.length > 0 ? widths : ["sk-100", "sk-72"]
  for (const width of list) box.appendChild(skeletonLine(width))
  return box
}

function skeletonFieldRow(options) {
  const spec = options !== null && typeof options === "object" ? options : {}
  const row = el(spec.rowTag || "div", spec.rowClass || "skeleton-field")
  const key = el(spec.keyTag || "span", spec.keyClass || "skeleton-field-key")
  key.appendChild(skeletonLine(spec.keyWidth || "sk-32"))
  const value = el(spec.valueTag || "span", spec.valueClass || "skeleton-field-value")
  value.appendChild(skeletonLine(spec.valueWidth || "sk-64"))
  row.append(key, value)
  if (typeof spec.subWidth === "string" && spec.subWidth !== "") {
    const sub = el(spec.subTag || "span", spec.subClass || "skeleton-field-sub")
    sub.appendChild(skeletonLine(spec.subWidth))
    row.append(sub)
  }
  return row
}

function skeletonFieldPairs(count, options) {
  const spec = options !== null && typeof options === "object" ? options : {}
  const total = typeof count === "number" && count > 0 ? count : 1
  const nodes = []
  for (let index = 0; index < total; index += 1) {
    const key = el(spec.keyTag || "dt", spec.keyClass || "focus-detail-key")
    key.appendChild(skeletonLine(spec.keyWidth || "sk-32"))
    const value = el(spec.valueTag || "dd", spec.valueClass || "focus-detail-value")
    value.appendChild(skeletonLine(spec.valueWidth || "sk-64"))
    nodes.push(key, value)
  }
  return nodes
}

function skeletonToolCard(options) {
  const spec = options !== null && typeof options === "object" ? options : {}
  const card = el("div", spec.className ? `tool focus-skeleton-tool is-skeleton ${spec.className}` : "tool focus-skeleton-tool is-skeleton")
  const head = el("div", "tool-head")
  const mark = el("span", "tool-mark focus-skeleton-tool-mark")
  mark.appendChild(skeletonLine())
  const title = el("span", "tool-title focus-skeleton-tool-title")
  title.appendChild(skeletonLine(spec.titleWidth || "sk-40"))
  const right = el("span", "tool-head-right focus-skeleton-tool-right")
  const dur = el("span", "tool-dur focus-skeleton-tool-dur")
  dur.appendChild(skeletonLine())
  const state = el("span", "tool-state focus-skeleton-tool-state")
  state.appendChild(skeletonLine())
  right.append(dur, state)
  head.append(mark, title, right)
  const body = el("div", "tool-body focus-skeleton-tool-body")
  for (let index = 0; index < 2; index += 1) {
    const label = el("span", "tool-row-label focus-skeleton-tool-label")
    label.appendChild(skeletonLine())
    const value = el("span", "tool-args-line focus-skeleton-tool-value")
    value.appendChild(skeletonLine(index === 0 ? "sk-100" : "sk-72"))
    body.append(label, value)
  }
  const foot = el("div", "tool-foot focus-skeleton-tool-foot")
  const meta = el("span", "tool-meta focus-skeleton-tool-meta")
  meta.appendChild(skeletonLine())
  const actions = el("span", "tool-actions focus-skeleton-tool-actions")
  for (let index = 0; index < 2; index += 1) {
    const action = el("span", "tool-act focus-skeleton-tool-act")
    action.appendChild(skeletonLine())
    actions.appendChild(action)
  }
  foot.append(meta, actions)
  card.append(head, body, foot)
  return card
}

function skeletonPanelTitle(width) {
  const title = el("span", "fd-panel-title focus-detail-skeleton-panel-title")
  title.appendChild(skeletonLine(width || "sk-32"))
  return title
}

function focusDetailTopSkeleton() {
  const bar = el("div", "focus-deck-top focus-detail-skeleton-top")
  const back = el("span", "fd-icon-btn focus-detail-skeleton-back")
  back.appendChild(skeletonLine())
  const id = el("span", "focus-deck-id focus-detail-skeleton-id")
  id.append(el("span", "focus-deck-id-mark", "/"))
  const idText = el("span", "focus-deck-id-text")
  idText.appendChild(skeletonLine("sk-72"))
  id.appendChild(idText)
  const tools = el("span", "focus-deck-tools")
  const copy = el("span", "c-btn fd-top-btn focus-detail-skeleton-btn focus-detail-skeleton-btn-copy")
  copy.appendChild(skeletonLine("sk-72"))
  const talk = el("span", "c-btn fd-top-btn focus-deck-talk-link focus-detail-skeleton-btn focus-detail-skeleton-btn-talk")
  talk.appendChild(skeletonLine("sk-72"))
  const fields = el("span", "c-btn fd-top-btn focus-deck-fields-open focus-detail-skeleton-btn focus-detail-skeleton-btn-fields")
  fields.appendChild(skeletonLine("sk-72"))
  const primary = el("span", "c-btn is-primary focus-deck-primary focus-detail-skeleton-btn focus-detail-skeleton-btn-primary")
  primary.appendChild(skeletonLine("sk-72"))
  tools.append(copy, talk, fields, primary)
  bar.append(back, id, tools)
  return bar
}

function focusDetailHeadmetaSkeleton() {
  const strip = el("div", "focus-deck-meta focus-detail-skeleton-meta")
  strip.appendChild(skeletonFieldRow({
    rowTag: "span",
    rowClass: "focus-deck-meta-item focus-detail-skeleton-meta-item",
    keyTag: "span",
    keyClass: "focus-deck-meta-key focus-detail-skeleton-meta-key",
    keyWidth: "sk-32",
    valueTag: "span",
    valueClass: "focus-deck-meta-value focus-detail-skeleton-meta-value",
    valueWidth: "sk-56",
  }))
  strip.appendChild(skeletonFieldRow({
    rowTag: "span",
    rowClass: "focus-deck-meta-item focus-detail-skeleton-meta-item",
    keyTag: "span",
    keyClass: "focus-deck-meta-key focus-detail-skeleton-meta-key",
    keyWidth: "sk-32",
    valueTag: "span",
    valueClass: "focus-deck-meta-value focus-detail-skeleton-meta-value",
    valueWidth: "sk-48",
  }))
  strip.appendChild(skeletonFieldRow({
    rowTag: "span",
    rowClass: "focus-deck-meta-item focus-detail-skeleton-meta-item",
    keyTag: "span",
    keyClass: "focus-deck-meta-key focus-detail-skeleton-meta-key",
    keyWidth: "sk-32",
    valueTag: "span",
    valueClass: "focus-deck-meta-value focus-detail-skeleton-meta-value",
    valueWidth: "sk-64",
  }))
  strip.appendChild(skeletonFieldRow({
    rowTag: "span",
    rowClass: "focus-deck-meta-item focus-detail-skeleton-meta-item",
    keyTag: "span",
    keyClass: "focus-deck-meta-key focus-detail-skeleton-meta-key",
    keyWidth: "sk-40",
    valueTag: "span",
    valueClass: "focus-deck-meta-value focus-detail-skeleton-meta-value",
    valueWidth: "sk-72",
  }))
  return strip
}

function focusDetailRibbonSkeleton() {
  const ribbon = el("div", "focus-ribbon focus-detail-skeleton-ribbon")
  const values = ["sk-72", "sk-64", "sk-72", "sk-56", "sk-48"]
  const subs = ["sk-48", "sk-48", "sk-72", "sk-48", "sk-48"]
  for (let index = 0; index < 5; index += 1) {
    const cell = el("div", "fd-ribbon-cell")
    const label = el("span", "fd-ribbon-label")
    label.appendChild(skeletonLine("sk-40"))
    const value = el("span", "fd-ribbon-value")
    value.appendChild(skeletonLine(values[index]))
    const sub = el("span", "fd-ribbon-sub")
    sub.appendChild(skeletonLine(subs[index]))
    cell.append(label, value, sub)
    ribbon.appendChild(cell)
  }
  return ribbon
}

function focusDetailSignalsSkeleton() {
  const panel = el("section", "fd-panel fd-signals-panel")
  panel.appendChild(skeletonPanelTitle("sk-32"))
  const list = el("div", "fd-signal-list")
  const rows = [
    ["sk-24", "sk-56"],
    ["sk-24", "sk-40"],
    ["sk-32", "sk-48"],
    ["sk-24", "sk-64"],
    ["sk-32", "sk-48"],
    ["sk-24", "sk-72"],
  ]
  for (const row of rows) {
    list.appendChild(skeletonFieldRow({
      rowClass: "fd-signal-row focus-detail-skeleton-signal",
      keyClass: "fd-signal-key focus-detail-skeleton-signal-key",
      keyWidth: row[0],
      valueClass: "fd-signal-value focus-detail-skeleton-signal-value",
      valueWidth: row[1],
    }))
  }
  panel.appendChild(list)
  return panel
}

function focusDetailWorkersSkeleton() {
  const panel = el("div", "fd-panel fd-workers-slot")
  panel.appendChild(skeletonPanelTitle("sk-32"))
  const rows = el("div", "focus-worker-rows focus-detail-skeleton-workers")
  for (let index = 0; index < 2; index += 1) {
    const item = el("div", "focus-worker-item")
    const row = el("span", "focus-worker-row focus-detail-skeleton-worker")
    const dot = el("span", "worker-dot focus-detail-skeleton-dot")
    const id = el("span", "focus-worker-id focus-detail-skeleton-worker-id")
    id.appendChild(skeletonLine())
    const state = el("span", "focus-worker-state focus-detail-skeleton-worker-state")
    state.appendChild(skeletonLine())
    const task = el("span", "focus-worker-task focus-detail-skeleton-worker-task")
    task.appendChild(skeletonLine())
    row.append(dot, id, state, task)
    item.appendChild(row)
    rows.appendChild(item)
  }
  panel.appendChild(rows)
  return panel
}

function focusDetailTabsSkeleton() {
  const bar = el("div", "focus-deck-tabs focus-detail-skeleton-tabs")
  const tabs = [
    { name: "deliver", width: "sk-48", count: false },
    { name: "evidence", width: "sk-48", count: true },
    { name: "talk", width: "sk-40", count: true },
    { name: "run", width: "sk-32", count: true },
  ]
  for (let index = 0; index < tabs.length; index += 1) {
    const spec = tabs[index]
    const tab = el("span", "focus-deck-tab focus-detail-skeleton-tab")
    tab.dataset.tab = spec.name
    tab.setAttribute("aria-selected", index === 0 ? "true" : "false")
    const label = el("span", "focus-deck-tab-label")
    label.appendChild(skeletonLine(spec.width))
    tab.appendChild(label)
    if (spec.count) {
      const count = el("span", "focus-deck-tab-count focus-detail-skeleton-tab-count")
      count.appendChild(skeletonLine())
      tab.appendChild(count)
    }
    bar.appendChild(tab)
  }
  return bar
}

function focusDetailDeliverableSectionSkeleton() {
  const section = el("section", "focus-detail-section focus-detail-section-skeleton")
  section.dataset.section = "deliverable"
  section.dataset.tabs = "deliver"
  const heading = el("h2", "focus-detail-heading")
  heading.appendChild(skeletonLine("sk-32"))
  const prose = skeletonLines("focus-detail-deliverable focus-detail-skeleton-prose", ["sk-100", "sk-88", "sk-64"])
  section.append(heading, prose)
  const copy = el("span", "fd-copy fd-section-copy focus-detail-skeleton-copy")
  copy.appendChild(skeletonLine())
  section.appendChild(copy)
  return section
}

function focusDetailProgressSectionSkeleton() {
  const section = el("section", "focus-detail-section focus-detail-section-skeleton")
  section.dataset.section = "progress"
  section.dataset.tabs = "deliver evidence talk run"
  const heading = el("h2", "focus-detail-heading")
  heading.appendChild(skeletonLine("sk-24"))
  const box = el("div", "focus-detail-progress focus-detail-skeleton-progress")
  const line = el("div", "focus-detail-progress-line")
  const dot = el("span", "focus-detail-dot")
  const word = el("span", "focus-detail-progress-word focus-detail-skeleton-inline")
  word.appendChild(skeletonLine())
  const stat = el("span", "focus-detail-progress-stat focus-detail-skeleton-inline focus-detail-skeleton-inline-wide")
  stat.appendChild(skeletonLine())
  line.append(dot, word, stat)
  box.appendChild(line)
  const stagesBox = el("div", "focus-detail-stages")
  const stage = el("div", "focus-stage focus-detail-skeleton-stage")
  const stages = el("div", "focus-stages focus-detail-skeleton-stages")
  for (let index = 0; index < 4; index += 1) {
    const seg = el("span", index < 2 ? "focus-stage-seg focus-detail-skeleton-seg is-on" : "focus-stage-seg focus-detail-skeleton-seg")
    const track = el("span", "focus-seg-track")
    track.appendChild(skeletonLine())
    const label = el("span", "focus-seg-label focus-detail-skeleton-seg-label")
    label.appendChild(skeletonLine())
    seg.append(track, label)
    stages.appendChild(seg)
  }
  stage.appendChild(stages)
  const status = el("div", "focus-detail-stage-status")
  const summary = el("span", "focus-stage-summary focus-detail-skeleton-inline")
  summary.appendChild(skeletonLine())
  status.appendChild(summary)
  stagesBox.append(stage, status)
  box.appendChild(stagesBox)
  section.append(heading, box)
  return section
}

function focusDetailEvidenceSectionSkeleton() {
  const section = el("section", "focus-detail-section focus-detail-section-skeleton")
  section.dataset.section = "evidence"
  section.dataset.tabs = "deliver evidence"
  const heading = el("h2", "focus-detail-heading")
  heading.appendChild(skeletonLine("sk-24"))
  const list = el("div", "focus-detail-list focus-detail-skeleton-list")
  for (let index = 0; index < 2; index += 1) {
    const row = el("div", "focus-detail-evidence focus-detail-skeleton-list-row")
    row.appendChild(skeletonLines("focus-detail-skeleton-list-lines", index === 0 ? ["sk-100", "sk-64"] : ["sk-80"]))
    list.appendChild(row)
  }
  section.append(heading, list)
  return section
}

function focusDetailSectionsSkeleton() {
  const list = el("div", "focus-detail-sections focus-detail-sections-skeleton")
  list.append(focusDetailDeliverableSectionSkeleton(), focusDetailProgressSectionSkeleton(), focusDetailEvidenceSectionSkeleton())
  return list
}

function focusDetailTelemetrySkeleton() {
  const panel = el("section", "fd-panel fd-telemetry")
  panel.appendChild(skeletonPanelTitle("sk-24"))
  const stats = el("div", "fd-stats")
  for (let index = 0; index < 6; index += 1) {
    const tile = el("div", "fd-stat")
    const label = el("span", "fd-stat-label")
    label.appendChild(skeletonLine(index % 2 === 0 ? "sk-80" : "sk-64"))
    const value = el("span", "fd-stat-value")
    value.appendChild(skeletonLine(index % 3 === 0 ? "sk-56" : "sk-40"))
    tile.append(label, value)
    stats.appendChild(tile)
  }
  panel.appendChild(stats)
  const model = el("div", "fd-model-line")
  model.appendChild(skeletonLine("sk-64"))
  panel.appendChild(model)
  return panel
}

function focusDetailControlsSkeleton() {
  const panel = el("section", "fd-panel fd-controls focus-detail-skeleton-controls")
  panel.appendChild(skeletonPanelTitle("sk-24"))
  const actions = el("div", "focus-detail-skeleton-actions")
  for (let index = 0; index < 2; index += 1) {
    const action = el("span", "focus-detail-skeleton-action")
    action.appendChild(skeletonLine())
    actions.appendChild(action)
  }
  panel.appendChild(actions)
  return panel
}

function focusDetailReceiptSkeleton() {
  const panel = el("section", "fd-panel fd-receipt")
  panel.appendChild(skeletonPanelTitle("sk-24"))
  const line = el("div", "fd-receipt-line")
  const dot = el("span", "fd-receipt-dot")
  const label = el("span", "focus-detail-skeleton-receipt-line")
  label.appendChild(skeletonLine("sk-48"))
  line.append(dot, label)
  const time = el("p", "fd-receipt-time")
  time.appendChild(skeletonLine("sk-32"))
  panel.append(line, time)
  return panel
}

function focusDetailDeckSkeleton() {
  const deck = el("div", "focus-deck focus-detail-skeleton-deck")
  const left = el("aside", "focus-deck-left")
  left.append(focusDetailSignalsSkeleton(), focusDetailWorkersSkeleton())
  const main = el("main", "focus-deck-main")
  const panels = el("div", "focus-deck-panels")
  panels.appendChild(focusDetailSectionsSkeleton())
  main.append(focusDetailTabsSkeleton(), panels)
  const right = el("aside", "focus-deck-right")
  right.append(focusDetailTelemetrySkeleton(), focusDetailControlsSkeleton(), focusDetailReceiptSkeleton())
  deck.append(left, main, right)
  return deck
}

function focusDetailBottomSkeleton() {
  const bar = el("div", "focus-deck-bottombar focus-detail-skeleton-bottom")
  const id = el("span", "fd-bottom-id focus-detail-skeleton-bottom-id")
  id.append(el("span", "focus-deck-id-mark", "/"))
  const idText = el("span", "focus-deck-id-text")
  idText.appendChild(skeletonLine("sk-72"))
  id.appendChild(idText)
  const fields = el("span", "c-btn fd-top-btn focus-deck-fields-open focus-detail-skeleton-btn focus-detail-skeleton-btn-fields")
  fields.appendChild(skeletonLine("sk-72"))
  const primary = el("span", "c-btn is-primary focus-deck-primary focus-detail-skeleton-btn focus-detail-skeleton-btn-primary")
  primary.appendChild(skeletonLine("sk-72"))
  bar.append(id, fields, primary)
  return bar
}

function paintFocusDetailSkeleton() {
  const doc = typeof document === "undefined" ? null : document
  if (doc === null) return false
  const host = doc.getElementById("focus-detail")
  if (host === null) return false
  const byId = (id) => doc.getElementById(id)
  const top = byId("focus-deck-top")
  if (top !== null) top.replaceChildren(focusDetailTopSkeleton())
  const badge = byId("focus-detail-badge")
  if (badge !== null) {
    badge.replaceChildren()
    badge.textContent = ""
    badge.dataset.state = "loading"
    badge.dataset.chip = ""
    badge.classList.add("is-skeleton")
  }
  const agent = byId("focus-detail-agent")
  if (agent !== null) {
    const role = el("span", "focus-detail-role focus-detail-skeleton-role")
    role.appendChild(skeletonLine())
    const link = el("span", "focus-detail-agent-link focus-detail-skeleton-link")
    link.appendChild(skeletonLine())
    agent.replaceChildren(role, link)
  }
  const title = byId("focus-detail-title")
  if (title !== null) {
    title.hidden = false
    title.classList.add("focus-detail-skeleton-title")
    title.replaceChildren(skeletonLine("sk-72"), skeletonLine("sk-48"))
  }
  const headmeta = byId("focus-deck-headmeta")
  if (headmeta !== null) headmeta.replaceChildren(focusDetailHeadmetaSkeleton())
  const text = byId("focus-detail-text")
  if (text !== null) {
    text.hidden = false
    text.replaceChildren(skeletonLines("focus-detail-skeleton-summary", ["sk-100", "sk-88", "sk-56"]))
  }
  const ribbon = byId("focus-deck-ribbon")
  if (ribbon !== null) ribbon.replaceChildren(focusDetailRibbonSkeleton())
  const body = byId("focus-detail-body")
  if (body !== null) body.replaceChildren(focusDetailDeckSkeleton())
  const bottom = byId("focus-deck-bottom")
  if (bottom !== null) bottom.replaceChildren(focusDetailBottomSkeleton())
  const note = byId("focus-detail-note")
  if (note !== null) {
    note.hidden = true
    note.replaceChildren()
    note.textContent = ""
  }
  if (host.dataset) {
    host.dataset.tab = "deliver"
    host.dataset.layout = focusDetailLayout(host)
  }
  markLoading(host, "正在读取 focus")
  return true
}

function agentSkeletonRow(index) {
  const tool = index % 2 === 1
  const row = el("div", tool ? "row row-tool focus-agent-row is-skeleton" : "row row-agent focus-agent-row is-skeleton")
  const body = el("div", "row-body")
  if (tool) {
    body.appendChild(skeletonToolCard({ className: "focus-agent-skeleton-tool" }))
  } else {
    const meta = el("p", "focus-agent-meta")
    meta.appendChild(skeletonLine())
    const widths = index === 0 ? ["sk-100", "sk-72"] : index === 2 ? ["sk-88", "sk-64"] : ["sk-100", "sk-56"]
    body.append(meta, skeletonLines("skeleton-lines focus-agent-skeleton-lines", widths))
  }
  const time = el("div", "row-time")
  time.appendChild(skeletonLine())
  row.append(body, time)
  return row
}

function agentSkeletonRows() {
  const rows = []
  for (let index = 0; index < AGENT_SKELETON_ROWS; index += 1) rows.push(agentSkeletonRow(index))
  return rows
}

function paintFocusAgentSkeleton() {
  const doc = typeof document === "undefined" ? null : document
  if (doc === null) return false
  const host = doc.getElementById("focus-agent")
  if (host === null) return false
  const byId = (id) => doc.getElementById(id)
  const title = byId("focus-agent-title")
  if (title !== null) {
    title.classList.add("is-skeleton")
    title.classList.add("focus-agent-skeleton-title")
    title.replaceChildren(skeletonLine("sk-64"))
  }
  const status = byId("focus-agent-status")
  if (status !== null) {
    status.classList.add("is-skeleton")
    status.classList.add("focus-agent-skeleton-status")
    status.replaceChildren(
      skeletonLine("focus-agent-skeleton-status-line"),
      skeletonLine("focus-agent-skeleton-status-line focus-agent-skeleton-status-line-short"),
    )
  }
  const rows = byId("focus-agent-rows")
  if (rows !== null) rows.replaceChildren(...agentSkeletonRows())
  const empty = byId("focus-agent-empty")
  if (empty !== null) empty.hidden = true
  const note = byId("focus-agent-note")
  if (note !== null) {
    note.hidden = true
    note.textContent = ""
  }
  markLoading(host, "正在读取对话")
  return true
}

function jobLogSkeleton() {
  const box = el("div", "job-log-skeleton focus-job-log-skeleton")
  box.appendChild(skeletonToolCard({ className: "focus-job-skeleton-tool" }))
  for (let index = 0; index < 2; index += 1) {
    const row = el("div", "row-body row-agent job-detail-entry focus-job-skeleton-row")
    row.appendChild(skeletonLines("skeleton-lines", index === 0 ? ["sk-100", "sk-72"] : ["sk-88"]))
    box.appendChild(row)
  }
  return box
}

function paintJobDetailSkeleton() {
  const doc = typeof document === "undefined" ? null : document
  if (doc === null) return false
  const host = doc.getElementById("job-detail")
  if (host === null) return false
  const byId = (id) => doc.getElementById(id)
  const badge = byId("job-detail-badge")
  if (badge !== null) {
    badge.replaceChildren()
    badge.textContent = ""
    badge.dataset.state = ""
    badge.dataset.chip = ""
    badge.classList.add("is-skeleton")
  }
  const task = byId("job-detail-task")
  if (task !== null) {
    task.replaceChildren()
    task.textContent = ""
    task.classList.remove("is-expanded")
    task.classList.add("is-skeleton")
    task.appendChild(skeletonBox(3, undefined, "job-task-skeleton"))
  }
  const taskMore = byId("job-detail-task-more")
  if (taskMore !== null) taskMore.hidden = true
  const meta = byId("job-detail-meta")
  if (meta !== null) {
    meta.replaceChildren(...skeletonFieldPairs(5, {
      keyTag: "dt",
      keyClass: "job-detail-key",
      valueTag: "dd",
      valueClass: "job-detail-value",
      keyWidth: "sk-100",
      valueWidth: "sk-100",
    }))
  }
  const lines = byId("job-detail-lines")
  if (lines !== null) lines.textContent = "日志"
  const hint = byId("job-detail-hint")
  if (hint !== null) hint.replaceChildren()
  const log = byId("job-detail-log")
  if (log !== null) log.replaceChildren(jobLogSkeleton())
  const continueBox = byId("job-detail-continue")
  if (continueBox !== null) continueBox.hidden = true
  const continueNote = byId("job-detail-continue-note")
  if (continueNote !== null) {
    continueNote.hidden = true
    continueNote.textContent = ""
  }
  const continueInput = byId("job-detail-continue-input")
  if (continueInput !== null) continueInput.value = ""
  markLoading(host, "正在读取任务")
  return true
}

export {
  AGENT_SKELETON_ROWS,
  skeletonLines,
  skeletonFieldRow,
  skeletonFieldPairs,
  skeletonToolCard,
  agentSkeletonRow,
  agentSkeletonRows,
  paintFocusDetailSkeleton,
  paintFocusAgentSkeleton,
  paintJobDetailSkeleton,
}
