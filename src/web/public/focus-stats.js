import { FOCUS_API } from "./constants.js"

const TIP_ID = "focus-card-stats-tip"
const HOVER_DELAY_MS = 300
const LEAVE_DELAY_MS = 140
const POLL_MS = 1000
const TICK_MS = 1000
const FOCUS_CLICK_GUARD_MS = 400
const VIEW_MARGIN_PX = 8
const TIP_GAP_PX = 8
const DASH = "—"
const FINISHED_STATES = new Set(["done", "dropped", "failed"])
const records = new Map()

let wired = false
let tip = null
let active = null
let showTimer = null
let hideTimer = null
let pollTimer = null
let tickTimer = null
let pollBusy = false
let generation = 0
let lastPointerDownAt = -Infinity
let hoverCard = null

function doc() {
  return typeof document === "undefined" ? null : document
}

function view() {
  return typeof window === "undefined" ? null : window
}

function timerHost() {
  const win = view()
  if (win && typeof win.setTimeout === "function") return win
  return typeof globalThis !== "undefined" ? globalThis : null
}

function armTimeout(fn, ms) {
  const host = timerHost()
  if (!host || typeof host.setTimeout !== "function") return null
  return host.setTimeout(fn, ms)
}

function disarmTimeout(id) {
  if (id === null || id === undefined) return
  const host = timerHost()
  if (host && typeof host.clearTimeout === "function") host.clearTimeout(id)
  else if (typeof clearTimeout === "function") clearTimeout(id)
}

function armInterval(fn, ms) {
  const host = timerHost()
  if (host && typeof host.setInterval === "function") return host.setInterval(fn, ms)
  return null
}

function disarmInterval(id) {
  if (id === null || id === undefined) return
  const host = timerHost()
  if (host && typeof host.clearInterval === "function") host.clearInterval(id)
  else if (typeof clearInterval === "function") clearInterval(id)
}

function monotonicNow() {
  if (typeof performance !== "undefined" && performance && typeof performance.now === "function") return performance.now()
  return Date.now()
}

function pad2(value) {
  return String(value).padStart(2, "0")
}

function validNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

function normalizeStats(raw) {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null
  return {
    tokens: validNumber(raw.tokens, 0),
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : null,
    endedAt: typeof raw.endedAt === "string" ? raw.endedAt : null,
    durationMs: validNumber(raw.durationMs, null),
    tps: validNumber(raw.tps, null),
  }
}

function emptyStats() {
  return { tokens: 0, startedAt: null, endedAt: null, durationMs: null, tps: null }
}

function statsOf(item) {
  const raw = item !== null && typeof item === "object" ? item.stats : null
  const parsed = normalizeStats(raw)
  return parsed === null ? emptyStats() : parsed
}

function stateOf(item) {
  return item !== null && typeof item === "object" && typeof item.state === "string" ? item.state.trim().toLowerCase() : ""
}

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
      { label: "当前速率", value: formatStatsRate(stats.tps) },
      { label: "已消耗", value: formatStatsTokens(stats.tokens) },
      { label: "已执行", value: formatStatsDuration(stats.durationMs) },
    ]
  }
  if (mode === "finished") {
    return [
      { label: "总消耗", value: formatStatsTokens(stats.tokens) },
      { label: "总耗时", value: formatStatsDuration(stats.durationMs) },
    ]
  }
  if (!(stats.tokens > 0)) return []
  const rows = [{ label: "已消耗", value: formatStatsTokens(stats.tokens) }]
  if (stats.durationMs !== null) rows.push({ label: "已用时", value: formatStatsDuration(stats.durationMs) })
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
  if (typeof target.closest === "function") return target
  if (target.classList && typeof target.classList.contains === "function") return target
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

function insideStage(target) {
  let node = elementOf(target)
  while (node) {
    if (node.classList && typeof node.classList.contains === "function" && node.classList.contains("focus-stage-seg")) return true
    node = node.parentElement || null
  }
  return false
}

function cardTextNode(target, card) {
  let node = elementOf(target)
  while (node && node !== card) {
    if (node.classList && typeof node.classList.contains === "function" && (node.classList.contains("focus-title") || node.classList.contains("focus-text"))) return node
    node = node.parentElement || null
  }
  return null
}

function containsNode(root, node) {
  let current = node
  while (current) {
    if (current === root) return true
    current = current.parentElement || null
  }
  return false
}

function cardId(card) {
  const dataset = card && card.dataset ? card.dataset : null
  return dataset ? String(dataset.focusId ?? "").trim() : ""
}

function recordForCard(card) {
  const id = cardId(card)
  if (id === "") return null
  const found = records.get(id)
  if (found !== undefined) return found
  const state = card.dataset && typeof card.dataset.state === "string" ? card.dataset.state : ""
  return { id, item: null, state, stats: null }
}

