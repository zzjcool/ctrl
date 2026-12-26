import { el } from "./web-utils.js"
import { toast } from "./api.js"
import { absoluteTime, formatDuration, timeAgo, timeLabel, toDate } from "./time-format.js"
import { actorStatusWord, formatTokenCount } from "./focus-agent.js"
import { focusStageInfo } from "./focus-stage.js"
import { focusStatusLabel } from "./focus-status.js"
import { iconMarkup } from "./icons.js"
import { renderProse } from "./prose.js"
import { buildFieldsPanel, CANONICAL_FIELD_KEYS, fieldRows } from "./focus-deck-fields.js"
import { focusMachineMetaRows } from "./focus-machine.js"

const DECK_TABS = ["deliver", "evidence", "talk", "run"]
const TAB_LABELS = { deliver: "交付", evidence: "证据", talk: "对话", run: "运行" }
const SENDER_LABEL = { human: "用户", main: "主代理", subagent: "子代理", system: "系统" }

let activeTab = "deliver"
const focusTabs = new Map()
let activeDrawer = null
let activeFieldsButton = null
let drawerReturnFocus = null
let layoutObserver = null
let drawerTrap = null
let drawerTrapTarget = null

function shortFocusId(id) {
  const value = String(id ?? "")
  return value.length > 12 ? value.slice(0, 12) : value
}

function copyFallback(text) {
  if (typeof document === "undefined" || !document.body) return false
  const area = document.createElement("textarea")
  area.value = text
  area.setAttribute("readonly", "")
  area.className = "fd-copy-input"
  document.body.appendChild(area)
  area.select()
  let ok = false
  try {
    ok = typeof document.execCommand === "function" && document.execCommand("copy")
  } catch {
    ok = false
  }
  area.remove()
  return ok
}

export async function copyValue(text, label) {
  const value = String(text ?? "")
  if (value === "") return false
  let ok = false
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(value)
      ok = true
    }
  } catch {
    ok = false
  }
  if (!ok) ok = copyFallback(value)
  toast(ok ? `已复制${label ? ` ${label}` : ""}` : "复制失败")
  return ok
}

export function currentDeckTab() {
  return activeTab
}

export function resetDeckState() {
  activeTab = "deliver"
  closeDeckDrawer()
}

export function useDeckTab(id) {
  const key = String(id ?? "")
  activeTab = key !== "" && focusTabs.has(key) ? focusTabs.get(key) : "deliver"
  return activeTab
}

function layoutOf(width) {
  if (!Number.isFinite(width) || width <= 0) return "wide"
  if (width <= 640) return "narrow"
  if (width <= 980) return "compact"
  return "wide"
}

function applyLayout(root, width) {
  if (root === null || root === undefined || !root.dataset) return
  root.dataset.layout = layoutOf(width)
  root.dataset.tight = width > 0 && width <= 344 ? "true" : "false"
}

export function watchDeckLayout(root) {
  disposeDeckLayout()
  if (root === null || root === undefined) return
  const measured = typeof root.getBoundingClientRect === "function" ? root.getBoundingClientRect().width : 0
  const parent = root.parentElement && typeof root.parentElement.getBoundingClientRect === "function" ? root.parentElement.getBoundingClientRect().width : 0
  applyLayout(root, measured > 0 ? measured : parent)
  const host = typeof ResizeObserver === "function" ? ResizeObserver : null
  if (host === null) return
  layoutObserver = new host((entries) => {
    const entry = entries && entries[0]
    const width = entry && entry.contentRect ? entry.contentRect.width : 0
    applyLayout(root, width)
  })
  if (typeof layoutObserver.observe === "function") layoutObserver.observe(root)
}

export function disposeDeckLayout() {
  if (layoutObserver !== null && typeof layoutObserver.disconnect === "function") layoutObserver.disconnect()
  layoutObserver = null
}

