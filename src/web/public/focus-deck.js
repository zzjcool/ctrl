import { t, onLocaleChange } from "./i18n.js"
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
let TAB_LABELS = { deliver: t("focus.delivery"), evidence: t("focus.evidence"), talk: t("focus.chat"), run: t("focus.run") }
onLocaleChange(() => { TAB_LABELS = { deliver: t("focus.delivery"), evidence: t("focus.evidence"), talk: t("focus.chat"), run: t("focus.run") } })
let SENDER_LABEL = { human: t("focus.user"), main: t("focus.main-agent"), subagent: t("focus.subagent"), system: t("focus.system") }
onLocaleChange(() => { SENDER_LABEL = { human: t("focus.user"), main: t("focus.main-agent"), subagent: t("focus.subagent"), system: t("focus.system") } })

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
  toast(ok ? t("focus.copied-0", [label ? ` ${label}` : ""]) : t("focus.copy-failed"))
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
  back.setAttribute("aria-label", t("focus.back-to-list"))
  back.title = t("focus.back-to-list")
  back.innerHTML = iconMarkup("chevron-left")
  back.addEventListener("click", () => {
    if (typeof opts.onBack === "function") opts.onBack()
  })
  const idButton = el("button", "c-btn is-quiet focus-deck-id")
  idButton.type = "button"
  idButton.title = t("focus.copy-full-focus-id-0", [fullId])
  idButton.setAttribute("aria-label", t("focus.copy-focus-id-0", [fullId]))
  idButton.dataset.copy = "id"
  const copyIcon = el("span", "focus-deck-id-icon")
  copyIcon.innerHTML = iconMarkup("copy")
  idButton.append(copyIcon, el("span", "focus-deck-id-text", shortFocusId(fullId)))
  idButton.addEventListener("click", () => void copyValue(fullId, "Focus ID"))
  const tools = el("div", "focus-deck-tools")
  const copy = el("button", "c-btn is-quiet fd-top-btn", t("tools.copy"))
  copy.type = "button"
  copy.setAttribute("aria-label", t("focus.copy-focus-id"))
  copy.addEventListener("click", () => void copyValue(fullId, "Focus ID"))
  const talk = el("a", "c-btn is-quiet fd-top-btn focus-deck-talk-link", t("focus.chat"))
  talk.href = `#/focus/${encodeURIComponent(fullId)}/agent`
  const fields = el("button", "c-btn is-quiet fd-top-btn focus-deck-fields-open")
  fields.type = "button"
  fields.setAttribute("aria-label", t("focus.open-all-fields"))
  fields.setAttribute("aria-expanded", "false")
  fields.append(el("span", null, t("focus.all-fields")), el("span", "fd-top-count", String(CANONICAL_FIELD_KEYS.length)))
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
  if (source !== "") rows.push([t("capabilities.source"), source, t("focus.source-0", [source])])
  const updated = typeof data.updatedAt === "string" ? data.updatedAt : ""
  if (updated !== "") rows.push([t("focus.updated"), timeAgo(updated) || clockOf(updated), absoluteTime(updated)])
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
  const steps = typeof usage.steps === "number" ? t("focus.0-steps", [usage.steps]) : typeof usage.calls === "number" ? t("charts.0-calls", [usage.calls]) : "—"
  const sub = tokens > 0 ? `${formatTokenCount(tokens)} Token · ${formatDuration(usage.durationMs || 0) || "—"}` : formatDuration(usage.durationMs || 0) || t("focus.no-telemetry")
  return { value: steps, sub }
}

export function buildRibbon(data) {
  const ribbon = el("div", "focus-ribbon")
  const status = focusStatusLabel(data)
  const dirty = [data.unread === true ? t("focus.unread") : "", data.state === "blocked" ? t("focus.waiting-for-your-answer") : "", data.actorStatus === "running" ? actorStatusWord(data.actorStatus) : ""].filter((entry) => entry !== "")
  ribbon.append(ribbonCell(t("focus.status"), status, dirty.join(" · ") || data.state || "—"))
  const stage = stageRibbon(data)
  ribbon.append(ribbonCell(t("focus.stage"), stage.value, stage.sub, stage.title))
  const run = usageRibbon(data)
  ribbon.append(ribbonCell(t("focus.run"), run.value, run.sub, t("focus.steps-llm-execution-steps-of-the-main-focus")))
  const updated = typeof data.updatedAt === "string" ? data.updatedAt : ""
  ribbon.append(ribbonCell(t("focus.updated"), updated === "" ? "—" : timeAgo(updated) || "—", updated === "" ? "" : absoluteTime(updated), updated === "" ? "" : t("focus.updated-at-0", [absoluteTime(updated)])))
  const role = typeof data.roleName === "string" && data.roleName !== "" ? data.roleName : typeof data.roleId === "string" && data.roleId !== "" ? data.roleId : "—"
  ribbon.append(ribbonCell(t("focus.role"), role, data.model || data.actorStatus || "", role))
  for (const cell of Array.from(ribbon.children)) cell.dataset.ribbon = cell.children[0] ? cell.children[0].textContent : ""
  return ribbon
}