function setDescribedBy(card, on) {
  if (!card) return
  if (on) {
    if (typeof card.setAttribute === "function") card.setAttribute("aria-describedby", TIP_ID)
    return
  }
  if (typeof card.getAttribute === "function" && card.getAttribute("aria-describedby") === TIP_ID) {
    if (typeof card.removeAttribute === "function") card.removeAttribute("aria-describedby")
  }
}

function appendNode(parent, child) {
  if (typeof parent.append === "function") parent.append(child)
  else if (typeof parent.appendChild === "function") parent.appendChild(child)
}

function ensureTip(d) {
  if (!d || typeof d.createElement !== "function") return null
  if (tip === null) {
    let existing = null
    if (typeof d.getElementById === "function") {
      existing = d.getElementById(TIP_ID)
      if (existing && existing.id !== TIP_ID && typeof existing.getAttribute === "function" && existing.getAttribute("id") !== TIP_ID) existing = null
    }
    tip = existing || d.createElement("div")
    tip.id = TIP_ID
    tip.className = "focus-stats-tip"
    if (typeof tip.setAttribute === "function") {
      tip.setAttribute("role", "tooltip")
      tip.setAttribute("id", TIP_ID)
    }
    tip.hidden = true
  }
  const host = d.body || d.documentElement || null
  if (host && typeof host.appendChild === "function" && !containsNode(host, tip)) host.appendChild(tip)
  return tip
}

function statKeyOf(label) {
  if (label === "当前速率") return "rate"
  if (label === "已消耗" || label === "总消耗") return "tokens"
  if (label === "已执行") return "elapsed"
  if (label === "总耗时" || label === "已用时") return "duration"
  return ""
}

function textBlock(d, className, text) {
  const node = d.createElement("div")
  node.className = className
  node.textContent = text
  return node
}

function rowsForStats(d, copy, rows) {
  const rowEls = new Map()
  const nodes = []
  if (copy.title !== "" || copy.body !== "") {
    const block = d.createElement("div")
    block.className = "focus-stats-copy"
    if (copy.title !== "") appendNode(block, textBlock(d, "focus-stats-title", copy.title))
    if (copy.body !== "") appendNode(block, textBlock(d, "focus-stats-body", copy.body))
    nodes.push(block)
  }
  if (rows.length > 0) {
    const list = d.createElement("div")
    list.className = "focus-stats-rows"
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
      appendNode(list, line)
      rowEls.set(row.label, value)
    }
    nodes.push(list)
  }
  return { nodes, rowEls }
}

function rowSignature(mode, copy, rows) {
  return `${mode}|${copy.title}\u0001${copy.body}\u0001${rows.map((row) => row.label).join("\u0001")}`
}

function elapsedValue() {
  if (active === null || active.elapsedBase === null) return null
  const delta = Math.max(0, monotonicNow() - active.elapsedAnchor)
  return active.elapsedBase + delta
}

function updateRowValues(rows) {
  if (active === null) return
  for (const row of rows) {
    const node = active.rowEls.get(row.label)
    if (!node) continue
    let text = row.value
    if (active.mode === "running" && row.label === "已执行" && active.elapsedBase !== null) text = formatStatsDuration(elapsedValue())
    if (node.textContent !== text) node.textContent = text
  }
}

function positionTip() {
  if (active === null || tip === null || active.card === null) return
  if (typeof active.card.getBoundingClientRect !== "function" || typeof tip.getBoundingClientRect !== "function") return
  const rect = active.card.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  const tipWidth = tip.offsetWidth > 0 ? tip.offsetWidth : tipRect.width
  const tipHeight = tip.offsetHeight > 0 ? tip.offsetHeight : tipRect.height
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
  if (tip.style) {
    tip.style.left = `${Math.round(left)}px`
    tip.style.top = `${Math.round(top)}px`
  }
}

function renderActive(force) {
  if (active === null) return false
  const d = doc()
  const node = ensureTip(d)
  if (!d || !node) return false
  const record = records.get(active.id) || active.record
  active.record = record
  const copy = statsCopy(record)
  const rows = statsRows(record)
  if (copy.title === "" && copy.body === "" && rows.length === 0) {
    closeFocusCardStats()
    return false
  }
  const mode = statsMode(record)
  const signature = rowSignature(mode, copy, rows)
  if (force === true || signature !== active.signature) {
    const built = rowsForStats(d, copy, rows)
    if (typeof node.replaceChildren === "function") node.replaceChildren(...built.nodes)
    else {
      while (node.firstChild) node.removeChild(node.firstChild)
      for (const child of built.nodes) appendNode(node, child)
    }
    active.rowEls = built.rowEls
    active.signature = signature
    active.mode = mode
  }
  updateRowValues(rows)
  node.hidden = false
  positionTip()
  return true
}