export function applyDeckTab(root, deck, tab) {
  const next = DECK_TABS.includes(tab) ? tab : "deliver"
  activeTab = next
  const key = root !== null && root !== undefined && root.dataset ? String(root.dataset.focusId ?? "") : ""
  if (key !== "") focusTabs.set(key, next)
  if (root !== null && root !== undefined && root.dataset) root.dataset.tab = next
  if (deck !== null && deck !== undefined && deck.dataset) deck.dataset.tab = next
  if (root !== null && root !== undefined && typeof root.querySelectorAll === "function") {
    for (const button of Array.from(root.querySelectorAll(".focus-deck-tab"))) {
      const selected = button.dataset.tab === next
      button.setAttribute("aria-selected", selected ? "true" : "false")
      button.tabIndex = selected ? 0 : -1
    }
  }
}

function buildTopbar(data, opts) {
  const bar = el("div", "focus-deck-top")
  const fullId = String(data.id ?? "")
  const back = el("button", "c-btn is-quiet is-icon fd-icon-btn focus-deck-back")
  back.type = "button"
  back.setAttribute("aria-label", "返回列表")
  back.title = "返回列表"
  back.innerHTML = iconMarkup("chevron-left")
  back.addEventListener("click", () => {
    if (typeof opts.onBack === "function") opts.onBack()
  })
  const idButton = el("button", "c-btn is-quiet focus-deck-id")
  idButton.type = "button"
  idButton.title = `复制完整 focus id：${fullId}`
  idButton.setAttribute("aria-label", `复制 focus id ${fullId}`)
  idButton.dataset.copy = "id"
  const copyIcon = el("span", "focus-deck-id-icon")
  copyIcon.innerHTML = iconMarkup("copy")
  idButton.append(copyIcon, el("span", "focus-deck-id-text", shortFocusId(fullId)))
  idButton.addEventListener("click", () => void copyValue(fullId, "focus id"))
  const tools = el("div", "focus-deck-tools")
  const copy = el("button", "c-btn is-quiet fd-top-btn", "复制")
  copy.type = "button"
  copy.setAttribute("aria-label", "复制 focus id")
  copy.addEventListener("click", () => void copyValue(fullId, "focus id"))
  const talk = el("a", "c-btn is-quiet fd-top-btn focus-deck-talk-link", "对话")
  talk.href = `#/focus/${encodeURIComponent(fullId)}/agent`
  const fields = el("button", "c-btn is-quiet fd-top-btn focus-deck-fields-open")
  fields.type = "button"
  fields.setAttribute("aria-label", "打开全部字段")
  fields.setAttribute("aria-expanded", "false")
  fields.append(el("span", null, "全部字段"), el("span", "fd-top-count", String(CANONICAL_FIELD_KEYS.length)))
  fields.addEventListener("click", () => {
    if (typeof opts.onFields === "function") opts.onFields(fields)
  })
  tools.append(copy, talk, fields)
  if (opts.primary) tools.append(primaryButton(opts.primary))
  bar.append(back, idButton, tools)
  return bar
}

function primaryButton(primary) {
  const button = el("button", "c-btn is-primary focus-deck-primary", primary.label)
  button.type = "button"
  button.dataset.action = primary.action || "primary"
  button.addEventListener("click", () => {
    if (typeof primary.run === "function") primary.run()
  })
  return button
}

export function clockOf(value) {
  const date = toDate(value)
  return date === null ? String(value ?? "") : timeLabel(date)
}

export function buildHeadlineMeta(data) {
  const rows = []
  const source = typeof data.source === "string" ? data.source : ""
  if (source !== "") rows.push(["来源", source, `来源：${source}`])
  const updated = typeof data.updatedAt === "string" ? data.updatedAt : ""
  if (updated !== "") rows.push(["更新", timeAgo(updated) || clockOf(updated), absoluteTime(updated)])
  rows.push(...focusMachineMetaRows(data))
  const strip = el("div", "focus-deck-meta")
  for (const [key, value, title] of rows) {
    const item = el("span", "focus-deck-meta-item")
    item.append(el("span", "focus-deck-meta-key", key), el("span", "focus-deck-meta-value", value))
    if (title) item.title = title
    strip.append(item)
  }
  return strip
}

function ribbonCell(label, value, sub, title) {
  const cell = el("div", "fd-ribbon-cell")
  cell.append(el("span", "fd-ribbon-label", label), el("strong", "fd-ribbon-value", value))
  if (sub) cell.append(el("span", "fd-ribbon-sub", sub))
  if (title) cell.title = title
  return cell
}

