import { t } from "./i18n.js"
import { FOCUS_API } from "./constants.js"
import { subscribeTime, syncedNow } from "./time-sync.js"
import { closeFocusTagTip, installFocusTagTips } from "./focus-tag-tip.js"
const STATS_TIP_ID = "focus-card-stats-tip"
const TITLE_TIP_ID = "focus-card-title-tip"
const TEXT_TIP_ID = "focus-card-text-tip"
const HOVER_DELAY_MS = 300
const POLL_MS = 1000
const TICK_MS = 1000
const FOCUS_CLICK_GUARD_MS = 400
const VIEW_MARGIN_PX = 8
const TIP_GAP_PX = 8
const DASH = "—"
const FINISHED_STATES = new Set(["done", "dropped", "failed", "stopped"])
const HOVER_TIPS = {
  title: { id: TITLE_TIP_ID, className: "focus-hover-tip focus-hover-title-tip" },
  text: { id: TEXT_TIP_ID, className: "focus-hover-tip focus-hover-text-tip" },
}
const records = new Map()

let wired = false
let hoverTips = { title: null, text: null }
let statsTip = null
let hoverActive = null
let hoverPending = null
let statsActive = null
let showTimer = null
let pollTimer = null
let tickUnsubscribe = null
let pollBusy = false
let generation = 0
let lastPointerDownAt = -Infinity
function doc() { return typeof document === "undefined" ? null : document }
function view() { return typeof window === "undefined" ? null : window }
function timerHost() { const win = view(); return win && typeof win.setTimeout === "function" ? win : typeof globalThis !== "undefined" ? globalThis : null }
function armTimeout(fn, ms) {
  const host = timerHost()
  return host && typeof host.setTimeout === "function" ? host.setTimeout(fn, ms) : null
}
function disarmTimeout(id) {
  if (id === null || id === undefined) return
  const host = timerHost()
  if (host && typeof host.clearTimeout === "function") host.clearTimeout(id)
  else if (typeof clearTimeout === "function") clearTimeout(id)
}
function armInterval(fn, ms) { const host = timerHost(); return host && typeof host.setInterval === "function" ? host.setInterval(fn, ms) : null }
function disarmInterval(id) {
  if (id === null || id === undefined) return
  const host = timerHost()
  if (host && typeof host.clearInterval === "function") host.clearInterval(id)
  else if (typeof clearInterval === "function") clearInterval(id)
}
function monotonicNow() { return typeof performance !== "undefined" && performance && typeof performance.now === "function" ? performance.now() : Date.now() }
function pad2(value) { return String(value).padStart(2, "0") }
function validNumber(value, fallback) { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback }
function normalizeStats(raw) {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null
  return { tokens: validNumber(raw.tokens, 0), startedAt: typeof raw.startedAt === "string" ? raw.startedAt : null, endedAt: typeof raw.endedAt === "string" ? raw.endedAt : null, durationMs: validNumber(raw.durationMs, null), tps: validNumber(raw.tps, null) }
}
function emptyStats() { return { tokens: 0, startedAt: null, endedAt: null, durationMs: null, tps: null } }
function statsOf(item) { const raw = item !== null && typeof item === "object" ? item.stats : null; const parsed = normalizeStats(raw); return parsed === null ? emptyStats() : parsed }
function stateOf(item) { return item !== null && typeof item === "object" && typeof item.state === "string" ? item.state.trim().toLowerCase() : "" }
function formatStatsDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return DASH
  const total = Math.floor(ms / 1000)
  const hours = Math.floor(total / 3600)
  if (hours > 0) {
    const minutes = Math.floor((total % 3600) / 60)
    return `${hours}h ${pad2(minutes)}m`
  }
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${pad2(seconds)}`
}
function formatStatsTokens(n) {
  const total = validNumber(n, 0)
  if (total >= 1000000) return `${(total / 1000000).toFixed(1)}M tok`
  if (total >= 1000) return `${(total / 1000).toFixed(1)}k tok`
  return `${Math.round(total)} tok`
}
function formatStatsRate(tps) {
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps < 0) return `${DASH} tok/s`
  const rounded = Math.round(tps)
  if (rounded < 1) return "0 tok/s"
  if (tps < 1000) return `≈ ${rounded} tok/s`
  if (tps < 10000) return `≈ ${(tps / 1000).toFixed(1)}k tok/s`
  const k = Math.min(999, Math.round(tps / 1000))
  return `≈ ${k}k tok/s`
}
function statsMode(item) {
  const state = stateOf(item)
  if (state === "doing") return "running"
  if (FINISHED_STATES.has(state)) return "finished"
  return "other"
}
function statsRows(item) {
  const mode = statsMode(item)
  const stats = statsOf(item)
  if (mode === "running") {
    return [
      { label: t("focus.current-rate"), value: formatStatsRate(stats.tps) },
      { label: t("focus.consumed-2"), value: formatStatsTokens(stats.tokens) },
      { label: t("focus.executed"), value: formatStatsDuration(stats.durationMs) },
    ]
  }
  if (mode === "finished") {
    return [
      { label: t("focus.total-consumed"), value: formatStatsTokens(stats.tokens) },
      { label: t("focus.total-time"), value: formatStatsDuration(stats.durationMs) },
    ]
  }
  if (!(stats.tokens > 0)) return []
  const rows = [{ label: t("focus.consumed-2"), value: formatStatsTokens(stats.tokens) }]
  if (stats.durationMs !== null) rows.push({ label: t("focus.elapsed"), value: formatStatsDuration(stats.durationMs) })
  return rows
}
function rememberFocusStats(item) {
  if (item === null || typeof item !== "object") return null
  const id = item.id === undefined || item.id === null ? "" : String(item.id).trim()
  if (id === "") return null
  const state = typeof item.state === "string" ? item.state.trim().toLowerCase() : ""
  const stats = normalizeStats(item.stats)
  const record = { id, item, state, stats }
  records.set(id, record)
  return record
}
function statsCopy(item) {
  const source = item && typeof item === "object" && item.item && typeof item.item === "object" ? item.item : item
  if (source === null || source === undefined || typeof source !== "object") return { title: "", body: "" }
  const rawTitle = typeof source.title === "string" ? source.title.trim() : ""
  const lines = String(source.text ?? "").split("\n").map((part) => part.trim())
  const title = rawTitle !== "" ? rawTitle : lines.find((part) => part !== "") || ""
  const notice = typeof source.noticeSummary === "string" ? String(source.noticeSummary).replace(/\s+/gu, " ").trim() : ""
  if (notice !== "") return { title, body: notice }
  const kept = []
  for (const line of lines) {
    if (line === "" || line.startsWith("#")) continue
    if (/[：:]$/u.test(line) && line.length <= 12) continue
    if (title !== "" && (line === title || (title.endsWith("…") && line.startsWith(title.slice(0, -1))))) continue
    kept.push(line)
  }
  return { title, body: kept.join("\n") }
}
function isHoverDevice() {
  const win = view()
  if (!win || typeof win.matchMedia !== "function") return true
  try {
    const hoverNone = win.matchMedia("(hover: none)")
    if (!hoverNone || hoverNone.matches !== true) return true
    const coarse = win.matchMedia("(pointer: coarse)")
    if (coarse && coarse.matches === true) return false
    const nav = typeof navigator !== "undefined" ? navigator : null
    if (nav && typeof nav.maxTouchPoints === "number" && nav.maxTouchPoints > 0) return false
    const ua = nav && typeof nav.userAgent === "string" ? nav.userAgent : ""
    if (ua.includes("HeadlessChrome")) return true
  } catch {}
  return false
}
function quoteMenuOpen() {
  const d = doc()
  if (!d || typeof d.getElementById !== "function") return false
  const menu = d.getElementById("quote-menu")
  if (!menu) return false
  if (menu.hidden === true) return false
  if (typeof menu.hasAttribute === "function" && menu.hasAttribute("hidden")) return false
  if (menu.parentElement === null || menu.parentElement === undefined) return false
  if (typeof menu.isConnected === "boolean" && menu.isConnected === false) return false
  return true
}
function elementOf(target) {
  if (!target) return null
  if (typeof target.closest === "function" || (target.classList && typeof target.classList.contains === "function")) return target
  return target.parentElement ?? null
}
function closestCard(target) {
  let node = elementOf(target)
  while (node) {
    const tag = typeof node.tagName === "string" ? node.tagName.toLowerCase() : ""
    const classes = node.classList
    if (tag === "li" && classes && typeof classes.contains === "function" && classes.contains("focus-item")) {
      const dataset = node.dataset || {}
      if (dataset.card !== "large") return null
      const id = String(dataset.focusId ?? "").trim()
      if (id === "") return null
      if (classes.contains("is-skeleton") || classes.contains("focus-card-skeleton") || classes.contains("notice-card")) return null
      return node
    }
    node = node.parentElement || null
  }
  return null
}
function cardTriggerOf(target, card) {
  let node = elementOf(target)
  while (node && node !== card) {
    const classes = node.classList
    if (classes && typeof classes.contains === "function") {
      if (classes.contains("focus-title")) return { mode: "title", anchor: node }
      if (classes.contains("focus-text")) return { mode: "text", anchor: node }
    }
    node = node.parentElement || null
  }
  return null
}
function cardStateChipOf(target, card) {
  let node = elementOf(target)
  while (node && node !== card) {
    const classes = node.classList
    if (classes && typeof classes.contains === "function" && classes.contains("focus-state") && !classes.contains("notice-kind")) return node
    node = node.parentElement || null
  }
  return null
}
function containsNode(root, node) {
  let current = node
  while (current) { if (current === root) return true; current = current.parentElement || null }
  return false
}
function cardId(card) { const dataset = card && card.dataset ? card.dataset : null; return dataset ? String(dataset.focusId ?? "").trim() : "" }
function recordForCard(card) {
  const id = cardId(card)
  if (id === "") return null
  const found = records.get(id)
  if (found !== undefined) return found
  const state = card.dataset && typeof card.dataset.state === "string" ? card.dataset.state : ""
  return { id, item: null, state, stats: null }
}
function appendNode(parent, child) { if (typeof parent.append === "function") parent.append(child); else if (typeof parent.appendChild === "function") parent.appendChild(child) }
function setDescribedOn(node, id, on) {
  if (!node) return
  if (on) { if (typeof node.setAttribute === "function") node.setAttribute("aria-describedby", id); return }
  if (typeof node.getAttribute === "function" && node.getAttribute("aria-describedby") === id && typeof node.removeAttribute === "function") node.removeAttribute("aria-describedby")
}
function addDescribed(list, node, id) {
  if (!node) return
  setDescribedOn(node, id, true)
  list.push({ node, id })
}

function clearDescribed(list) {
  if (!Array.isArray(list)) return
  for (const entry of list) setDescribedOn(entry.node, entry.id, false)
}

function ensureTip(d, kind) {
  if (!d || typeof d.createElement !== "function") return null
  const id = kind === "stats" ? STATS_TIP_ID : HOVER_TIPS[kind].id
  const className = kind === "stats" ? "focus-stats-tip" : HOVER_TIPS[kind].className
  let node = kind === "stats" ? statsTip : hoverTips[kind]
  if (node === null) {
    let existing = typeof d.getElementById === "function" ? d.getElementById(id) : null
    node = existing || d.createElement("div")
    node.id = id
    node.className = className
    if (typeof node.setAttribute === "function") {
      node.setAttribute("role", "tooltip")
      node.setAttribute("id", id)
    }
    node.hidden = true
    if (kind === "stats") statsTip = node
    else hoverTips[kind] = node
  }
  node.id = id
  node.className = className
  const host = d.body || d.documentElement || null
  if (host && typeof host.appendChild === "function" && !containsNode(host, node)) host.appendChild(node)
  return node
}

function positionTipAt(node, anchor) {
  if (!node || !anchor || typeof anchor.getBoundingClientRect !== "function" || typeof node.getBoundingClientRect !== "function") return
  const rect = anchor.getBoundingClientRect()
  const tipRect = node.getBoundingClientRect()
  const tipWidth = node.offsetWidth > 0 ? node.offsetWidth : tipRect.width
  const tipHeight = node.offsetHeight > 0 ? node.offsetHeight : tipRect.height
  const win = view()
  const root = doc() && doc().documentElement ? doc().documentElement : null
  const viewWidth = win && Number.isFinite(win.innerWidth) && win.innerWidth > 0 ? win.innerWidth : root ? root.clientWidth : 0
  const viewHeight = win && Number.isFinite(win.innerHeight) && win.innerHeight > 0 ? win.innerHeight : root ? root.clientHeight : 0
  let top = rect.top - tipHeight - TIP_GAP_PX
  if (top < VIEW_MARGIN_PX) top = rect.bottom + TIP_GAP_PX
  const maxTop = Math.max(VIEW_MARGIN_PX, viewHeight - VIEW_MARGIN_PX - tipHeight)
  if (top > maxTop) top = maxTop
  let left = rect.left + (rect.width - tipWidth) / 2
  const maxLeft = Math.max(VIEW_MARGIN_PX, viewWidth - VIEW_MARGIN_PX - tipWidth)
  if (left > maxLeft) left = maxLeft
  if (left < VIEW_MARGIN_PX) left = VIEW_MARGIN_PX
  if (node.style) {
    node.style.left = `${Math.round(left)}px`
    node.style.top = `${Math.round(top)}px`
  }
}

function cancelShowTimer() {
  if (showTimer === null) return
  disarmTimeout(showTimer)
  showTimer = null
}

function hideHoverTips() {
  if (hoverTips.title !== null) { hoverTips.title.hidden = true; hoverTips.title.textContent = "" }
  if (hoverTips.text !== null) { hoverTips.text.hidden = true; hoverTips.text.textContent = "" }
}

function closeHoverTip() {
  cancelShowTimer()
  hoverPending = null
  if (hoverActive !== null) {
    clearDescribed(hoverActive.described)
    hoverActive = null
  }
  hideHoverTips()
}

function showHoverTip(card, mode, anchor) {
  if (!card || !anchor || !HOVER_TIPS[mode] || quoteMenuOpen()) {
    closeHoverTip()
    return
  }
  const record = recordForCard(card)
  const copy = record === null ? { title: "", body: "" } : statsCopy(record)
  const fallback = typeof anchor.textContent === "string" ? anchor.textContent.trim() : ""
  const text = mode === "title" ? copy.title || fallback : copy.body || fallback
  if (text === "") {
    closeHoverTip()
    return
  }
  const d = doc()
  const node = ensureTip(d, mode)
  if (!d || !node) return
  closeFocusTagTip()
  closeStatsPopover()
  if (hoverActive !== null) clearDescribed(hoverActive.described)
  hideHoverTips()
  cancelShowTimer()
  hoverPending = null
  node.textContent = text
  node.hidden = false
  const tipId = HOVER_TIPS[mode].id
  const described = []
  addDescribed(described, card, tipId)
  if (anchor !== card) addDescribed(described, anchor, tipId)
  hoverActive = { card, mode, anchor, tip: node, described }
  positionTipAt(node, anchor)
}

function scheduleHoverTip(card, mode, anchor) {
  cancelShowTimer()
  hoverPending = { card, mode, anchor }
  showTimer = armTimeout(() => {
    showTimer = null
    const pending = hoverPending
    hoverPending = null
    if (pending === null || !isHoverDevice() || quoteMenuOpen()) return
    if (pending.card.isConnected === false) return
    if (pending.anchor && pending.anchor.isConnected === false) return
    showHoverTip(pending.card, pending.mode, pending.anchor)
  }, HOVER_DELAY_MS)
}

function onPointerOver(event) {
  if (!event || event.pointerType === "touch" || !isHoverDevice()) return
  const target = elementOf(event.target)
  if (!target) return
  if (quoteMenuOpen()) {
    closeHoverTip()
    return
  }
  const card = closestCard(target)
  if (!card) return
  const trigger = cardTriggerOf(target, card)
  if (trigger === null) {
    cancelShowTimer()
    hoverPending = null
    if (hoverActive !== null && hoverActive.card === card) closeHoverTip()
    return
  }
  if (hoverActive !== null && hoverActive.card === card && hoverActive.mode === trigger.mode && hoverActive.anchor === trigger.anchor) return
  if (hoverPending !== null && hoverPending.card === card && hoverPending.mode === trigger.mode && hoverPending.anchor === trigger.anchor && showTimer !== null) return
  closeHoverTip()
  scheduleHoverTip(card, trigger.mode, trigger.anchor)
}

function onPointerMove(event) {
  if (!event || event.pointerType === "touch" || !isHoverDevice()) return
  const target = elementOf(event.target)
  if (!target) return
  if (quoteMenuOpen()) {
    closeHoverTip()
    return
  }
  const card = closestCard(target)
  if (!card) return
  const trigger = cardTriggerOf(target, card)
  if (trigger === null) {
    if (hoverPending !== null && hoverPending.card === card) {
      cancelShowTimer()
      hoverPending = null
    }
    if (hoverActive !== null && hoverActive.card === card) closeHoverTip()
    return
  }
  if (hoverActive !== null && hoverActive.card === card && hoverActive.mode === trigger.mode && hoverActive.anchor === trigger.anchor) return
  if (hoverPending !== null && hoverPending.card === card && hoverPending.mode === trigger.mode && hoverPending.anchor === trigger.anchor && showTimer !== null) return
  closeHoverTip()
  scheduleHoverTip(card, trigger.mode, trigger.anchor)
}

function onPointerOut(event) {
  if (!event) return
  const target = elementOf(event.target)
  if (!target) return
  const card = closestCard(target)
  if (!card) return
  const from = cardTriggerOf(target, card)
  if (from === null) return
  const related = elementOf(event.relatedTarget)
  if (related) {
    const relatedCard = closestCard(related)
    if (relatedCard === card) {
      const next = cardTriggerOf(related, card)
      if (next !== null && next.mode === from.mode && next.anchor === from.anchor) return
    }
  }
  if (hoverPending !== null && hoverPending.card === card && hoverPending.mode === from.mode) {
    cancelShowTimer()
    hoverPending = null
  }
  if (hoverActive !== null && hoverActive.card === card && hoverActive.mode === from.mode) closeHoverTip()
}

function statKeyOf(label) {
  if (label === t("focus.current-rate")) return "rate"
  if (label === t("focus.consumed-2") || label === t("focus.total-consumed")) return "tokens"
  if (label === t("focus.executed")) return "elapsed"
  if (label === t("focus.total-time") || label === t("focus.elapsed")) return "duration"
  return ""
}

function replaceNodeChildren(node, children) {
  if (typeof node.replaceChildren === "function") node.replaceChildren(...children)
  else {
    while (node.firstChild) node.removeChild(node.firstChild)
    for (const child of children) appendNode(node, child)
  }
}

function buildStatsRows(d, rows) {
  const rowEls = new Map()
  const nodes = []
  for (const row of rows) {
    const line = d.createElement("div")
    line.className = "focus-stats-row"
    const key = d.createElement("span")
    key.className = "focus-stats-key"
    key.textContent = row.label
    const value = d.createElement("span")
    value.className = "focus-stats-value"
    value.textContent = row.value
    const stat = statKeyOf(row.label)
    if (stat !== "" && typeof value.setAttribute === "function") value.setAttribute("data-stat", stat)
    appendNode(line, key)
    appendNode(line, value)
    nodes.push(line)
    rowEls.set(row.label, value)
  }
  return { nodes, rowEls }
}

function statsElapsedValue() {
  if (statsActive === null) return null
  const stats = statsOf(statsActive.record)
  if (typeof stats.startedAt === "string" && stats.startedAt !== "") {
    const started = Date.parse(stats.startedAt)
    if (Number.isFinite(started)) return Math.max(0, syncedNow() - started)
  }
  if (statsActive.elapsedBase === null) return null
  return statsActive.elapsedBase + Math.max(0, syncedNow() - statsActive.elapsedAnchor)
}

function updateStatsValues(rows) {
  if (statsActive === null) return
  for (const row of rows) {
    const node = statsActive.rowEls.get(row.label)
    if (!node) continue
    let text = row.value
    if (statsActive.mode === "running" && row.label === t("focus.executed") && statsActive.elapsedBase !== null) text = formatStatsDuration(statsElapsedValue())
    if (node.textContent !== text) node.textContent = text
  }
}

function renderStats(force) {
  if (statsActive === null) return false
  const d = doc()
  const node = ensureTip(d, "stats")
  if (!d || !node) return false
  const record = records.get(statsActive.id) || statsActive.record
  statsActive.record = record
  const rows = statsRows(record)
  if (rows.length === 0) {
    closeStatsPopover()
    return false
  }
  const mode = statsMode(record)
  const signature = `${mode}|${rows.map((row) => row.label).join("\u0001")}`
  if (force === true || signature !== statsActive.signature) {
    const built = buildStatsRows(d, rows)
    replaceNodeChildren(node, built.nodes)
    statsActive.rowEls = built.rowEls
    statsActive.signature = signature
    statsActive.mode = mode
  }
  updateStatsValues(rows)
  node.hidden = false
  positionTipAt(node, statsActive.chip)
  return true
}

function setElapsedBase(record) {
  if (statsActive === null) return
  statsActive.elapsedBase = statsOf(record).durationMs
  statsActive.elapsedAnchor = syncedNow()
}

function clearIntervals() {
  if (pollTimer !== null) {
    disarmInterval(pollTimer)
    pollTimer = null
  }
  if (tickUnsubscribe !== null) { tickUnsubscribe(); tickUnsubscribe = null }
}

function tickStats() {
  if (statsActive === null) return
  if (statsActive.card && statsActive.card.isConnected === false) {
    closeStatsPopover()
    return
  }
  if (statsActive.mode !== "running") return
  const node = statsActive.rowEls.get(t("focus.executed"))
  if (!node) return
  const text = statsActive.elapsedBase === null ? formatStatsDuration(null) : formatStatsDuration(statsElapsedValue())
  if (node.textContent !== text) {
    node.textContent = text
    if (statsTip !== null) positionTipAt(statsTip, statsActive.chip)
  }
}

async function pollStats() {
  if (statsActive === null || statsActive.mode !== "running" || pollBusy) return
  if (quoteMenuOpen()) {
    closeStatsPopover()
    return
  }
  const id = statsActive.id
  const gen = generation
  pollBusy = true
  let payload = null
  try {
    const api = await import("./api.js")
    payload = await api.request(`${FOCUS_API}/${encodeURIComponent(id)}/stats`)
  } catch {
    payload = null
  } finally {
    if (gen === generation) pollBusy = false
  }
  if (payload === null || gen !== generation || statsActive === null || statsActive.id !== id) return
  applyPollPayload(id, payload)
}

function applyPollPayload(id, payload) {
  if (!payload || typeof payload !== "object") return
  if (payload.id !== undefined && String(payload.id) !== id) return
  const stats = normalizeStats(payload.stats)
  if (stats === null) return
  const previous = records.get(id) || statsActive.record
  const state = typeof payload.state === "string" && payload.state.trim() !== "" ? payload.state.trim().toLowerCase() : previous.state
  const base = previous.item && typeof previous.item === "object" ? previous.item : {}
  rememberFocusStats({ ...base, id, state, stats })
  if (statsActive === null || statsActive.id !== id) return
  const record = records.get(id)
  statsActive.record = record
  if (statsMode(record) !== "running") clearIntervals()
  setElapsedBase(record)
  renderStats(false)
}

function startTimers() {
  clearIntervals()
  if (statsActive === null || statsActive.mode !== "running") return
  pollTimer = armInterval(pollStats, POLL_MS)
  tickUnsubscribe = subscribeTime(tickStats)
}

function closeStatsPopover() {
  generation += 1
  pollBusy = false
  clearIntervals()
  if (statsActive !== null) {
    clearDescribed(statsActive.described)
    statsActive = null
  }
  if (statsTip !== null) { statsTip.hidden = true; statsTip.textContent = "" }
}

function openStatsPopover(card, chip) {
  const id = cardId(card)
  if (id === "" || !chip || quoteMenuOpen()) return
  const record = recordForCard(card)
  if (record === null || statsRows(record).length === 0) {
    closeStatsPopover()
    closeFocusTagTip()
    return
  }
  if (statsActive !== null) closeStatsPopover()
  closeHoverTip()
  closeFocusTagTip()
  const d = doc()
  const node = ensureTip(d, "stats")
  if (!d || !node) return
  generation += 1
  pollBusy = false
  clearIntervals()
  const described = []
  addDescribed(described, chip, STATS_TIP_ID)
  if (card !== chip) addDescribed(described, card, STATS_TIP_ID)
  statsActive = {
    id,
    card,
    chip,
    record,
    mode: statsMode(record),
    signature: "",
    rowEls: new Map(),
    elapsedBase: null,
    elapsedAnchor: 0,
    described,
  }
  setElapsedBase(record)
  node.hidden = false
  renderStats(true)
  startTimers()
}

function toggleStatsPopover(card, chip) {
  const id = cardId(card)
  if (statsActive !== null && statsActive.id === id) {
    closeStatsPopover()
    return
  }
  openStatsPopover(card, chip)
}

function closeFocusCardStats() {
  closeHoverTip()
  closeStatsPopover()
  closeFocusTagTip()
}

function onPointerDown(event) {
  lastPointerDownAt = monotonicNow()
  const target = elementOf(event ? event.target : null)
  const card = target ? closestCard(target) : null
  const chip = card && target ? cardStateChipOf(target, card) : null
  closeHoverTip()
  if (chip === null && statsActive !== null) closeStatsPopover()
}

function onContextMenu() { closeFocusCardStats() }

function onDocumentClick(event) {
  const target = elementOf(event ? event.target : null)
  const card = target ? closestCard(target) : null
  const chip = card && target ? cardStateChipOf(target, card) : null
  if (chip !== null) {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    toggleStatsPopover(card, chip)
    return
  }
  closeFocusCardStats()
}

function onPointerInteraction() { closeFocusCardStats() }

function onVisibilityChange() { const d = doc(); if (d && (d.hidden === true || d.visibilityState === "hidden")) closeFocusCardStats() }

function onKeyDown(event) {
  if (!event) return
  if (event.key === "Escape" || event.keyCode === 27) {
    if (hoverActive !== null || statsActive !== null || hoverPending !== null) {
      if (typeof event.stopPropagation === "function") event.stopPropagation()
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
      closeFocusCardStats()
    }
    return
  }
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
    closeFocusCardStats()
    return
  }
  if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return
  const target = elementOf(event.target)
  if (!target) return
  const card = closestCard(target)
  const chip = card ? cardStateChipOf(target, card) : null
  if (chip === null) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  toggleStatsPopover(card, chip)
}

function focusInfoOf(target) {
  if (!target) return null
  const card = closestCard(target)
  if (!card) return null
  const trigger = cardTriggerOf(target, card)
  if (trigger !== null) return { card, mode: trigger.mode, anchor: trigger.anchor }
  if (target !== card) return null
  const title = typeof card.querySelector === "function" ? card.querySelector(".focus-title") : null
  if (title) return { card, mode: "title", anchor: title }
  const text = typeof card.querySelector === "function" ? card.querySelector(".focus-text") : null
  if (text) return { card, mode: "text", anchor: text }
  return null
}

function onFocusIn(event) {
  const target = event ? event.target : null
  if (!target) return
  const info = focusInfoOf(target)
  if (info === null) return
  if (quoteMenuOpen()) {
    closeHoverTip()
    return
  }
  if (monotonicNow() - lastPointerDownAt < FOCUS_CLICK_GUARD_MS) return
  if (hoverActive !== null && hoverActive.card === info.card && hoverActive.mode === info.mode && hoverActive.anchor === info.anchor) return
  showHoverTip(info.card, info.mode, info.anchor)
  if (hoverActive !== null && target !== info.card && target !== info.anchor && containsNode(info.anchor, target)) {
    const tipId = HOVER_TIPS[info.mode].id
    setDescribedOn(target, tipId, true)
    hoverActive.described.push({ node: target, id: tipId })
  }
}

function onFocusOut(event) {
  const target = event ? elementOf(event.target) : null
  const related = elementOf(event ? event.relatedTarget : null)
  if (hoverActive !== null) {
    const inside = !target || target === hoverActive.card || containsNode(hoverActive.card, target)
    if (inside) {
      const relatedInCard = related && (related === hoverActive.card || containsNode(hoverActive.card, related))
      const next = relatedInCard ? cardTriggerOf(related, hoverActive.card) : null
      if (!(next !== null && next.mode === hoverActive.mode && next.anchor === hoverActive.anchor)) closeHoverTip()
    }
  }
  if (statsActive !== null) {
    const inside = !target || target === statsActive.chip || target === statsActive.card || containsNode(statsActive.card, target)
    if (inside) {
      const relatedOnChip = related && (related === statsActive.chip || containsNode(statsActive.chip, related))
      if (!relatedOnChip) closeStatsPopover()
    }
  }
}

function onFocusTagTipOpen() { closeHoverTip(); closeStatsPopover() }
function installFocusCardStats() {
  const d = doc()
  if (!d || typeof d.addEventListener !== "function") return false
  ensureTip(d, "title")
  ensureTip(d, "text")
  ensureTip(d, "stats")
  installFocusTagTips()
  if (wired) return true
  wired = true
  d.addEventListener("focus-tag-tip-open", onFocusTagTipOpen)
  d.addEventListener("pointerover", onPointerOver)
  d.addEventListener("pointermove", onPointerMove)
  d.addEventListener("pointerout", onPointerOut)
  d.addEventListener("pointerdown", onPointerDown, true)
  d.addEventListener("contextmenu", onContextMenu, true)
  d.addEventListener("click", onDocumentClick, true)
  const win = view()
  if (win && typeof win.addEventListener === "function") win.addEventListener("keydown", onKeyDown, true)
  else d.addEventListener("keydown", onKeyDown, true)
  d.addEventListener("focusin", onFocusIn)
  d.addEventListener("focusout", onFocusOut)
  d.addEventListener("scroll", onPointerInteraction, true)
  d.addEventListener("visibilitychange", onVisibilityChange)
  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("scroll", onPointerInteraction, true)
    win.addEventListener("resize", onPointerInteraction, true)
    win.addEventListener("blur", onPointerInteraction)
    win.addEventListener("popstate", onPointerInteraction)
    win.addEventListener("hashchange", onPointerInteraction)
  }
  return true
}

export { formatStatsDuration, formatStatsTokens, formatStatsRate, statsRows, statsMode, statsCopy, rememberFocusStats, closeFocusCardStats, installFocusCardStats }
