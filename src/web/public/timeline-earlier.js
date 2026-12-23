import { api } from "./api.js"
import { NEAR_TOP_PX, TAIL } from "./constants.js"
import { numberOf } from "./time-format.js"
import { state, els } from "./store.js"

const RETRY_BASE_MS = 800
const RETRY_MAX_MS = 8000

let prependEvents = () => {}
let updateHead = () => {}
let wired = false
let checkFrame = 0
let retryTimer = 0
let backoffMs = 0
let retryReady = false

function canLoadEarlier() {
  return state.loaded === true && state.stickToBottom !== true && state.exhausted !== true && typeof state.oldest === "number" && state.oldest > 0
}

function nearTimelineTop() {
  const box = els.timeline
  if (!box) return false
  return box.scrollTop <= NEAR_TOP_PX
}

function topEdge(box) {
  if (!box || typeof box.getBoundingClientRect !== "function") return 0
  const rect = box.getBoundingClientRect()
  return rect && typeof rect.top === "number" ? rect.top : 0
}

function visibleRow(box) {
  if (!box) return null
  const host = els.rows
  const children = host && host.children ? host.children : []
  const rect = typeof box.getBoundingClientRect === "function" ? box.getBoundingClientRect() : null
  const top = rect && typeof rect.top === "number" ? rect.top : 0
  const bottom = rect && typeof rect.bottom === "number" ? rect.bottom : top + (box.clientHeight || 0)
  for (let index = 0; index < children.length; index += 1) {
    const node = typeof children.item === "function" ? children.item(index) : children[index]
    if (!node || typeof node.getBoundingClientRect !== "function") continue
    if (node.classList && typeof node.classList.contains === "function" && node.classList.contains("sep")) continue
    const rowRect = node.getBoundingClientRect()
    if (!rowRect) continue
    if (rowRect.bottom > top + 0.5 && rowRect.top < bottom) return { node, top: rowRect.top - top }
  }
  return null
}

function measureAnchor() {
  const box = els.timeline
  if (!box) return null
  return {
    anchor: visibleRow(box),
    scrollTop: box.scrollTop,
    scrollHeight: box.scrollHeight,
  }
}

function jumpScrollTop(box, value) {
  if (!box || !Number.isFinite(value)) return
  const style = box.style
  const hasStyle = style && typeof style === "object"
  const previous = hasStyle ? style.scrollBehavior : ""
  if (hasStyle) style.scrollBehavior = "auto"
  box.scrollTop = value
  if (hasStyle) style.scrollBehavior = previous
}

function restoreAnchor(snapshot) {
  const box = els.timeline
  if (!box || !snapshot) return
  const anchor = snapshot.anchor
  const usable =
    anchor &&
    anchor.node &&
    !(typeof anchor.node.isConnected === "boolean" && anchor.node.isConnected === false) &&
    typeof anchor.node.getBoundingClientRect === "function" &&
    typeof box.getBoundingClientRect === "function"
  if (usable) {
    const delta = anchor.node.getBoundingClientRect().top - topEdge(box) - anchor.top
    if (Number.isFinite(delta) && delta !== 0) jumpScrollTop(box, box.scrollTop + delta)
    return
  }
  const delta = box.scrollHeight - snapshot.scrollHeight
  if (Number.isFinite(delta) && delta !== 0) jumpScrollTop(box, snapshot.scrollTop + delta)
}

function clearRetryTimer() {
  if (!retryTimer) return
  if (typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(retryTimer)
  retryTimer = 0
}

function scheduleRetry() {
  if (retryTimer) return
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  retryTimer = window.setTimeout(() => {
    retryTimer = 0
    retryReady = true
    maybeLoadEarlier()
  }, backoffMs)
}

function scheduleEarlierCheck() {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
  if (checkFrame) return
  checkFrame = window.requestAnimationFrame(() => {
    checkFrame = 0
    maybeLoadEarlier()
  })
}

function maybeLoadEarlier() {
  if (!canLoadEarlier() || !nearTimelineTop()) return
  if (state.loadingEarlier === true || retryTimer) return
  if (backoffMs > 0 && !retryReady) {
    scheduleRetry()
    return
  }
  void loadEarlier()
}

function failPage() {
  backoffMs = backoffMs === 0 ? RETRY_BASE_MS : Math.min(backoffMs * 2, RETRY_MAX_MS)
  retryReady = false
  scheduleRetry()
}

async function loadEarlier() {
  if (!canLoadEarlier() || state.loadingEarlier === true) return false
  const before = state.oldest
  const hadCount = state.eventCount
  state.loadingEarlier = true
  let ok = false
  try {
    const data = await api(`/events?before=${before}&tail=${TAIL}&view=conversation`)
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    const events = Array.isArray(data && data.events) ? data.events : []
    backoffMs = 0
    retryReady = false
    clearRetryTimer()
    if (!events.length) {
      state.exhausted = true
    } else {
      const snapshot = measureAnchor()
      prependEvents(events, { preserveScroll: true })
      restoreAnchor(snapshot)
      if (state.oldest === null || state.oldest >= before) state.exhausted = true
    }
    ok = true
  } catch {
    failPage()
  } finally {
    state.loadingEarlier = false
    if (ok && state.eventCount !== hadCount) updateHead()
    if (ok) scheduleEarlierCheck()
  }
  return ok
}

function onEarlierKey(event) {
  if (!event || (event.key !== "Home" && event.key !== "PageUp")) return
  const target = event.target && typeof event.target.closest === "function" ? event.target : null
  if (target && target.closest("input, textarea, [contenteditable]")) return
  scheduleEarlierCheck()
}

function wireEarlier(deps) {
  prependEvents = deps.prependEvents
  updateHead = typeof deps.updateHead === "function" ? deps.updateHead : updateHead
  if (wired) return
  wired = true
  const timeline = els.timeline
  if (timeline && typeof timeline.addEventListener === "function") {
    timeline.addEventListener("scroll", scheduleEarlierCheck, { passive: true })
  }
  const doc = deps.document ?? (typeof document === "undefined" ? null : document)
  if (doc && typeof doc.addEventListener === "function") doc.addEventListener("keydown", onEarlierKey)
}

export { loadEarlier, scheduleEarlierCheck, wireEarlier }