function setElapsedBase(record) {
  if (active === null) return
  active.elapsedBase = statsOf(record).durationMs
  active.elapsedAnchor = monotonicNow()
}

function clearIntervals() {
  if (pollTimer !== null) {
    disarmInterval(pollTimer)
    pollTimer = null
  }
  if (tickTimer !== null) {
    disarmInterval(tickTimer)
    tickTimer = null
  }
}

function tickActive() {
  if (active === null) return
  if (active.card && active.card.isConnected === false) {
    closeFocusCardStats()
    return
  }
  if (active.mode !== "running") return
  const node = active.rowEls.get("已执行")
  if (!node) return
  const text = active.elapsedBase === null ? formatStatsDuration(null) : formatStatsDuration(elapsedValue())
  if (node.textContent !== text) {
    node.textContent = text
    positionTip()
  }
}

async function pollActive() {
  if (active === null || active.mode !== "running" || pollBusy) return
  if (quoteMenuOpen()) {
    closeFocusCardStats()
    return
  }
  const id = active.id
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
  if (payload === null || gen !== generation || active === null || active.id !== id) return
  applyPollPayload(id, payload)
}

function applyPollPayload(id, payload) {
  if (!payload || typeof payload !== "object") return
  if (payload.id !== undefined && String(payload.id) !== id) return
  const stats = normalizeStats(payload.stats)
  if (stats === null) return
  const previous = records.get(id) || active.record
  const state = typeof payload.state === "string" && payload.state.trim() !== "" ? payload.state.trim().toLowerCase() : previous.state
  const base = previous.item && typeof previous.item === "object" ? previous.item : {}
  rememberFocusStats({ ...base, id, state, stats })
  if (active === null || active.id !== id) return
  const record = records.get(id)
  active.record = record
  const mode = statsMode(record)
  if (mode !== "running" && pollTimer !== null) {
    disarmInterval(pollTimer)
    pollTimer = null
  }
  setElapsedBase(record)
  renderActive(false)
}

function startTimers() {
  clearIntervals()
  if (active === null) return
  if (active.mode === "running") pollTimer = armInterval(pollActive, POLL_MS)
  tickTimer = armInterval(tickActive, TICK_MS)
}

function showCard(card, id) {
  if (!card || id === "" || quoteMenuOpen() || !isHoverDevice()) {
    closeFocusCardStats()
    return
  }
  const record = recordForCard(card)
  if (record === null) {
    closeFocusCardStats()
    return
  }
  const copy = statsCopy(record)
  if (copy.title === "" && copy.body === "" && statsRows(record).length === 0) {
    closeFocusCardStats()
    return
  }
  const d = doc()
  const node = ensureTip(d)
  if (!d || !node) return
  if (active !== null && active.card !== card) setDescribedBy(active.card, false)
  clearIntervals()
  generation += 1
  pollBusy = false
  if (hideTimer !== null) {
    disarmTimeout(hideTimer)
    hideTimer = null
  }
  active = { id, card, record, mode: statsMode(record), signature: "", rowEls: new Map(), elapsedBase: null, elapsedAnchor: 0 }
  setDescribedBy(card, true)
  setElapsedBase(record)
  node.hidden = false
  renderActive(true)
  startTimers()
}

function cancelShowTimer() {
  if (showTimer === null) return
  disarmTimeout(showTimer)
  showTimer = null
}

function cancelHideTimer() {
  if (hideTimer === null) return
  disarmTimeout(hideTimer)
  hideTimer = null
}

function closeFocusCardStats() {
  generation += 1
  pollBusy = false
  cancelShowTimer()
  cancelHideTimer()
  clearIntervals()
  hoverCard = null
  if (active !== null) {
    setDescribedBy(active.card, false)
    active = null
  }
  if (tip !== null) tip.hidden = true
}

function scheduleHoverShow(card) {
  cancelShowTimer()
  showTimer = armTimeout(() => {
    showTimer = null
    if (hoverCard !== card || !isHoverDevice() || quoteMenuOpen()) return
    if (card.isConnected === false) return
    showCard(card, cardId(card))
  }, HOVER_DELAY_MS)
}

function onPointerOver(event) {
  if (!event || event.pointerType === "touch" || !isHoverDevice()) return
  const target = elementOf(event.target)
  if (!target) return
  if (insideStage(target)) {
    cancelShowTimer()
    closeFocusCardStats()
    return
  }
  const card = closestCard(target)
  if (!card) return
  if (quoteMenuOpen()) {
    cancelShowTimer()
    closeFocusCardStats()
    return
  }
  if (!cardTextNode(target, card)) {
    cancelShowTimer()
    closeFocusCardStats()
    return
  }
  const same = hoverCard === card
  hoverCard = card
  cancelHideTimer()
  if (active !== null) {
    if (active.card === card) return
    cancelShowTimer()
    showCard(card, cardId(card))
    return
  }
  if (same && showTimer !== null) return
  scheduleHoverShow(card)
}