function internalWhyLabel(text) {
  if (/^accept 里没有可机器执行的检查/u.test(text)) return t("focus.acceptance-criteria-incomplete")
  if (/^验收里没有线上自证检查/u.test(text)) return t("focus.missing-live-verification")
  if (/^线上自证还没跑过/u.test(text)) return t("focus.live-verification-hasn-t-run-yet")
  return text
}

function signalRows(data) {
  const rows = []
  const blockedRefs = Array.isArray(data.blockedBy) ? data.blockedBy.filter((ref) => ref && typeof ref === "object" && ref.met !== true) : []
  rows.push([t("charts.scheduler"), data.ready === false ? t("focus.not-ready") : data.state === "done" || data.state === "dropped" ? t("focus.ended") : t("focus.ready-to-dispatch")])
  if (blockedRefs.length > 0) rows.push([t("focus.blocked"), t("focus.0-unmet", [blockedRefs.length])])
  if (typeof data.why === "string" && data.why !== "") rows.push([t("focus.reason"), internalWhyLabel(data.why)])
  const checks = Array.isArray(data.checks) ? data.checks : []
  if (checks.length > 0) rows.push([t("focus.acceptance"), t("focus.0-items", [checks.length])])
  const evidence = Array.isArray(data.evidence) ? data.evidence : []
  rows.push([t("focus.evidence"), t("focus.0-items-2", [evidence.length])])
  rows.push([t("focus.deploy"), data.deployRequired === true ? t("focus.deployment-required") : t("focus.no-deployment-needed")])
  const jobs = Array.isArray(data.jobs) ? data.jobs : []
  const running = jobs.filter((job) => job && String(job.state ?? "") === "running").length
  if (jobs.length > 0) rows.push(["job", t("focus.0-running-1-total", [running, jobs.length])])
  if (typeof data.source === "string" && data.source !== "") rows.push([t("capabilities.source"), data.source])
  return rows
}

