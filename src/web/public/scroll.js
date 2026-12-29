import { t } from "./i18n.js"
import { JUMP_PILL_MIN_ROWS, STICK_POLL_MS } from "./constants.js"
import { state, els } from "./store.js"

let settingsNotesFit = () => {}
let scheduleTaskMeasure = () => {}

const RESTICK_GAP_PX = 4
const STICK_SLACK_PX = 24
const FOLLOW_TAU_MS = 65
const FOLLOW_SETTLE_TAU_MS = 55
const FOLLOW_MAX_STEP_PX = 19
const FOLLOW_SNAP_PX = 0.35
const FOLLOW_CLAMP_SLACK_PX = 12

let stickObserver = null
let onBottomReached = null
let stickPoll = 0
let stickFrame = 0
let scrollFrame = 0
let scrollEpoch = 0
let viewportFrame = 0
let booting = true
let followRaf = 0
let followActive = false
let followY = 0
let followLastTs = 0
let followWrittenTop = null
let touchStartY = null
let smoothUntil = 0

function wallNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

function noteSmoothSettle(ms) {
  smoothUntil = wallNow() + (Number.isFinite(ms) ? Math.max(0, ms) : 1000)
}

function timelineGap() {
  return els.timeline.scrollHeight - els.timeline.clientHeight - els.timeline.scrollTop
}

function pillRowCount() {
  let count = 0
  for (const record of state.rows) {
    const node = record && record.el
    if (!node || node.parentNode !== els.rows) continue
    if (node.classList && node.classList.contains("row-pending")) continue
    if (node.classList && node.classList.contains("row-optimistic")) continue
    count += 1
  }
  if (state.partialEl && state.partialEl.row.parentNode === els.rows) count += 1
  return count
}

function pillAnchorRow() {
  if (pillRowCount() < JUMP_PILL_MIN_ROWS) return null
  if (state.partialEl && state.partialEl.row.parentNode === els.rows) return state.partialEl.row
  if (state.thinkingEl && state.thinkingEl.row.parentNode === els.rows) return state.thinkingEl.row
  for (let index = state.rows.length - 1; index >= 0; index -= 1) {
    const record = state.rows[index]
    const node = record && record.el
    if (!node || node.parentNode !== els.rows) continue
    if (node.classList && !node.classList.contains("row")) continue
    if (node.classList && node.classList.contains("row-pending")) continue
    return node
  }
  return null
}

function measurePillAnchorTop(scrollTop) {
  const box = els.timeline
  if (!box || typeof box.getBoundingClientRect !== "function") return null
  const row = pillAnchorRow()
  if (!row || typeof row.getBoundingClientRect !== "function") return null
  const rowRect = row.getBoundingClientRect()
  const boxRect = box.getBoundingClientRect()
  return rowRect.top - boxRect.top + scrollTop
}

function pillAnchorTop(scrollTop) {
  if (typeof state.pillAnchorTop !== "number") state.pillAnchorTop = measurePillAnchorTop(scrollTop)
  return state.pillAnchorTop
}

function invalidatePillAnchor() {
  state.pillAnchorTop = null
}

function onRowToggle() {
  invalidatePillAnchor()
  scheduleJumpPill()
}

function jumpPillWanted() {
  const box = els.timeline
  if (!box) return false
  const scrollTop = box.scrollTop
  const clientHeight = box.clientHeight
  if (!clientHeight) return false
  if (box.scrollHeight - clientHeight - scrollTop <= RESTICK_GAP_PX) return false
  const anchorTop = pillAnchorTop(scrollTop)
  if (typeof anchorTop !== "number") return false
  return scrollTop + clientHeight <= anchorTop
}

function updateJumpPill() {
  if (!els.jumpPill) return
  const pending = state.pendingNewCount > 0 ? state.pendingNewCount : 0
  const hidden = state.stickToBottom || !jumpPillWanted()
  const label = pending > 0 ? t("scroll.0-new-messages", [pending]) : ""
  if (els.jumpPill.hidden !== hidden) els.jumpPill.hidden = hidden
  if (els.jumpPillCount.textContent !== label) els.jumpPillCount.textContent = label
}

function scheduleJumpPill() {
  if (state.jumpPillFrame) return
  state.jumpPillFrame = window.requestAnimationFrame(() => {
    state.jumpPillFrame = 0
    updateJumpPill()
  })
}

function onViewportResize() {
  invalidatePillAnchor()
  if (viewportFrame) return
  viewportFrame = window.requestAnimationFrame(() => {
    viewportFrame = 0
    if (state.jobCards.length) scheduleTaskMeasure()
    updateJumpPill()
    if (typeof settingsNotesFit === "function") settingsNotesFit()
  })
}