function stageRibbon(data) {
  const info = focusStageInfo(data)
  if (info !== null) return { value: `${info.at + 1}/${info.names.length} · ${info.name}`, sub: `${info.percent}%`, title: info.names.join(" → ") }
  const names = Array.isArray(data.stages) ? data.stages : []
  if (names.length > 0) {
    const at = Math.max(0, names.indexOf(data.stageCurrent))
    return { value: `${at + 1}/${names.length} · ${names[at] || data.stageCurrent || "—"}`, sub: "", title: names.join(" → ") }
  }
  if (typeof data.stageCurrent === "string" && data.stageCurrent !== "") return { value: data.stageCurrent, sub: "", title: data.stageCurrent }
  return { value: "—", sub: "" }
}

function usageRibbon(data) {
  const usage = data.usage && typeof data.usage === "object" ? data.usage : {}
  const tokens = typeof usage.totalTokens === "number" ? usage.totalTokens : (Number(usage.promptTokens) || 0) + (Number(usage.completionTokens) || 0)
  const steps = typeof usage.steps === "number" ? `${usage.steps} 步` : typeof usage.calls === "number" ? `${usage.calls} 次` : "—"
  const sub = tokens > 0 ? `${formatTokenCount(tokens)} Token · ${formatDuration(usage.durationMs || 0) || "—"}` : formatDuration(usage.durationMs || 0) || "无遥测"
  return { value: steps, sub }
}

export function buildRibbon(data) {
  const ribbon = el("div", "focus-ribbon")
  const status = focusStatusLabel(data)
  const dirty = [data.unread === true ? "未读" : "", data.state === "blocked" ? "等你回答" : "", data.actorStatus === "running" ? actorStatusWord(data.actorStatus) : ""].filter((entry) => entry !== "")
  ribbon.append(ribbonCell("状态", status, dirty.join(" · ") || data.state || "—"))
  const stage = stageRibbon(data)
  ribbon.append(ribbonCell("阶段", stage.value, stage.sub, stage.title))
  const run = usageRibbon(data)
  ribbon.append(ribbonCell("运行", run.value, run.sub, "步骤=主 Focus actor 的 LLM 执行步数；调用=含 worker/compaction 的总 LLM 调用"))
  const updated = typeof data.updatedAt === "string" ? data.updatedAt : ""
  ribbon.append(ribbonCell("更新", updated === "" ? "—" : timeAgo(updated) || "—", updated === "" ? "" : absoluteTime(updated), updated === "" ? "" : `更新于 ${absoluteTime(updated)}`))
  const role = typeof data.roleName === "string" && data.roleName !== "" ? data.roleName : typeof data.roleId === "string" && data.roleId !== "" ? data.roleId : "—"
  ribbon.append(ribbonCell("角色", role, data.model || data.actorStatus || "", role))
  for (const cell of Array.from(ribbon.children)) cell.dataset.ribbon = cell.children[0] ? cell.children[0].textContent : ""
  return ribbon
}

function internalWhyLabel(text) {
  if (/^accept 里没有可机器执行的检查/u.test(text)) return "验收项还没配齐"
  if (/^验收里没有线上自证检查/u.test(text)) return "还缺一条线上验证"
  if (/^线上自证还没跑过/u.test(text)) return "还没跑线上验证"
  return text
}

function signalRows(data) {
  const rows = []
  const blockedRefs = Array.isArray(data.blockedBy) ? data.blockedBy.filter((ref) => ref && typeof ref === "object" && ref.met !== true) : []
  rows.push(["调度", data.ready === false ? "未就绪" : data.state === "done" || data.state === "dropped" ? "已结束" : "可派单"])
  if (blockedRefs.length > 0) rows.push(["阻塞", `${blockedRefs.length} 项未满足`])
  if (typeof data.why === "string" && data.why !== "") rows.push(["原因", internalWhyLabel(data.why)])
  const checks = Array.isArray(data.checks) ? data.checks : []
  if (checks.length > 0) rows.push(["验收", `${checks.length} 项`])
  const evidence = Array.isArray(data.evidence) ? data.evidence : []
  rows.push(["证据", `${evidence.length} 条`])
  rows.push(["部署", data.deployRequired === true ? "需要上线" : "不需要上线"])
  const jobs = Array.isArray(data.jobs) ? data.jobs : []
  const running = jobs.filter((job) => job && String(job.state ?? "") === "running").length
  if (jobs.length > 0) rows.push(["job", `${running} 在跑 · ${jobs.length} 总计`])
  if (typeof data.source === "string" && data.source !== "") rows.push(["来源", data.source])
  return rows
}

