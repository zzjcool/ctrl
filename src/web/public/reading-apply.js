import { els, state } from "./store.js"
import { scrollToBottom, stopStickToBottom, updateJumpPill } from "./scroll.js"
import { holdEarlierForRestore, releaseEarlierHold } from "./timeline-earlier.js"
import { pickRowForAnchor, positionKey, resolveReadingTarget } from "./reading-anchor.js"

const RESTORE_KEEPER_MS = 2600
const PROGRAMMATIC_GUARD_MS = 160
const SMOOTH_SYNC_MS = 140

let programmaticUntil = 0
let programmaticTop = null
let appliedKey = ""
let baselineKey = ""
let restoring = false
let restoreKeeper = null
let restoreObserver = null
let restoreRaf = 0
let restoreLoadHandler = null
let smoothRaf = 0
let smoothToken = 0

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

export function appliedKeyValue() {
  return appliedKey
}

export function baselineKeyValue() {
  return baselineKey
}

export function setAppliedKey(key) {
  appliedKey = typeof key === "string" ? key : ""
}

export function setBaselineKey(key) {
  baselineKey = typeof key === "string" ? key : ""
}

export function isRestoring() {
  return restoring
}

export function programmaticTopValue() {
  return programmaticTop
}

export function programmaticUntilValue() {
  return programmaticUntil
}

export function clearProgrammaticTop() {
  programmaticTop = null
}

export function resetProgrammaticInput() {
  programmaticUntil = 0
  programmaticTop = null
}

export function markProgrammatic() {
  programmaticUntil = nowMs() + PROGRAMMATIC_GUARD_MS
}

export function noteProgrammaticScroll(top) {
  programmaticUntil = nowMs() + PROGRAMMATIC_GUARD_MS
  if (typeof top === "number" && Number.isFinite(top)) {
    programmaticTop = top
    return
  }
  if (els.timeline && typeof els.timeline.scrollTop === "number") programmaticTop = els.timeline.scrollTop
}

export function setTimelineTop(timeline, value) {
  if (!timeline || !Number.isFinite(value)) return
  const style = timeline.style
  const previous = style && typeof style.scrollBehavior === "string" ? style.scrollBehavior : ""
  if (style && typeof style === "object") style.scrollBehavior = "auto"
  markProgrammatic()
  const next = Math.max(0, value)
  timeline.scrollTop = next
  if (style && typeof style === "object") style.scrollBehavior = previous
  state.lastTimelineScrollTop = programmaticTop = next
}

function rectTop(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return null
  const rect = node.getBoundingClientRect()
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.height)) return null
  return rect
}

function cancelSmoothApply() {
  if (smoothRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(smoothRaf)
  smoothRaf = 0
  smoothToken += 1
}

export function cancelSmooth() {
  cancelSmoothApply()
}

function stopRestoreLoop() {
  if (restoreRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(restoreRaf)
  restoreRaf = 0
  if (restoreObserver && typeof restoreObserver.disconnect === "function") restoreObserver.disconnect()
  restoreObserver = null
  if (restoreLoadHandler && els.rows && typeof els.rows.removeEventListener === "function") els.rows.removeEventListener("load", restoreLoadHandler, true)
  restoreLoadHandler = null
  restoreKeeper = null
}

export function finishRestore() {
  restoring = false
  cancelSmoothApply()
  stopRestoreLoop()
}

function alignKeeper() {
  if (!restoreKeeper || !restoring) return
  const timeline = els.timeline
  if (!timeline) return
  let node = restoreKeeper.node
  if (!node || node.isConnected === false) {
    const picked = pickRowForAnchor(els.rows, restoreKeeper.seq)
    if (picked.kind !== "row" || !picked.exact) {
      finishRestore()
      return
    }
    node = picked.info.node
    restoreKeeper.node = node
  }
  const rect = rectTop(node)
  if (!rect) return
  const box = typeof timeline.getBoundingClientRect === "function" ? timeline.getBoundingClientRect() : null
  if (!box || !Number.isFinite(box.top)) return
  const delta = rect.top - box.top + restoreKeeper.offsetRatio * rect.height
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.25) return
  setTimelineTop(timeline, Number(timeline.scrollTop) + delta)
}

function restoreTick() {
  restoreRaf = 0
  if (!restoring || !restoreKeeper) return
  if (nowMs() >= restoreKeeper.deadline) {
    finishRestore()
    return
  }
  alignKeeper()
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") restoreRaf = window.requestAnimationFrame(restoreTick)
}

function startRestoreKeeper(target) {
  restoreKeeper = { node: target.node, seq: target.seq, offsetRatio: target.offsetRatio, deadline: nowMs() + RESTORE_KEEPER_MS }
  if (typeof ResizeObserver === "function") {
    restoreObserver = new ResizeObserver(() => alignKeeper())
    if (els.rows && typeof restoreObserver.observe === "function") restoreObserver.observe(els.rows)
    if (els.timeline && typeof restoreObserver.observe === "function") restoreObserver.observe(els.timeline)
  }
  if (els.rows && typeof els.rows.addEventListener === "function") {
    restoreLoadHandler = () => alignKeeper()
    els.rows.addEventListener("load", restoreLoadHandler, true)
  }
  if (typeof document !== "undefined" && document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
    document.fonts.ready.then(() => alignKeeper())
  }
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") restoreRaf = window.requestAnimationFrame(restoreTick)
}

function prefersReducedMotion() {
  if (typeof window === "undefined" || !window || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function startSmoothApply(timeline, target) {
  if (prefersReducedMotion()) return false
  if (typeof document !== "undefined" && typeof document.hasFocus === "function" && document.hasFocus() === false) return false
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return false
  const from = Number(timeline.scrollTop) || 0
  if (Math.abs(target - from) < 1) return false
  cancelSmoothApply()
  const token = ++smoothToken
  const started = nowMs()
  const step = () => {
    smoothRaf = 0
    if (token !== smoothToken) return
    const progress = Math.min(1, Math.max(0, (nowMs() - started) / SMOOTH_SYNC_MS))
    const eased = 1 - (1 - progress) * (1 - progress)
    setTimelineTop(timeline, from + (target - from) * eased)
    if (progress < 1) smoothRaf = window.requestAnimationFrame(step)
  }
  smoothRaf = window.requestAnimationFrame(step)
  return true
}

function applyBottom(position) {
  releaseEarlierHold()
  state.stickToBottom = true
  state.pendingNewCount = 0
  scrollToBottom()
  updateJumpPill()
  appliedKey = positionKey(position)
  restoring = false
}

export function applyPositionToTimeline(position, options) {
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows) return false
  const keep = !options || options.keeper !== false
  const smooth = Boolean(options && options.smooth === true)
  finishRestore()
  restoring = true
  markProgrammatic()
  if (position.atBottom) {
    applyBottom(position)
    return true
  }
  stopStickToBottom()
  state.pendingNewCount = 0
  updateJumpPill()
  holdEarlierForRestore()
  const target = resolveReadingTarget(timeline, rows, position)
  if (target.kind === "bottom") {
    applyBottom(position)
    return true
  }
  appliedKey = positionKey(position)
  if (smooth && startSmoothApply(timeline, target.scrollTop)) {
    restoring = false
    return true
  }
  setTimelineTop(timeline, target.scrollTop)
  if (target.kind === "anchor" && keep) startRestoreKeeper(target)
  else restoring = false
  return true
}
