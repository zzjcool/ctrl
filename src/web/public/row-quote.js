import { t } from "./i18n.js"
import { el, oneLine } from "./web-utils.js"
import { iconMarkup } from "./icons.js"
import { numberOf } from "./time-format.js"
import { makeFocusQuoteRef, makeMessageQuoteRef } from "./quote-model.js"
import { activateQuoteRef } from "./quote-menu.js"

const SWIPE_WIDTH = 64

const SWIPE_GAP = 4

const SWIPE_SCALE_MIN = 0.88

const SWIPE_START = 12

const SWIPE_HOLD_MS = 450

const SWIPE_EDGE = 24

const SUMMARY_LIMIT = 1200

let swipeWired = false

let activeSwipe = null

let openSwipe = null

let swipeSuppressUntil = 0

function quoteNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

function clipSummary(value) {
  const line = oneLine(String(value ?? ""))
  const chars = [...line]
  if (chars.length <= SUMMARY_LIMIT) return line
  return `${chars.slice(0, SUMMARY_LIMIT - 1).join("")}…`
}

function valueLine(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function eventData(event) {
  return event && event.data && typeof event.data === "object" ? event.data : {}
}

function toolCallText(data) {
  const name = String(data.name || "tool")
  const args = valueLine(data.args)
  return clipSummary(args === "" ? `tool ${name}` : `tool ${name} ${args}`)
}

function toolOutputText(data) {
  const line = clipSummary(valueLine(data.output ?? data.text ?? data.message))
  if (line !== "") return line
  return data.ok === false ? t("tools.failed") : t("tools.no-output")
}

export function quoteRoleForType(type) {
  if (type === "assistant_message") return "assistant"
  if (type === "user_message") return "user"
  if (type === "tool_call" || type === "tool_result") return "tool"
  if (type === "error" || type === "compaction") return "system"
  if (type === "focus_notice") return "notice"
  return "assistant"
}

export function quoteTextForEvent(event, type) {
  const data = eventData(event)
  if (type === "tool_call") return toolCallText(data)
  if (type === "tool_result") return clipSummary(`tool ${String(data.name || "tool")} → ${toolOutputText(data)}`)
  if (type === "assistant_message") {
    const text = String(data.text ?? "").trim()
    if (text !== "") return clipSummary(data.text)
    const thinking = String(data.thinking ?? "").trim()
    if (thinking !== "") return clipSummary(thinking)
  }
  if (type === "error") return clipSummary(String(data.message ?? t("quote.error")))
  if (type === "compaction") {
    const kept = numberOf(data.firstKeptSeq)
    return kept === null ? t("quote.context-compacted") : t("quote.context-compacted-kept-from-seq-0", [Math.trunc(kept)])
  }
  if (type === "focus_notice") {
    const parts = [data.title, data.summary].map((part) => String(part ?? "").trim()).filter((part) => part !== "")
    return clipSummary(parts.join(" "))
  }
  return clipSummary(data.text ?? data.message ?? data.name ?? "")
}

function eventTarget(event, type) {
  const data = eventData(event)
  const seq = numberOf(event && event.seq)
  const role = quoteRoleForType(type)
  const text = quoteTextForEvent(event, type)
  if (type === "focus_notice") {
    const focusId = String(data.focusId ?? "").trim()
    const title = String(data.title ?? data.summary ?? "").trim()
    return { focusId, title, seq, role, text }
  }
  return { seq, role, text }
}

function setStyleValue(node, name, value) {
  if (!node || !node.style) return
  if (typeof node.style.setProperty === "function") node.style.setProperty(name, value)
  else node.style[name] = value
}

function clearStyleValue(node, name) {
  if (!node || !node.style) return
  if (typeof node.style.removeProperty === "function") node.style.removeProperty(name)
  else delete node.style[name]
}

function directChild(row, className) {
  const children = row && row.children
  if (!children) return null
  for (let index = 0; index < children.length; index += 1) {
    const child = typeof children.item === "function" ? children.item(index) : children[index]
    if (!child) continue
    const names = String(child.className ?? "").split(/\s+/)
    if (names.includes(className)) return child
  }
  return null
}

function removeNode(parent, child) {
  if (!parent || !child) return
  if (typeof parent.removeChild === "function") {
    try {
      parent.removeChild(child)
      return
    } catch {}
  }
  if (Array.isArray(parent.children)) {
    const index = parent.children.indexOf(child)
    if (index >= 0) parent.children.splice(index, 1)
  }
  if (child.parentElement === parent) child.parentElement = null
}

function setTarget(row, target) {
  if (!row || !target) return
  const focusId = target.focusId === undefined || target.focusId === null ? "" : String(target.focusId).trim()
  row.__quoteFocusId = focusId
  row.__quoteTitle = String(target.title ?? target.titleText ?? "")
  row.__quoteRole = target.role || (focusId !== "" ? "notice" : "assistant")
  if (target.callText !== undefined) row.__quoteCallText = target.callText
  if (typeof target.getText === "function") {
    row.__quoteGetText = target.getText
    row.__quoteText = ""
  } else {
    row.__quoteGetText = null
    row.__quoteText = clipSummary(target.text ?? "")
  }
  if (typeof target.getSeq === "function") {
    row.__quoteGetSeq = target.getSeq
  } else {
    row.__quoteGetSeq = null
    if (target.seq !== undefined) {
      const seq = numberOf(target.seq)
      row.__quoteSeq = seq === null ? null : Math.trunc(seq)
    }
  }
}

function currentSeq(row) {
  const stored = numberOf(row && row.__quoteSeq)
  if (stored !== null) return Math.trunc(stored)
  const raw = row && row.dataset && row.dataset.seq !== undefined ? String(row.dataset.seq) : ""
  if (raw !== "") {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  const internal = numberOf(row && row.__timelineSeq)
  return internal === null ? null : Math.trunc(internal)
}

export function quoteRefOfRow(row) {
  if (!row) return null
  const focusId = String(row.__quoteFocusId ?? "").trim()
  if (focusId !== "") return makeFocusQuoteRef(focusId, row.__quoteTitle || focusId)
  const text = typeof row.__quoteGetText === "function" ? row.__quoteGetText() : String(row.__quoteText ?? "")
  const seq = typeof row.__quoteGetSeq === "function" ? row.__quoteGetSeq() : currentSeq(row)
  return makeMessageQuoteRef(seq, row.__quoteRole || "assistant", text)
}

function timeReady(time) {
  if (!time) return false
  const classes = String(time.className ?? "").split(/\s+/)
  if (classes.includes("row-time-reserve")) return false
  if (time.hidden === true) return false
  if (typeof time.hasAttribute === "function" && time.hasAttribute("hidden")) return false
  if (typeof time.getAttribute === "function" && time.getAttribute("aria-hidden") === "true") return false
  return String(time.textContent ?? "").trim() !== ""
}

function setMetaPending(meta, pending) {
  if (!meta) return
  if (typeof meta.setAttribute === "function") meta.setAttribute("data-time-pending", pending ? "true" : "false")
  const button = directChild(meta, "row-quote-btn")
  if (!button) return
  if (pending) {
    if (typeof button.setAttribute === "function") {
      button.setAttribute("aria-hidden", "true")
      button.setAttribute("tabindex", "-1")
    }
    return
  }
  if (typeof button.removeAttribute === "function") {
    button.removeAttribute("aria-hidden")
    button.removeAttribute("tabindex")
  }
}

function createButton(row) {
  const button = el("button", "row-quote-btn")
  button.type = "button"
  button.setAttribute("aria-label", t("quote.quote-this-message"))
  button.title = t("quote.quote")
  button.innerHTML = iconMarkup("quote", "row-quote-icon")
  button.addEventListener("click", (event) => {
    if (event) {
      if (typeof event.preventDefault === "function") event.preventDefault()
      if (typeof event.stopPropagation === "function") event.stopPropagation()
    }
    closeRowSwipe()
    const ref = quoteRefOfRow(row)
    if (ref) activateQuoteRef(ref)
  })
  return button
}

export function placeQuoteClock(row, time, target) {
  if (!row || !time) return null
  const oldMeta = directChild(row, "row-meta")
  if (oldMeta) {
    const oldTime = directChild(oldMeta, "row-time")
    const oldButton = directChild(oldMeta, "row-quote-btn")
    if (oldTime && oldButton) {
      if (oldTime !== time) {
        if (typeof time.className === "string") oldTime.className = time.className
        if (typeof time.dateTime === "string") oldTime.dateTime = time.dateTime
        if (typeof time.textContent === "string") oldTime.textContent = time.textContent
        if (typeof time.getAttribute === "function" && time.getAttribute("aria-hidden") === "true") {
          if (typeof oldTime.setAttribute === "function") oldTime.setAttribute("aria-hidden", "true")
        } else if (typeof oldTime.removeAttribute === "function") {
          oldTime.removeAttribute("aria-hidden")
        }
      }
      setMetaPending(oldMeta, !timeReady(oldTime))
      if (row.dataset) row.dataset.quoteRow = "true"
      if (target) setTarget(row, target)
      return oldMeta
    }
    removeNode(row, oldMeta)
  }
  const meta = el("div", "row-meta")
  meta.appendChild(time)
  meta.appendChild(createButton(row))
  setMetaPending(meta, !timeReady(time))
  row.appendChild(meta)
  if (row.dataset) row.dataset.quoteRow = "true"
  if (target) setTarget(row, target)
  return meta
}

export function refreshEventQuote(row, event, type) {
  if (!row || !event) return
  const data = eventData(event)
  const seq = numberOf(event.seq)
  if (type === "tool_call") {
    const callText = toolCallText(data)
    row.__quoteCallText = callText
    setTarget(row, { seq, role: "tool", text: callText, callText })
    return
  }
  if (type === "tool_result") {
    const existing = currentSeq(row)
    const base =
      typeof row.__quoteCallText === "string" && row.__quoteCallText !== ""
        ? row.__quoteCallText
        : `tool ${String(data.name || "tool")}`
    setTarget(row, { seq: existing === null ? seq : existing, role: "tool", text: clipSummary(`${base} → ${toolOutputText(data)}`) })
    return
  }
  setTarget(row, eventTarget(event, type))
}

export function attachEventQuote(row, time, event, type) {
  const meta = placeQuoteClock(row, time, null)
  refreshEventQuote(row, event, type)
  return meta
}

export function attachQuoteClock(row, time, target) {
  return placeQuoteClock(row, time, target)
}

function swipeAllowed(event) {
  if (!event || event.pointerType === "mouse") return null
  if (event.isPrimary === false) return null
  if (typeof event.button === "number" && event.button !== 0) return null
  if (typeof window === "undefined" || typeof window.matchMedia !== "function" || !window.matchMedia("(max-width: 900px)").matches) return null
  const target = event.target
  if (!target || typeof target.closest !== "function") return null
  if (target.closest("input, textarea, select, [contenteditable='true']")) return null
  const row = target.closest("#rows .row[data-quote-row='true']")
  if (!row) return null
  const width = Number.isFinite(window.innerWidth) ? window.innerWidth : 0
  if (event.clientX < SWIPE_EDGE || (width > 0 && event.clientX > width - SWIPE_EDGE)) return null
  if (typeof window.getSelection === "function") {
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0 && selection.isCollapsed === false) {
      const anchor = selection.anchorNode
      const node = anchor && anchor.nodeType === 1 ? anchor : anchor && anchor.parentElement
      if (node && typeof node.closest === "function" && node.closest(".row") === row) return null
    }
  }
  return row
}

const SWIPE_COMPACT_HEIGHT = 44

function syncActionLayout(row, action) {
  if (!action || !row) return
  const body = directChild(row, "row-body")
  const height = body && typeof body.getBoundingClientRect === "function" ? body.getBoundingClientRect().height : 0
  const compact = height > 0 && height < SWIPE_COMPACT_HEIGHT
  if (action.dataset) action.dataset.compact = compact ? "true" : "false"
  const inner = action.querySelector ? action.querySelector(".row-quote-action-inner") : null
  const width = inner ? Number(inner.offsetWidth) || (typeof inner.getBoundingClientRect === "function" ? inner.getBoundingClientRect().width : 0) : 0
  if (action.dataset && width > 0) action.dataset.contentWidth = String(Math.round(width))
}

function createSwipeAction(row) {
  const action = el("button", "row-quote-action")
  action.type = "button"
  action.tabIndex = 0
  action.setAttribute("aria-label", t("quote.quote-this-message"))
  action.title = t("quote.quote")
  action.innerHTML = t("quote.span-class-row-quote-action-inner-0-span-cla", [iconMarkup("quote", "row-quote-action-icon")])
  action.addEventListener("click", (event) => {
    if (event) {
      if (typeof event.preventDefault === "function") event.preventDefault()
      if (typeof event.stopPropagation === "function") event.stopPropagation()
    }
    const ref = quoteRefOfRow(row)
    closeRowSwipe()
    if (ref) activateQuoteRef(ref)
  })
  row.appendChild(action)
  syncActionLayout(row, action)
  return action
}

function ensureSwipeAction(row) {
  const existing = directChild(row, "row-quote-action")
  if (existing) {
    syncActionLayout(row, existing)
    return existing
  }
  return createSwipeAction(row)
}

function clearHoldTimer(swipe) {
  if (!swipe || !swipe.holdTimer) return
  if (typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(swipe.holdTimer)
  else clearTimeout(swipe.holdTimer)
  swipe.holdTimer = 0
}

function cancelActiveSwipe() {
  if (!activeSwipe) return
  const swipe = activeSwipe
  clearHoldTimer(swipe)
  if (swipe.row) {
    swipe.row.classList.remove("is-swiping", "is-swipe-armed")
    if (swipe.axis === "x" && !swipe.row.classList.contains("is-swipe-open")) clearOffset(swipe.row, directChild(swipe.row, "row-quote-action"))
  }
  activeSwipe = null
}

function swipeChildren(row) {
  const children = row && row.children
  if (!children) return []
  const out = []
  for (let index = 0; index < children.length; index += 1) {
    const child = typeof children.item === "function" ? children.item(index) : children[index]
    if (!child) continue
    const names = String(child.className ?? "").split(/\s+/)
    if (names.includes("row-body") || names.includes("row-meta")) out.push(child)
  }
  return out
}

function actionInner(action) {
  if (!action || typeof action.querySelector !== "function") return null
  return action.querySelector(".row-quote-action-inner")
}

function clearOffset(row, action) {
  for (const child of swipeChildren(row)) clearStyleValue(child, "transform")
  if (row && row.classList) row.classList.remove("is-swipe-armed")
  const inner = actionInner(action)
  if (inner && inner.style) {
    clearStyleValue(inner, "transform")
    clearStyleValue(inner, "opacity")
  }
  if (action && action.style) {
    clearStyleValue(action, "opacity")
    clearStyleValue(action, "width")
    clearStyleValue(action, "transform")
  }
}

function applyOffset(row, offset, action) {
  const clamped = Math.max(-SWIPE_WIDTH, Math.min(0, offset))
  const transform = `translateX(${Math.round(clamped)}px)`
  const body = directChild(row, "row-body")
  if (body) setStyleValue(body, "transform", transform)
  const armed = clamped <= -SWIPE_WIDTH * 0.5
  if (row && row.classList) {
    if (armed) row.classList.add("is-swipe-armed")
    else row.classList.remove("is-swipe-armed")
  }
  const reveal = Math.min(SWIPE_WIDTH, Math.max(0, -clamped))
  const progress = reveal / SWIPE_WIDTH
  const gap = SWIPE_GAP * Math.min(1, reveal / 16)
  const blockWidth = Math.max(0, reveal - gap)
  const blockScale = SWIPE_SCALE_MIN + (1 - SWIPE_SCALE_MIN) * progress
  if (action && action.style) {
    setStyleValue(action, "width", `${blockWidth.toFixed(2)}px`)
    setStyleValue(action, "transform", `scaleX(${blockScale.toFixed(3)})`)
  }
  const inner = actionInner(action)
  if (inner && inner.style) {
    const contentWidth = Number(action && action.dataset && action.dataset.contentWidth) || 24
    const fit = Math.min(1, (blockWidth * 0.86) / contentWidth)
    const scale = fit * (armed ? 1.04 : 1)
    const opacity = Math.min(1, 0.2 + progress * 1.6)
    setStyleValue(inner, "transform", `scale(${scale.toFixed(3)})`)
    setStyleValue(inner, "opacity", opacity.toFixed(3))
  }
}

function openSwipeRow(row, action) {
  if (!row) return
  if (openSwipe && openSwipe !== row) closeSwipeRow(openSwipe)
  ensureSwipeAction(row)
  const target = action || directChild(row, "row-quote-action")
  syncActionLayout(row, target)
  clearOffset(row, target)
  row.classList.remove("is-swiping", "is-swipe-armed")
  row.classList.add("is-swipe-open")
  openSwipe = row
}

function closeSwipeRow(row) {
  if (!row) return
  row.classList.remove("is-swipe-open", "is-swiping", "is-swipe-armed")
  clearOffset(row, directChild(row, "row-quote-action"))
  if (openSwipe === row) openSwipe = null
}

export function closeRowSwipe() {
  if (openSwipe) closeSwipeRow(openSwipe)
  if (activeSwipe) cancelActiveSwipe()
}

function onPointerDown(event) {
  if (!event) return
  if (openSwipe) {
    const target = event.target
    if (target && typeof target.closest === "function" && target.closest(".row-quote-action")) return
    if (!openSwipe.contains || !openSwipe.contains(target)) closeSwipeRow(openSwipe)
    else if (!(target.closest && target.closest(".row-quote-btn"))) {
      closeSwipeRow(openSwipe)
      return
    }
  }
  if (activeSwipe) cancelActiveSwipe()
  const row = swipeAllowed(event)
  if (!row) return
  const host = typeof window !== "undefined" ? window : null
  const swipe = {
    row,
    pointerId: event.pointerId,
    startX: Number(event.clientX) || 0,
    startY: Number(event.clientY) || 0,
    startedAt: quoteNow(),
    axis: null,
    offset: 0,
    holdTimer: 0,
    action: null,
  }
  if (host && typeof host.setTimeout === "function") {
    swipe.holdTimer = host.setTimeout(() => {
      if (activeSwipe !== swipe) return
      swipe.holdTimer = 0
      swipe.cancelled = true
      if (swipe.axis === "x") cancelActiveSwipe()
    }, SWIPE_HOLD_MS)
  }
  activeSwipe = swipe
}

function onPointerMove(event) {
  if (!activeSwipe || !event || event.pointerId !== activeSwipe.pointerId) return
  const swipe = activeSwipe
  if (swipe.cancelled) return
  const dx = (Number(event.clientX) || 0) - swipe.startX
  const dy = (Number(event.clientY) || 0) - swipe.startY
  if (swipe.axis === null) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
    if (dy !== 0 && Math.abs(dy) >= Math.abs(dx) * 0.9) {
      cancelActiveSwipe()
      return
    }
    if (dx <= -SWIPE_START && Math.abs(dx) > Math.abs(dy) * 1.25) {
      swipe.axis = "x"
      clearHoldTimer(swipe)
      swipe.row.classList.add("is-swiping")
      swipe.action = ensureSwipeAction(swipe.row)
    } else if (dx > 0) {
      cancelActiveSwipe()
      return
    } else {
      return
    }
  }
  if (swipe.axis !== "x") return
  if (event.cancelable && typeof event.preventDefault === "function") event.preventDefault()
  swipe.offset = Math.max(-SWIPE_WIDTH, Math.min(0, dx))
  applyOffset(swipe.row, swipe.offset, swipe.action)
}

function onPointerUp(event) {
  if (!activeSwipe || !event || event.pointerId !== activeSwipe.pointerId) return
  const swipe = activeSwipe
  clearHoldTimer(swipe)
  activeSwipe = null
  if (swipe.axis !== "x") {
    if (swipe.cancelled || quoteNow() - swipe.startedAt >= SWIPE_HOLD_MS) swipeSuppressUntil = quoteNow() + 360
    return
  }
  const row = swipe.row
  row.classList.remove("is-swiping")
  swipeSuppressUntil = quoteNow() + 360
  if (event.type === "pointerup" && swipe.offset <= -SWIPE_WIDTH * 0.5) openSwipeRow(row, swipe.action)
  else closeSwipeRow(row)
}

function onClick(event) {
  if (event && quoteNow() < swipeSuppressUntil) {
    swipeSuppressUntil = 0
    if (typeof event.preventDefault === "function") event.preventDefault()
    if (typeof event.stopPropagation === "function") event.stopPropagation()
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
    return
  }
  if (!openSwipe || !event) return
  const target = event.target
  if (openSwipe.contains && openSwipe.contains(target)) {
    if (target && typeof target.closest === "function" && target.closest(".row-quote-action, .row-quote-btn")) return
    if (typeof event.preventDefault === "function") event.preventDefault()
    if (typeof event.stopPropagation === "function") event.stopPropagation()
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
    closeSwipeRow(openSwipe)
    return
  }
  closeSwipeRow(openSwipe)
}

function onKeyDown(event) {
  if (event && event.key === "Escape") closeRowSwipe()
}

function onScroll() {
  if (activeSwipe) cancelActiveSwipe()
  if (openSwipe) closeSwipeRow(openSwipe)
}

export function wireRowQuote() {
  if (swipeWired) return
  if (typeof document === "undefined" || !document || typeof document.addEventListener !== "function") return
  swipeWired = true
  document.addEventListener("pointerdown", onPointerDown, true)
  document.addEventListener("pointermove", onPointerMove, { capture: true, passive: false })
  document.addEventListener("pointerup", onPointerUp, true)
  document.addEventListener("pointercancel", onPointerUp, true)
  document.addEventListener("click", onClick, true)
  document.addEventListener("keydown", onKeyDown, true)
  document.addEventListener("scroll", onScroll, true)
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", onScroll)
  }
}