export function buildSignals(data) {
  const box = el("section", "fd-panel fd-signals-panel")
  box.append(el("h2", "fd-panel-title", "信号"))
  const list = el("dl", "fd-signal-list")
  for (const [key, value] of signalRows(data)) {
    const row = el("div", "fd-signal-row")
    row.append(el("dt", "fd-signal-key", key), el("dd", "fd-signal-value", value))
    list.append(row)
  }
  box.append(list)
  return box
}

function telemetryTile(label, value, title) {
  const tile = el("div", "fd-stat")
  tile.append(el("span", "fd-stat-label", label), el("strong", "fd-stat-value", value))
  if (title) tile.title = title
  return tile
}

function telemetryFold(title, rows) {
  const fold = el("details", "fd-fold")
  fold.append(el("summary", null, title))
  const list = el("div", "fd-fold-body fd-mini-rows")
  for (const [key, value] of rows) {
    const row = el("div", "fd-mini-row")
    row.append(el("span", "fd-mini-key", key), el("span", "fd-mini-value", value))
    list.append(row)
  }
  fold.append(list)
  return fold
}

export function buildTelemetry(data) {
  const box = el("section", "fd-panel fd-telemetry")
  box.append(el("h2", "fd-panel-title", "遥测"))
  const usage = data.usage && typeof data.usage === "object" ? data.usage : null
  if (usage === null) {
    box.append(el("p", "fd-empty", "暂无遥测数据"))
    return box
  }
  const tokens = typeof usage.totalTokens === "number" ? usage.totalTokens : (Number(usage.promptTokens) || 0) + (Number(usage.completionTokens) || 0)
  const grid = el("div", "fd-stats")
  grid.append(
    telemetryTile("步骤", String(usage.steps ?? 0), "主 Focus actor 的 LLM 执行步数（不含 worker/compaction）"),
    telemetryTile("调用", String(usage.calls ?? 0), "含主 actor、worker 与 compaction 的总 LLM 调用次数"),
    telemetryTile("Token", formatTokenCount(tokens), String(tokens)),
    telemetryTile("缓存", typeof usage.cacheRate === "number" ? `${Math.round(usage.cacheRate * 100)}%` : "0%"),
    telemetryTile("耗时", formatDuration(usage.durationMs || 0) || "—"),
    telemetryTile("平均", typeof usage.avgMs === "number" ? `${Math.round(usage.avgMs)}ms` : "—"),
  )
  box.append(grid)
  if (typeof data.model === "string" && data.model !== "") box.append(el("p", "fd-model-line", data.model))
  const models = Array.isArray(usage.models) ? usage.models : []
  if (models.length > 0) {
    box.append(telemetryFold(`按模型 · ${models.length}`, models.map((entry) => [
      String(entry.model ?? "—"),
      `${entry.calls ?? 0} 次 · ${formatTokenCount(entry.totalTokens ?? (Number(entry.promptTokens) || 0) + (Number(entry.completionTokens) || 0))} · 缓存 ${Math.round((Number(entry.cacheRate) || 0) * 100)}%`,
    ])))
  }
  const agents = Array.isArray(usage.byAgent) ? usage.byAgent : []
  if (agents.length > 0) {
    box.append(telemetryFold(`按 Agent · ${agents.length}`, agents.map((entry) => [
      String(entry.agentKind ?? "—"),
      `${entry.calls ?? 0} 次 · ${formatTokenCount(entry.totalTokens ?? (Number(entry.promptTokens) || 0) + (Number(entry.completionTokens) || 0))} · 缓存 ${Math.round((Number(entry.cacheRate) || 0) * 100)}%`,
    ])))
  }
  const limits = data.limits && typeof data.limits === "object" ? data.limits : {}
  const limitRows = []
  if (typeof data.tokenBudget === "number") limitRows.push(["tokenBudget", String(data.tokenBudget)])
  if (typeof data.maxSteps === "number") limitRows.push(["maxSteps", String(data.maxSteps)])
  for (const [key, value] of Object.entries(limits)) limitRows.push([key, typeof value === "object" ? JSON.stringify(value) : String(value)])
  if (limitRows.length > 0) box.append(telemetryFold("限额", limitRows))
  return box
}