export function buildSignals(data) {
  const box = el("section", "fd-panel fd-signals-panel")
  box.append(el("h2", "fd-panel-title", t("focus.signals")))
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
  box.append(el("h2", "fd-panel-title", t("focus.telemetry")))
  const usage = data.usage && typeof data.usage === "object" ? data.usage : null
  if (usage === null) {
    box.append(el("p", "fd-empty", t("focus.no-telemetry-data")))
    return box
  }
  const tokens = typeof usage.totalTokens === "number" ? usage.totalTokens : (Number(usage.promptTokens) || 0) + (Number(usage.completionTokens) || 0)
  const grid = el("div", "fd-stats")
  grid.append(
    telemetryTile(t("focus.steps-2"), String(usage.steps ?? 0), t("focus.llm-execution-steps-for-the-main-focus-actor")),
    telemetryTile(t("focus.calls"), String(usage.calls ?? 0), t("focus.total-llm-calls-including-main-actor-workers")),
    telemetryTile("Token", formatTokenCount(tokens), String(tokens)),
    telemetryTile(t("focus.cache"), typeof usage.cacheRate === "number" ? `${Math.round(usage.cacheRate * 100)}%` : "0%"),
    telemetryTile(t("focus.duration"), formatDuration(usage.durationMs || 0) || "—"),
    telemetryTile(t("focus.average"), typeof usage.avgMs === "number" ? `${Math.round(usage.avgMs)}ms` : "—"),
  )
  box.append(grid)
  if (typeof data.model === "string" && data.model !== "") box.append(el("p", "fd-model-line", data.model))
  const models = Array.isArray(usage.models) ? usage.models : []
  if (models.length > 0) {
    box.append(telemetryFold(t("focus.by-model-0", [models.length]), models.map((entry) => [
      String(entry.model ?? "—"),
      t("focus.0-calls-1-cache-2", [entry.calls ?? 0, formatTokenCount(entry.totalTokens ?? (Number(entry.promptTokens) || 0) + (Number(entry.completionTokens) || 0)), Math.round((Number(entry.cacheRate) || 0) * 100)]),
    ])))
  }
  const agents = Array.isArray(usage.byAgent) ? usage.byAgent : []
  if (agents.length > 0) {
    box.append(telemetryFold(t("focus.by-agent-0", [agents.length]), agents.map((entry) => [
      String(entry.agentKind ?? "—"),
      t("focus.0-calls-1-cache-2", [entry.calls ?? 0, formatTokenCount(entry.totalTokens ?? (Number(entry.promptTokens) || 0) + (Number(entry.completionTokens) || 0)), Math.round((Number(entry.cacheRate) || 0) * 100)]),
    ])))
  }
  const limits = data.limits && typeof data.limits === "object" ? data.limits : {}
  const limitRows = []
  if (typeof data.tokenBudget === "number") limitRows.push(["tokenBudget", String(data.tokenBudget)])
  if (typeof data.maxSteps === "number") limitRows.push(["maxSteps", String(data.maxSteps)])
  for (const [key, value] of Object.entries(limits)) limitRows.push([key, typeof value === "object" ? JSON.stringify(value) : String(value)])
  if (limitRows.length > 0) box.append(telemetryFold(t("focus.limits"), limitRows))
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
  head.append(el("span", "fd-talk-count", t("focus.0-messages", [messages.length])))
  const link = el("a", "c-btn is-quiet fd-talk-link", t("focus.open-full-chat"))
  link.href = `#/focus/${encodeURIComponent(String(data.id ?? ""))}/agent`
  head.append(link)
  box.append(head)
  if (messages.length === 0) {
    box.append(el("p", "fd-empty", t("focus.no-chat-history-yet")))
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
    fold.append(el("summary", null, t("focus.recent-activity-0", [activity.length])))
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
  box.append(el("h2", "fd-panel-title", t("focus.receipt")))
  const delivered = typeof data.deliveredAt === "string" && data.deliveredAt !== "" ? data.deliveredAt : ""
  const terminal = data.state === "done" || data.state === "dropped" || data.state === "failed"
  if (delivered === "") {
    box.append(el("p", "fd-empty", terminal ? t("focus.no-delivery-receipt") : t("focus.not-yet-delivered")))
  } else {
    const line = el("div", "fd-receipt-line")
    line.append(el("span", "fd-receipt-dot"), el("span", null, terminal ? (data.unread === true ? t("focus.unread-delivery") : t("focus.read-delivery")) : t("focus.delivered")))
    box.append(line)
    const stamp = el("p", "fd-receipt-time", absoluteTime(delivered))
    stamp.title = delivered
    box.append(stamp)
    if (typeof data.ackedAt === "string" && data.ackedAt !== "") box.append(el("p", "fd-receipt-time", t("focus.read-0", [absoluteTime(data.ackedAt)])))
  }
  const actions = el("div", "fd-receipt-actions")
  if (typeof data.noticeSeq === "number" && typeof opts.onJumpSeq === "function") {
    const jump = el("button", "c-btn is-quiet fd-receipt-btn", t("focus.view-chat-seq-0", [data.noticeSeq]))
    jump.type = "button"
    jump.addEventListener("click", () => opts.onJumpSeq(data.noticeSeq))
    actions.append(jump)
  }
  if (data.unread === true && typeof opts.onAck === "function") {
    const ack = el("button", "c-btn is-secondary fd-receipt-btn", t("focus.mark-as-read"))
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
    workers.append(el("h2", "fd-panel-title", "Worker agent"), el("p", "fd-empty", t("focus.no-worker-agent")))
  }
  left.append(workers)
  return left
}

function buildTabs(data, parts) {
  const bar = el("div", "focus-deck-tabs")
  bar.setAttribute("role", "tablist")
  bar.setAttribute("aria-label", t("focus.focus-detail-view"))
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
    const open = parts.openQuestions === true || (typeof parts.questions.textContent === "string" && parts.questions.textContent.includes(t("focus.waiting-for-your-answer")))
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
    controls.append(el("h2", "fd-panel-title", t("focus.actions")))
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
  id.title = t("focus.copy-full-focus-id-0", [fullId])
  id.setAttribute("aria-label", t("focus.copy-focus-id-0", [fullId]))
  id.dataset.copy = "id"
  const copyIcon = el("span", "focus-deck-id-icon")
  copyIcon.innerHTML = iconMarkup("copy")
  id.append(copyIcon, el("span", "focus-deck-id-text", shortFocusId(fullId)))
  id.addEventListener("click", () => void copyValue(fullId, "Focus ID"))
  const fields = el("button", "c-btn is-quiet fd-top-btn focus-deck-fields-open")
  fields.type = "button"
  fields.setAttribute("aria-label", t("focus.open-all-fields"))
  fields.setAttribute("aria-expanded", "false")
  fields.append(el("span", null, t("focus.all-fields")), el("span", "fd-top-count", String(CANONICAL_FIELD_KEYS.length)))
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
  const label = key === "deliverable" ? t("focus.deliverable") : key === "goal" ? t("focus.goal") : t("focus.evidence")
  const button = el("button", "c-btn is-quiet is-sm fd-copy fd-section-copy", t("tools.copy"))
  button.type = "button"
  button.setAttribute("aria-label", t("focus.copy-full-0", [label]))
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
  const toggle = el("button", "c-btn is-quiet fd-evidence-more", t("focus.show-all-0-evidence-items", [items.length]))
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", "false")
  const list = section.querySelector(".focus-detail-list")
  if (list !== null && typeof list.id === "string" && list.id !== "") toggle.setAttribute("aria-controls", list.id)
  toggle.addEventListener("click", () => {
    const expand = toggle.getAttribute("aria-expanded") !== "true"
    toggle.setAttribute("aria-expanded", expand ? "true" : "false")
    toggle.textContent = expand ? t("focus.collapse-evidence") : t("focus.show-all-0-evidence-items", [items.length])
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
  const title = el("h2", "fd-drawer-title", t("focus.all-fields-0", [shortFocusId(data.id)]))
  title.id = "fd-drawer-title"
  title.title = String(data.id ?? "")
  const close = el("button", "c-btn is-quiet is-icon fd-icon-btn fd-drawer-close")
  close.type = "button"
  close.setAttribute("aria-label", t("focus.close-all-fields"))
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
