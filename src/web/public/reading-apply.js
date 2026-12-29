import { els, state } from "./store.js"
import { scrollToBottom, stopStickToBottom, updateJumpPill } from "./scroll.js"
import { adoptViewportAnchor, holdEarlierForRestore, loadEarlier, noteProgrammaticTop, releaseEarlierHold } from "./timeline-earlier.js"
import { countUnreadRows, effectiveSeenSeq, pickRowForAnchor, positionKey, resolveReadingTarget } from "./reading-anchor.js"
import { markReadingAtBottom, readingBaselineSeen, refreshReadingUnreadCount, resetReadingProgress } from "./reading-progress.js"
import { smoothFollowDuration, smoothFollowEase, smoothFollowMaxStep } from "./reading-smooth.js"

const RESTORE_KEEPER_MS = 2600
const PROGRAMMATIC_GUARD_MS = 160

let programmaticUntil = 0
let programmaticTop = null
let appliedKey = ""
let baselineKey = ""
let restoring = false
let restoreKeeper = null
let restoreObserver = null
let restoreRaf = 0
let restoreLoadHandler = null
let unreadSeenSeq = null
let unreadClampTimer = 0
let unreadClampRetries = 0
let smoothFollow = null
let smoothRaf = 0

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
  noteProgrammaticTop(next)
}

function prefersReducedMotion() {
  if (typeof window === "undefined" || !window || typeof window.matchMedia !== "function") return true
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function stopSmoothFrame() {
  if (smoothRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(smoothRaf)
  smoothRaf = 0
}

function smoothViewportHeight(timeline) {
  const height = Number(timeline && timeline.clientHeight)
  if (Number.isFinite(height) && height > 0) return height
  const inner = typeof window !== "undefined" && window ? Number(window.innerHeight) : NaN
  return Number.isFinite(inner) && inner > 0 ? inner : 600
}

function smoothTarget(position, timeline, rows) {
  if (!position || !timeline || !rows) return null
  if (position.atBottom === true) {
    const maxTop = Math.max(0, Number(timeline.scrollHeight) - Number(timeline.clientHeight))
    return Number.isFinite(maxTop) ? { kind: "bottom", scrollTop: maxTop } : null
  }
  const target = resolveReadingTarget(timeline, rows, position)
  if (!target || !Number.isFinite(target.scrollTop)) return null
  return target
}

function isBottomTarget(position, target) {
  return Boolean(position && (position.atBottom === true || (target && target.kind === "bottom")))
}

export function cancelSmoothFollow() {
  const active = smoothFollow !== null
  stopSmoothFrame()
  if (!active) return false
  smoothFollow = null
  releaseEarlierHold()
  restoring = false
  updateJumpPill()
  return true
}

export function isSmoothFollowing() {
  return smoothFollow !== null
}

export function finishSmoothFollow() {
  const anim = smoothFollow
  if (!anim) return false
  smoothFollow = null
  stopSmoothFrame()
  const timeline = els.timeline
  const rows = els.rows
  const position = anim.position
  if (!timeline || !rows || !position) {
    releaseEarlierHold()
    restoring = false
    return false
  }
  const target = smoothTarget(position, timeline, rows) || { kind: "none", scrollTop: Number(timeline.scrollTop) || 0 }
  if (isBottomTarget(position, target)) {
    clearUnreadLock()
    releaseEarlierHold()
    state.stickToBottom = true
    state.pendingNewCount = 0
    appliedKey = positionKey(position)
    scrollToBottom()
    markReadingAtBottom()
    updateJumpPill()
    restoring = false
    return true
  }
  setTimelineTop(timeline, target.scrollTop)
  hideUnreadBelowFold(timeline, rows, position, target)
  adoptViewportAnchor()
  releaseEarlierHold()
  appliedKey = positionKey(position)
  restoring = false
  updateJumpPill()
  return true
}

function startSmoothFollow(position, target, options) {
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows || !position || !target) return false
  const current = Number(timeline.scrollTop)
  const targetTop = Number(target.scrollTop)
  const distance = Math.abs(targetTop - current)
  if (!Number.isFinite(distance) || distance <= 1) return false
  const viewportHeight = smoothViewportHeight(timeline)
  const duration = smoothFollowDuration(distance, viewportHeight)
  if (!(duration > 0)) return false
  stopSmoothFrame()
  smoothFollow = {
    position, bottom: isBottomTarget(position, target), startTop: current, current, targetTop,
    startedAt: nowMs(), duration, maxStep: smoothFollowMaxStep(viewportHeight), guard: options && typeof options.smoothGuard === "function" ? options.smoothGuard : null,
  }
  if (smoothFollow.bottom) {
    clearUnreadLock()
    releaseEarlierHold()
    state.stickToBottom = false
    state.pendingNewCount = 0
    updateJumpPill()
  } else {
    clearUnreadLock()
    stopStickToBottom()
    state.pendingNewCount = 0
    updateJumpPill()
    holdEarlierForRestore()
  }
  appliedKey = positionKey(position)
  markProgrammatic()
  smoothRaf = window.requestAnimationFrame(smoothFollowTick)
  return true
}

function smoothFollowTick() {
  smoothRaf = 0
  const anim = smoothFollow
  if (!anim) return
  const action = anim.guard ? anim.guard() : "continue"
  if (action === "finish") {
    finishSmoothFollow()
    return
  }
  if (action !== "continue") {
    cancelSmoothFollow()
    return
  }
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows) {
    cancelSmoothFollow()
    return
  }
  if (typeof document !== "undefined" && document && document.hidden === true) {
    finishSmoothFollow()
    return
  }
  if (prefersReducedMotion()) {
    finishSmoothFollow()
    return
  }
  const target = smoothTarget(anim.position, timeline, rows)
  if (!target) {
    cancelSmoothFollow()
    return
  }
  anim.targetTop = Number(target.scrollTop)
  anim.bottom = isBottomTarget(anim.position, target)
  const duration = anim.duration > 0 ? anim.duration : smoothFollowDuration(Math.abs(anim.targetTop - anim.current), smoothViewportHeight(timeline))
  const elapsed = Math.max(0, nowMs() - anim.startedAt)
  const eased = smoothFollowEase(duration > 0 ? elapsed / duration : 1)
  let next = anim.startTop + (anim.targetTop - anim.startTop) * eased
  const delta = next - anim.current
  if (Math.abs(delta) > anim.maxStep) next = anim.current + Math.sign(delta) * anim.maxStep
  if (elapsed >= duration && Math.abs(anim.targetTop - next) <= 0.75) {
    finishSmoothFollow()
    return
  }
  setTimelineTop(timeline, next)
  anim.current = next
  smoothRaf = window.requestAnimationFrame(smoothFollowTick)
}