function messageNode(entry) {
  const row = el("article", "fd-msg")
  const sender = String(entry.sender ?? "system")
  const meta = el("div", "fd-msg-meta")
  meta.append(el("span", "fd-msg-sender", SENDER_LABEL[sender] || sender))
  if (typeof entry.mode === "string" && entry.mode !== "" && entry.mode !== "normal") meta.append(el("span", "fd-msg-mode", entry.mode))
  const stamp = typeof entry.createdAt === "string" ? entry.createdAt : ""
  if (stamp !== "") {
    const time = el("time", "fd-msg-time", clockOf(stamp))
    time.title = absoluteTime(stamp)
    meta.append(time)
  }
  const body = el("div", "fd-msg-body focus-md")
  const text = typeof entry.text === "string" ? entry.text : String(entry.text ?? "")
  if (text.trim() !== "") renderProse(body, text)
  row.append(meta, body)
  return row
}

export function buildTalk(data) {
  const box = el("div", "fd-talk")
  const messages = Array.isArray(data.messages) ? data.messages : []
  const head = el("div", "fd-talk-head")
  head.append(el("span", "fd-talk-count", `消息 ${messages.length} 条`))
  const link = el("a", "c-btn is-quiet fd-talk-link", "打开完整对话")
  link.href = `#/focus/${encodeURIComponent(String(data.id ?? ""))}/agent`
  head.append(link)
  box.append(head)
  if (messages.length === 0) {
    box.append(el("p", "fd-empty", "还没有对话记录"))
  } else {
    const list = el("div", "fd-talk-list")
    for (const entry of messages.slice(-40)) {
      if (entry && typeof entry === "object") list.append(messageNode(entry))
    }
    box.append(list)
  }
  const activity = Array.isArray(data.activity) ? data.activity : []
  if (activity.length > 0) {
    const fold = el("details", "fd-fold fd-activity")
    fold.append(el("summary", null, `最近活动 · ${activity.length}`))
    const list = el("div", "fd-fold-body fd-activity-list")
    for (const entry of activity.slice(-12).reverse()) {
      if (entry === null || typeof entry !== "object") continue
      const row = el("div", "fd-activity-row")
      const stamp = typeof entry.ts === "string" ? entry.ts : ""
      row.append(el("span", "fd-activity-time", stamp === "" ? "—" : clockOf(stamp)), el("span", "fd-activity-kind", String(entry.kind ?? "")), el("span", "fd-activity-name", String(entry.toolName ?? entry.name ?? entry.text ?? "")))
      list.append(row)
    }
    fold.append(list)
    box.append(fold)
  }
  return box
}

export function buildReceipt(data, opts) {
  const box = el("section", "fd-panel fd-receipt")
  box.append(el("h2", "fd-panel-title", "回执"))
  const delivered = typeof data.deliveredAt === "string" && data.deliveredAt !== "" ? data.deliveredAt : ""
  const terminal = data.state === "done" || data.state === "dropped" || data.state === "failed"
  if (delivered === "") {
    box.append(el("p", "fd-empty", terminal ? "没有交付回执" : "尚未交付"))
  } else {
    const line = el("div", "fd-receipt-line")
    line.append(el("span", "fd-receipt-dot"), el("span", null, terminal ? (data.unread === true ? "未读交付" : "已读交付") : "已交付"))
    box.append(line)
    const stamp = el("p", "fd-receipt-time", absoluteTime(delivered))
    stamp.title = delivered
    box.append(stamp)
    if (typeof data.ackedAt === "string" && data.ackedAt !== "") box.append(el("p", "fd-receipt-time", `已读 ${absoluteTime(data.ackedAt)}`))
  }
  const actions = el("div", "fd-receipt-actions")
  if (typeof data.noticeSeq === "number" && typeof opts.onJumpSeq === "function") {
    const jump = el("button", "c-btn is-quiet fd-receipt-btn", `看对话 · seq ${data.noticeSeq}`)
    jump.type = "button"
    jump.addEventListener("click", () => opts.onJumpSeq(data.noticeSeq))
    actions.append(jump)
  }
  if (data.unread === true && typeof opts.onAck === "function") {
    const ack = el("button", "c-btn is-secondary fd-receipt-btn", "标记已读")
    ack.type = "button"
    ack.dataset.action = "ack"
    ack.addEventListener("click", () => opts.onAck())
    actions.append(ack)
  }
  if (actions.childElementCount > 0) box.append(actions)
  return box
}