function onPointerMove(event) {
  if (!event || event.pointerType === "touch" || !isHoverDevice()) return
  const target = elementOf(event.target)
  if (!target || insideStage(target)) return
  const card = closestCard(target)
  if (!card) return
  if (!cardTextNode(target, card)) {
    if (active !== null && active.card === card) closeFocusCardStats()
    if (hoverCard === card) {
      hoverCard = null
      cancelShowTimer()
    }
    return
  }
  if (quoteMenuOpen()) {
    closeFocusCardStats()
    return
  }
  if (active !== null) {
    if (active.card === card) return
    cancelShowTimer()
    showCard(card, cardId(card))
    return
  }
  if (showTimer !== null || hideTimer !== null || hoverCard === card) return
  hoverCard = card
  scheduleHoverShow(card)
}

function onPointerOut(event) {
  if (!event) return
  const target = elementOf(event.target)
  if (!target) return
  const card = closestCard(target)
  if (!card) return
  const related = elementOf(event.relatedTarget)
  if (related && containsNode(card, related)) {
    if (cardTextNode(related, card)) return
    if (hoverCard === card) {
      hoverCard = null
      cancelShowTimer()
    }
    if (active !== null && active.card === card) closeFocusCardStats()
    return
  }
  if (hoverCard === card) {
    hoverCard = null
    cancelShowTimer()
  }
  if (active === null || active.card !== card) return
  cancelHideTimer()
  hideTimer = armTimeout(() => {
    hideTimer = null
    if (active !== null && active.card === card) closeFocusCardStats()
  }, LEAVE_DELAY_MS)
}

function onPointerDown() {
  lastPointerDownAt = monotonicNow()
  cancelShowTimer()
  closeFocusCardStats()
}

function onContextMenu() {
  cancelShowTimer()
  closeFocusCardStats()
}

function onGlobalClick() {
  closeFocusCardStats()
}

function onGlobalScroll() {
  cancelShowTimer()
  closeFocusCardStats()
}

function onVisibilityChange() {
  const d = doc()
  if (d && (d.hidden === true || d.visibilityState === "hidden")) closeFocusCardStats()
}

function onKeyDown(event) {
  if (!event) return
  if (event.key === "Escape" || event.keyCode === 27) {
    const card = active !== null ? active.card : null
    if (card !== null && typeof event.stopPropagation === "function") event.stopPropagation()
    closeFocusCardStats()
    const d = doc()
    if (card && d && d.activeElement === card && typeof card.blur === "function") card.blur()
  } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) closeFocusCardStats()
}

function onFocusIn(event) {
  const target = event ? event.target : null
  if (!target || !isHoverDevice()) return
  const card = closestCard(target)
  if (!card || card !== target) return
  if (quoteMenuOpen()) {
    closeFocusCardStats()
    return
  }
  if (monotonicNow() - lastPointerDownAt < FOCUS_CLICK_GUARD_MS) return
  if (active !== null && active.card === card) return
  cancelShowTimer()
  cancelHideTimer()
  showCard(card, cardId(card))
}

function onFocusOut(event) {
  if (active === null) return
  const target = event ? event.target : null
  if (target && target !== active.card && !containsNode(active.card, target)) return
  const related = elementOf(event ? event.relatedTarget : null)
  if (related && containsNode(active.card, related)) return
  closeFocusCardStats()
}

function installFocusCardStats() {
  const d = doc()
  if (!d || typeof d.addEventListener !== "function") return false
  ensureTip(d)
  if (wired) return true
  wired = true
  d.addEventListener("pointerover", onPointerOver)
  d.addEventListener("pointermove", onPointerMove)
  d.addEventListener("pointerout", onPointerOut)
  d.addEventListener("pointerdown", onPointerDown, true)
  d.addEventListener("contextmenu", onContextMenu, true)
  d.addEventListener("click", onGlobalClick)
  d.addEventListener("keydown", onKeyDown, true)
  d.addEventListener("focusin", onFocusIn)
  d.addEventListener("focusout", onFocusOut)
  d.addEventListener("blur", onFocusOut, true)
  d.addEventListener("scroll", onGlobalScroll, true)
  d.addEventListener("visibilitychange", onVisibilityChange)
  const win = view()
  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("scroll", onGlobalScroll, true)
    win.addEventListener("resize", onGlobalScroll, true)
    win.addEventListener("blur", closeFocusCardStats)
    win.addEventListener("popstate", closeFocusCardStats)
    win.addEventListener("hashchange", closeFocusCardStats)
  }
  return true
}

export { formatStatsDuration, formatStatsTokens, formatStatsRate, statsRows, statsMode, statsCopy, rememberFocusStats, closeFocusCardStats, installFocusCardStats }