function rectTop(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return null
  const rect = node.getBoundingClientRect()
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.height)) return null
  return rect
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

function applyBottom(position) {
  clearUnreadLock()
  releaseEarlierHold()
  state.stickToBottom = true
  state.pendingNewCount = 0
  scrollToBottom()
  markReadingAtBottom()
  updateJumpPill()
  appliedKey = positionKey(position)
  restoring = false
}

function hideUnreadRows(timeline, rows, seen, target) {
  if (seen === null || !rows || typeof rows.querySelectorAll !== "function") return
  const box = typeof timeline.getBoundingClientRect === "function" ? timeline.getBoundingClientRect() : null
  if (!box || !Number.isFinite(box.top) || !Number.isFinite(box.bottom)) return
  let minTop = null
  for (const node of rows.querySelectorAll(".row[data-seq]")) {
    if (!node || node.classList.contains("row-pending") || node.classList.contains("row-optimistic") || node.classList.contains("row-partial")) continue
    const seq = Number(node.dataset && node.dataset.seq)
    if (!Number.isInteger(seq) || seq <= seen) continue
    const rect = typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null
    if (!rect || rect.height <= 0.5) continue
    if (rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    if (minTop === null || rect.top < minTop) minTop = rect.top
  }
  if (minTop === null) return
  const overflow = box.bottom - minTop + 16
  if (overflow <= 0.5) return
  setTimelineTop(timeline, Number(timeline.scrollTop) - overflow)
  if (target && target.kind === "anchor" && target.node && typeof target.node.getBoundingClientRect === "function") {
    const anchorRect = target.node.getBoundingClientRect()
    if (anchorRect && anchorRect.height > 0.5) target.offsetRatio -= overflow / anchorRect.height
  }
}

function hideUnreadBelowFold(timeline, rows, position, target) {
  hideUnreadRows(timeline, rows, effectiveSeenSeq(position), target)
}

export async function ensureReadingAnchorLoaded(position) {
  const seq = position && position.anchor ? Number(position.anchor.seq) : NaN
  if (!Number.isInteger(seq)) return false
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const picked = pickRowForAnchor(els.rows, seq)
    if (picked.kind === "row" && picked.exact) return true
    if (picked.kind !== "row" || picked.info.seq <= seq) return false
    if (state.exhausted === true || typeof state.oldest !== "number" || state.oldest <= 0) return false
    releaseEarlierHold()
    if (!(await loadEarlier())) return false
  }
  return false
}