function buildLeft(data, parts) {
  const left = el("aside", "focus-deck-left")
  left.append(buildSignals(data))
  const workers = el("div", "fd-panel fd-workers-slot")
  if (parts.workers) workers.append(parts.workers)
  else {
    workers.classList.add("is-empty")
    workers.append(el("h2", "fd-panel-title", "Worker agent"), el("p", "fd-empty", "没有 worker agent"))
  }
  left.append(workers)
  return left
}

function buildTabs(data, parts) {
  const bar = el("div", "focus-deck-tabs")
  bar.setAttribute("role", "tablist")
  bar.setAttribute("aria-label", "focus 详情视图")
  const counts = {
    deliver: parts.counts?.deliver ?? "",
    evidence: parts.counts?.evidence ?? "",
    talk: parts.counts?.talk ?? "",
    run: parts.counts?.run ?? "",
  }
  for (const tab of DECK_TABS) {
    const button = el("button", "focus-deck-tab")
    button.type = "button"
    button.setAttribute("role", "tab")
    button.dataset.tab = tab
    button.setAttribute("aria-selected", tab === activeTab ? "true" : "false")
    button.tabIndex = tab === activeTab ? 0 : -1
    const label = el("span", "focus-deck-tab-label", TAB_LABELS[tab])
    button.append(label)
    if (counts[tab] !== "" && counts[tab] !== undefined && counts[tab] !== null) button.append(el("span", "focus-deck-tab-count", String(counts[tab])))
    button.addEventListener("click", () => {
      const root = document.getElementById("focus-detail")
      const deck = root ? root.querySelector(".focus-deck") : null
      applyDeckTab(root, deck, tab)
    })
    bar.append(button)
  }
  return bar
}

function buildMain(data, parts) {
  const main = el("main", "focus-deck-main")
  const questions = el("div", "focus-deck-questions")
  if (parts.questions) {
    questions.append(parts.questions)
    const open = parts.openQuestions === true || (typeof parts.questions.textContent === "string" && parts.questions.textContent.includes("等你回答"))
    questions.dataset.open = open ? "true" : "false"
  }
  main.append(questions)
  const panels = el("div", "focus-deck-panels")
  const sections = parts.sections ?? el("div", "focus-detail-sections")
  sections.classList.add("focus-detail-sections")
  panels.append(sections)
  const talk = el("div", "focus-deck-talk")
  talk.dataset.tabs = "talk"
  talk.append(parts.talk ?? buildTalk(data))
  panels.append(talk)
  main.append(panels)
  return main
}

function buildRight(data, parts) {
  const right = el("aside", "focus-deck-right")
  right.append(buildTelemetry(data))
  if (parts.controls) {
    const controls = el("section", "fd-panel fd-controls")
    controls.append(el("h2", "fd-panel-title", "操作"))
    controls.append(parts.controls)
    right.append(controls)
  }
  right.append(buildReceipt(data, parts.receipt ?? {}))
  return right
}

export function buildDeck(data, parts, options = {}) {
  const opts = options !== null && typeof options === "object" ? options : {}
  useDeckTab(data && data.id)
  const deck = el("div", "focus-deck")
  deck.dataset.tab = activeTab
  deck.append(buildTabs(data, parts), buildMain(data, parts), buildLeft(data, parts), buildRight(data, parts))
  return deck
}