function watchViewportSize() {
  window.addEventListener("orientationchange", onViewportResize, { passive: true })
  if (!window.visualViewport) return
  window.visualViewport.addEventListener("resize", onViewportResize, { passive: true })
}

function scrollToBottom() {
  resetSmoothFollow()
  if (stickFrame) {
    window.cancelAnimationFrame(stickFrame)
    stickFrame = 0
  }
  const timeline = els.timeline
  if (!timeline) return
  const target = timeline.scrollHeight
  const bottom = Math.max(0, (Number(target) || 0) - (Number(timeline.clientHeight) || 0))
  if (typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic(bottom)
  timeline.scrollTop = target
  state.lastTimelineScrollTop = target
  state.lastScrollActual = bottom
}

function stopStickToBottom() {
  state.stickToBottom = false
  if (stickPoll) {
    window.clearInterval(stickPoll)
    stickPoll = 0
  }
  if (stickFrame) {
    window.cancelAnimationFrame(stickFrame)
    stickFrame = 0
  }
  if (scrollFrame) {
    window.cancelAnimationFrame(scrollFrame)
    scrollFrame = 0
  }
  resetSmoothFollow()
  updateJumpPill()
}

function followReducedMotion() {
  if (typeof window === "undefined" || !window || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function followMotionAvailable() {
  if (typeof window === "undefined" || !window) return false
  if (typeof window.matchMedia !== "function") return false
  return !followReducedMotion()
}

function smoothStreaming() {
  if (state.sending === true) return true
  if (state.turn && state.turn.running === true) return true
  if (state.partialEl && state.partialEl.row) return true
  if (state.thinkingEl && state.thinkingEl.row) return true
  if (Array.isArray(state.optimisticRows) && state.optimisticRows.length > 0) return true
  return false
}

function smoothEligible() {
  if (!els.timeline || !els.rows) return false
  if (booting || !state.stickToBottom) return false
  if (typeof document !== "undefined" && document && document.hidden === true) return false
  if (!followMotionAvailable()) return false
  return smoothStreaming() || wallNow() < smoothUntil
}

function clearFollowStyle() {
  const rows = els.rows
  if (!rows || !rows.style) return
  if (rows.style.transform) rows.style.transform = ""
  if (rows.style.willChange) rows.style.willChange = ""
}

function resetSmoothFollow() {
  if (followRaf) {
    if (typeof window !== "undefined" && window && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(followRaf)
    followRaf = 0
  }
  const rows = els.rows
  if (followActive || (rows && rows.style && (rows.style.transform || rows.style.willChange))) clearFollowStyle()
  followActive = false
  followY = 0
  followLastTs = 0
  followWrittenTop = null
}

function scheduleFollowFrame() {
  if (followRaf) return
  if (typeof window === "undefined" || !window || typeof window.requestAnimationFrame !== "function") return
  followRaf = window.requestAnimationFrame(followFrame)
}

function followTarget() {
  const timeline = els.timeline
  if (!timeline) return null
  const height = Number(timeline.scrollHeight)
  const client = Number(timeline.clientHeight)
  if (!Number.isFinite(height) || !Number.isFinite(client)) return null
  return Math.max(0, height - client)
}

function writeFollowPosition(value) {
  const timeline = els.timeline
  const rows = els.rows
  const top = Math.floor(value + 0.00001)
  const frac = value - top
  if (followWrittenTop !== top) {
    if (typeof window !== "undefined" && window && typeof window.__ctrlReadingProgrammatic === "function") {
      try {
        window.__ctrlReadingProgrammatic(top)
      } catch {}
    }
    if (timeline) timeline.scrollTop = top
    followWrittenTop = top
    state.lastTimelineScrollTop = top
    delete state.lastScrollActual
  }
  if (rows && rows.style) {
    const next = frac > 0.001 ? `translate3d(0,${(-frac).toFixed(3)}px,0)` : ""
    if (rows.style.transform !== next) rows.style.transform = next
    if (next !== "") {
      if (rows.style.willChange !== "transform") rows.style.willChange = "transform"
    } else if (rows.style.willChange === "transform") {
      rows.style.willChange = ""
    }
  }
  followY = value
}

function finishFollow(target) {
  const timeline = els.timeline
  const top = Math.max(0, Math.round(Number(target) || 0))
  if (timeline && followWrittenTop !== top) {
    if (typeof window !== "undefined" && window && typeof window.__ctrlReadingProgrammatic === "function") {
      try {
        window.__ctrlReadingProgrammatic(top)
      } catch {}
    }
    timeline.scrollTop = top
    state.lastTimelineScrollTop = top
    delete state.lastScrollActual
  }
  clearFollowStyle()
  followActive = false
  followY = top
  followWrittenTop = top
  followLastTs = 0
}

function followStep(dt, tau, target) {
  const delta = target - followY
  if (delta <= 0) return
  const k = 1 - Math.exp(-Math.max(0, dt) / tau)
  let step = delta * k
  if (step > FOLLOW_MAX_STEP_PX) step = FOLLOW_MAX_STEP_PX
  if (step > delta) step = delta
  followY += step
  if (target - followY < 0.04) followY = target
}

function followSelectionActive() {
  try {
    if (typeof window === "undefined" || !window || typeof window.getSelection !== "function") return false
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed === true) return false
    const text = typeof selection.toString === "function" ? String(selection.toString()) : ""
    if (text === "") return false
    const rows = els.rows
    const inside = (node) => Boolean(node && rows && (node === rows || (typeof rows.contains === "function" && rows.contains(node))))
    return inside(selection.anchorNode) || inside(selection.focusNode)
  } catch {
    return false
  }
}

function followSurfaceBusy() {
  if (typeof document === "undefined" || !document) return false
  const body = document.body
  if (body && body.classList) {
    if (body.classList.contains("panel-open") || body.classList.contains("sheet-open") || body.classList.contains("preview-sheet-open")) return true
  }
  if (typeof document.getElementById === "function") {
    const panel = document.getElementById("preview-panel")
    if (panel && panel.hidden === false && panel.classList && panel.classList.contains("is-open")) return true
  }
  if (typeof document.querySelector === "function" && document.querySelector('[role="dialog"][aria-modal="true"]:not([hidden])')) return true
  return false
}

function followFrame(stamp) {
  followRaf = 0
  const timeline = els.timeline
  if (!timeline) {
    resetSmoothFollow()
    return
  }
  if (!state.stickToBottom) {
    resetSmoothFollow()
    return
  }
  if (typeof document !== "undefined" && document && document.hidden === true) {
    followLastTs = 0
    return
  }
  const live = smoothStreaming()
  if (!followActive && !smoothEligible()) return
  if (!followActive) {
    followActive = true
    followY = Number(timeline.scrollTop) || 0
    followWrittenTop = Math.floor(followY)
    followLastTs = 0
  }
  if (followReducedMotion()) {
    const direct = followTarget()
    if (direct === null) resetSmoothFollow()
    else finishFollow(direct)
    return
  }
  const target = followTarget()
  if (target === null) {
    resetSmoothFollow()
    return
  }
  const current = Number(timeline.scrollTop) || 0
  if (followWrittenTop !== null && Math.abs(current - followWrittenTop) > 0.51) {
    const drop = followWrittenTop - current
    if (current < followWrittenTop - 0.5 && target - current > 1.5 && live && drop > FOLLOW_CLAMP_SLACK_PX) {
      stopStickToBottom()
      return
    }
    followY = current > target ? target : current
    followWrittenTop = Math.floor(current)
    state.lastTimelineScrollTop = current
    delete state.lastScrollActual
  }
  if (followSelectionActive() || followSurfaceBusy()) {
    followLastTs = 0
    scheduleFollowFrame()
    return
  }
  const now = Number.isFinite(stamp) ? stamp : Date.now()
  let dt = followLastTs > 0 && now > followLastTs ? now - followLastTs : 1000 / 60
  if (dt > 250) dt = 250
  followLastTs = now
  if (target < followY - 0.01) followY = target
  followStep(dt, live ? FOLLOW_TAU_MS : FOLLOW_SETTLE_TAU_MS, target)
  if (!live && Math.abs(target - followY) <= FOLLOW_SNAP_PX) {
    finishFollow(target)
    return
  }
  if (followY > target) followY = target
  writeFollowPosition(followY)
  if (live || followActive) scheduleFollowFrame()
}

function notifyBottomReached() {
  if (typeof onBottomReached === "function") onBottomReached()
}

function jumpToLatest() {
  state.pendingNewCount = 0
  state.stickToBottom = true
  scrollToBottom()
  watchTimelineGrowth()
  notifyBottomReached()
  updateJumpPill()
}

function stickOnce() {
  if (!state.stickToBottom) return
  scrollToBottom()
}

function scheduleStickToBottom() {
  if (booting || !state.stickToBottom || stickFrame) return
  if (followActive || smoothEligible()) {
    scheduleFollowFrame()
    return
  }
  const epoch = scrollEpoch
  stickFrame = window.requestAnimationFrame(() => {
    stickFrame = 0
    if (epoch !== scrollEpoch) {
      scheduleStickToBottom()
      return
    }
    stickOnce()
  })
}

function noteTimelineScroll(event) {
  scrollEpoch += 1
  const synthetic = Boolean(event && event.isTrusted === false)
  if (synthetic) {
    if (scrollFrame) {
      window.cancelAnimationFrame(scrollFrame)
      scrollFrame = 0
    }
    processTimelineScroll()
    return
  }
  if (typeof document !== "undefined" && document.hidden === true) {
    if (scrollFrame) {
      window.cancelAnimationFrame(scrollFrame)
      scrollFrame = 0
    }
    processTimelineScroll()
    return
  }
  if (scrollFrame) return
  scrollFrame = window.requestAnimationFrame(processTimelineScroll)
}

function processTimelineScroll() {
  scrollFrame = 0
  const timeline = els.timeline
  if (!timeline) return
  const top = timeline.scrollTop
  const anchor = typeof state.lastScrollActual === "number" ? state.lastScrollActual : state.lastTimelineScrollTop
  const delta = top - anchor
  delete state.lastScrollActual
  if (delta === 0 && state.stickToBottom) {
    state.lastTimelineScrollTop = top
    updateJumpPill()
    return
  }
  const gap = timelineGap()
  const clampDrop = followActive && followWrittenTop !== null ? followWrittenTop - top : Infinity
  const clamp = followActive && state.stickToBottom && clampDrop <= FOLLOW_CLAMP_SLACK_PX
  if (delta < 0 && gap > STICK_SLACK_PX && !clamp) {
    stopStickToBottom()
  } else if (clamp && delta < 0) {
    followY = top
    followWrittenTop = Math.floor(top)
    scheduleFollowFrame()
  } else if (!state.stickToBottom && delta > 0 && gap <= RESTICK_GAP_PX) {
    state.stickToBottom = true
    state.pendingNewCount = 0
    watchTimelineGrowth()
    notifyBottomReached()
  }
  state.lastTimelineScrollTop = top
  updateJumpPill()
}

function watchTimelineGrowth() {
  if (typeof ResizeObserver === "function") {
    if (!stickObserver) {
      stickObserver = new ResizeObserver(() => scheduleStickToBottom())
      stickObserver.observe(els.rows)
    }
    return
  }
  if (!stickPoll && state.stickToBottom) {
    stickPoll = window.setInterval(scheduleStickToBottom, STICK_POLL_MS)
  }
}

let frameObserver = null

function watchTimelineFrame() {
  if (typeof ResizeObserver !== "function" || !els.timeline) return
  if (frameObserver) return
  frameObserver = new ResizeObserver(() => {
    if (booting || !state.stickToBottom) return
    if (followActive || smoothEligible()) {
      scheduleFollowFrame()
      return
    }
    stickOnce()
  })
  frameObserver.observe(els.timeline)
}

export {
  invalidatePillAnchor,
  scheduleStickToBottom,
  scrollToBottom,
  jumpToLatest,
  noteTimelineScroll,
  noteSmoothSettle,
  onRowToggle,
  onViewportResize,
  watchViewportSize,
  watchTimelineGrowth,
  watchTimelineFrame,
  updateJumpPill,
  stopStickToBottom,
  setBooting,
  stickObserver,
}

function setBooting(value) {
  booting = value
}

export function wireScroll(deps) {
  ({ settingsNotesFit, scheduleTaskMeasure } = deps)
  if (typeof deps.onBottomReached === "function") onBottomReached = deps.onBottomReached
  watchTimelineFrame()
  if (els.timeline && typeof els.timeline.addEventListener === "function") {
    els.timeline.addEventListener("wheel", (event) => {
      if (!event || event.isTrusted !== true) return
      if (Number(event.deltaY) < 0 && state.stickToBottom) stopStickToBottom()
    }, { passive: true })
    els.timeline.addEventListener("touchstart", (event) => {
      const touch = event && event.touches && event.touches.length ? event.touches[0] : null
      touchStartY = touch ? Number(touch.clientY) : null
    }, { passive: true })
    els.timeline.addEventListener("touchmove", (event) => {
      if (!event || event.isTrusted !== true || !state.stickToBottom) return
      const touch = event.touches && event.touches.length ? event.touches[0] : null
      const y = touch ? Number(touch.clientY) : null
      if (touchStartY !== null && y !== null && Number.isFinite(y) && y - touchStartY > 4) stopStickToBottom()
    }, { passive: true })
    const clearTouch = () => {
      touchStartY = null
    }
    els.timeline.addEventListener("touchend", clearTouch, { passive: true })
    els.timeline.addEventListener("touchcancel", clearTouch, { passive: true })
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden !== true) {
        if (state.stickToBottom && (followActive || smoothEligible())) scheduleFollowFrame()
        return
      }
      followLastTs = 0
      if (!scrollFrame) return
      window.cancelAnimationFrame(scrollFrame)
      scrollFrame = 0
      processTimelineScroll()
    })
  }
}