function cancelUnreadClamp() {
  if (unreadClampTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(unreadClampTimer)
  unreadClampTimer = 0
  unreadClampRetries = 0
}

function scheduleUnreadClamp(delay) {
  if (unreadClampTimer || unreadClampRetries <= 0) return
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  unreadClampTimer = window.setTimeout(() => {
    unreadClampTimer = 0
    unreadClampRetries -= 1
    if (unreadSeenSeq === null || restoring || state.stickToBottom) return
    if (!els.timeline || !els.rows) return
    hideUnreadRows(els.timeline, els.rows, unreadSeenSeq, null)
    adoptViewportAnchor()
    scheduleUnreadClamp(140)
  }, Math.max(0, delay))
}

export function clearUnreadLock() {
  unreadSeenSeq = null
  cancelUnreadClamp()
}

export function clampPendingUnread() {
  if (unreadSeenSeq === null || restoring || state.stickToBottom) return
  if (!els.timeline || !els.rows) return
  hideUnreadRows(els.timeline, els.rows, unreadSeenSeq, null)
  adoptViewportAnchor()
  unreadClampRetries = Math.max(unreadClampRetries, 2)
  scheduleUnreadClamp(60)
}

export function applyPositionToTimeline(position, options) {
  clearUnreadLock()
  resetReadingProgress(readingBaselineSeen(position))
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows) return false
  const keep = !options || options.keeper !== false
  const detached = Boolean(options && options.detached === true)
  finishRestore()
  const smoothRequested = Boolean(options && options.smooth === true) && !detached && !keep
  if (smoothRequested && typeof window !== "undefined" && window && typeof window.requestAnimationFrame === "function" && !prefersReducedMotion() && !(typeof document !== "undefined" && document && document.hidden === true)) {
    const target = smoothTarget(position, timeline, rows)
    if (startSmoothFollow(position, target, options)) return true
  }
  cancelSmoothFollow()
  restoring = true
  markProgrammatic()
  if (position.atBottom && !detached) {
    applyBottom(position)
    return true
  }
  stopStickToBottom()
  state.pendingNewCount = 0
  updateJumpPill()
  if (keep) holdEarlierForRestore()
  const target = resolveReadingTarget(timeline, rows, position)
  if (target.kind === "bottom") {
    if (detached) {
      restoring = false
      return false
    }
    applyBottom(position)
    return true
  }
  appliedKey = positionKey(position)
  setTimelineTop(timeline, target.scrollTop)
  if (position.atBottom !== true) hideUnreadBelowFold(timeline, rows, position, target)
  if (!keep) adoptViewportAnchor()
  if (target.kind === "anchor" && keep) startRestoreKeeper(target)
  else restoring = false
  return true
}

export function applyUnreadPosition(position, options) {
  cancelSmoothFollow()
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows || !position) return false
  let applied = false
  if (position.anchor) {
    applied = applyPositionToTimeline({ ...position, atBottom: false }, { keeper: Boolean(options && options.keeper === true), detached: true })
  }
  if (!applied) {
    finishRestore()
    stopStickToBottom()
  }
  state.stickToBottom = false
  const seen = effectiveSeenSeq(position)
  unreadSeenSeq = seen
  resetReadingProgress(seen)
  unreadClampRetries = 4
  scheduleUnreadClamp(60)
  const unread = countUnreadRows(rows, seen)
  state.pendingNewCount = Math.max(1, unread)
  refreshReadingUnreadCount()
  appliedKey = positionKey(position)
  updateJumpPill()
  return applied
}