export function buildBottomBar(data, opts) {
  const bar = el("div", "focus-deck-bottombar")
  const fullId = String(data.id ?? "")
  const id = el("button", "c-btn is-quiet fd-bottom-id")
  id.type = "button"
  id.title = `复制完整 focus id：${fullId}`
  id.setAttribute("aria-label", `复制 focus id ${fullId}`)
  id.dataset.copy = "id"
  const copyIcon = el("span", "focus-deck-id-icon")
  copyIcon.innerHTML = iconMarkup("copy")
  id.append(copyIcon, el("span", "focus-deck-id-text", shortFocusId(fullId)))
  id.addEventListener("click", () => void copyValue(fullId, "focus id"))
  const fields = el("button", "c-btn is-quiet fd-top-btn focus-deck-fields-open")
  fields.type = "button"
  fields.setAttribute("aria-label", "打开全部字段")
  fields.setAttribute("aria-expanded", "false")
  fields.append(el("span", null, "全部字段"), el("span", "fd-top-count", String(CANONICAL_FIELD_KEYS.length)))
  fields.addEventListener("click", () => {
    if (typeof opts.onFields === "function") opts.onFields(fields, true)
  })
  bar.append(id, fields)
  if (opts.primary) bar.append(primaryButton(opts.primary))
  return bar
}

export function decorateSection(section, data, onCopy) {
  if (!section || typeof section !== "object") return section
  const key = section.dataset ? section.dataset.section : ""
  let text = ""
  if (key === "deliverable") text = String(data.deliverable ?? "")
  else if (key === "goal") text = String(data.goal ?? "")
  else if (key === "evidence") text = (Array.isArray(data.evidence) ? data.evidence : []).map((entry) => (typeof entry === "string" ? entry : entry && typeof entry === "object" ? `${entry.kind || ""} ${entry.id || ""}`.trim() : String(entry))).join("\n")
  if (text === "") return section
  const label = key === "deliverable" ? "交付产物" : key === "goal" ? "目标" : "证据"
  const button = el("button", "c-btn is-quiet is-sm fd-copy fd-section-copy", "复制")
  button.type = "button"
  button.setAttribute("aria-label", `复制${label}全文`)
  button.addEventListener("click", () => {
    if (typeof onCopy === "function") onCopy(text, label)
    else void copyValue(text, label)
  })
  section.append(button)
  return section
}

export function decorateEvidenceLimit(section) {
  if (!section || typeof section !== "object") return section
  const items = Array.from(section.querySelectorAll(".focus-detail-evidence"))
  if (items.length <= 4) return section
  for (let index = 4; index < items.length; index += 1) items[index].hidden = true
  const toggle = el("button", "c-btn is-quiet fd-evidence-more", `展开全部 ${items.length} 条证据`)
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", "false")
  toggle.addEventListener("click", () => {
    const expand = toggle.getAttribute("aria-expanded") !== "true"
    toggle.setAttribute("aria-expanded", expand ? "true" : "false")
    toggle.textContent = expand ? "收起证据" : `展开全部 ${items.length} 条证据`
    for (let index = 4; index < items.length; index += 1) items[index].hidden = !expand
  })
  section.append(toggle)
  return section
}

function drawerFocusables(panel) {
  if (!panel || typeof panel.querySelectorAll !== "function") return []
  return Array.from(panel.querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex=\"-1\"])")).filter((node) => !node.hidden)
}

function drawerKeydown(event) {
  if (activeDrawer === null) return
  if (event.key === "Escape") {
    event.preventDefault()
    event.stopImmediatePropagation()
    closeDeckDrawer()
    return
  }
  if (event.key !== "Tab") return
  const focusables = drawerFocusables(activeDrawer.panel)
  if (focusables.length === 0) {
    event.preventDefault()
    if (typeof activeDrawer.panel.focus === "function") activeDrawer.panel.focus()
    return
  }
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  const current = document.activeElement
  if (event.shiftKey && (current === first || current === activeDrawer.panel)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && current === last) {
    event.preventDefault()
    first.focus()
  }
}

export function closeDeckDrawer() {
  if (activeDrawer === null) return false
  const drawer = activeDrawer
  activeDrawer = null
  if (drawerTrap !== null && drawerTrapTarget !== null) {
    drawerTrapTarget.removeEventListener("keydown", drawerTrap, true)
    drawerTrap = null
    drawerTrapTarget = null
  }
  if (drawer.layer && typeof drawer.layer.remove === "function") drawer.layer.remove()
  const page = typeof document !== "undefined" ? document.getElementById("page") : null
  if (page) page.inert = false
  if (activeFieldsButton !== null) activeFieldsButton.setAttribute("aria-expanded", "false")
  if (docBody() !== null) docBody().classList.remove("focus-deck-drawer-open")
  const trigger = activeFieldsButton !== null && activeFieldsButton.isConnected !== false ? activeFieldsButton : null
  const fallback = trigger === null && typeof document !== "undefined" && typeof document.querySelector === "function" ? document.querySelector(".focus-deck-fields-open") : null
  const back = drawerReturnFocus
  drawerReturnFocus = null
  const target = trigger !== null ? trigger : fallback !== null ? fallback : back
  if (target !== null && typeof target.focus === "function" && target.isConnected !== false) target.focus()
  return true
}

function docBody() {
  return typeof document !== "undefined" && document.body ? document.body : null
}

function buildDrawer(data, questions) {
  const layer = el("div", "fd-drawer-layer")
  const scrim = el("div", "fd-drawer-scrim")
  scrim.addEventListener("click", () => closeDeckDrawer())
  const panel = el("div", "fd-drawer")
  panel.setAttribute("role", "dialog")
  panel.setAttribute("aria-modal", "true")
  panel.setAttribute("aria-labelledby", "fd-drawer-title")
  panel.tabIndex = -1
  const head = el("div", "fd-drawer-head")
  const title = el("h2", "fd-drawer-title", `全部字段 · ${shortFocusId(data.id)}`)
  title.id = "fd-drawer-title"
  title.title = String(data.id ?? "")
  const close = el("button", "c-btn is-quiet is-icon fd-icon-btn fd-drawer-close")
  close.type = "button"
  close.setAttribute("aria-label", "关闭全部字段")
  close.innerHTML = iconMarkup("x")
  close.addEventListener("click", () => closeDeckDrawer())
  head.append(title, close)
  const bodyEl = el("div", "fd-drawer-body")
  const fields = buildFieldsPanel(data, questions, { onCopy: (value, label) => void copyValue(value, label) })
  bodyEl.append(fields.root)
  panel.append(head, bodyEl)
  layer.append(scrim, panel)
  return { layer, panel, bodyEl, fields, data, questions }
}

function updateDrawer(drawer, data, questions) {
  if (activeDrawer === null || activeDrawer !== drawer) return
  const query = drawer.fields.search ? drawer.fields.search.value : ""
  const fields = buildFieldsPanel(data, questions, { onCopy: (value, label) => void copyValue(value, label) })
  drawer.bodyEl.replaceChildren(fields.root)
  drawer.fields = fields
  if (query !== "" && fields.search) {
    fields.search.value = query
  }
  drawer.data = data
  drawer.questions = questions
}

export function syncDeckDrawer(data, questions) {
  if (activeDrawer === null) return
  updateDrawer(activeDrawer, data, questions)
  if (activeDrawer.fields && activeDrawer.fields.search && activeDrawer.fields.search.value) {
    activeDrawer.fields.search.dispatchEvent(new Event("input"))
  }
}

export function openDeckDrawer(data, questions, trigger) {
  if (activeDrawer !== null) closeDeckDrawer()
  const body = docBody()
  if (body === null) return null
  drawerReturnFocus = document.activeElement
  const drawer = buildDrawer(data, questions)
  body.append(drawer.layer)
  activeDrawer = drawer
  activeFieldsButton = trigger ?? null
  if (activeFieldsButton !== null) activeFieldsButton.setAttribute("aria-expanded", "true")
  body.classList.add("focus-deck-drawer-open")
  const page = document.getElementById("page")
  if (page) page.inert = true
  drawerTrap = (event) => drawerKeydown(event)
  drawerTrapTarget = typeof window !== "undefined" && window && typeof window.addEventListener === "function" ? window : document
  drawerTrapTarget.addEventListener("keydown", drawerTrap, true)
  if (typeof drawer.panel.focus === "function") drawer.panel.focus()
  return drawer
}

export function isDeckDrawerOpen() {
  return activeDrawer !== null
}

export { buildTopbar, buildFieldsPanel, fieldRows }
