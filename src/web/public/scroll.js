import { JUMP_PILL_MIN_ROWS, STICK_POLL_MS } from "./constants.js"
import { state, els } from "./store.js"

let settingsNotesFit = () => {}
let scheduleTaskMeasure = () => {}

const RESTICK_GAP_PX = 4
const STICK_SLACK_PX = 24

let stickObserver = null
let stickPoll = 0
let stickFrame = 0
let booting = true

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
  const label = pending > 0 ? `${pending} 条新消息 · ` : ""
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
  if (state.jobCards.length) scheduleTaskMeasure()
  invalidatePillAnchor()
  scheduleJumpPill()
  if (typeof settingsNotesFit === "function") settingsNotesFit()
}

function watchViewportSize() {
  window.addEventListener("orientationchange", onViewportResize, { passive: true })
  if (!window.visualViewport) return
  window.visualViewport.addEventListener("resize", onViewportResize, { passive: true })
}

function scrollToBottom() {
  if (stickFrame) {
    window.cancelAnimationFrame(stickFrame)
    stickFrame = 0
  }
  if (typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic()
  els.timeline.scrollTop = els.timeline.scrollHeight
  if (typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic()
  state.lastTimelineScrollTop = els.timeline.scrollTop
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
  updateJumpPill()
}

function jumpToLatest() {
  state.pendingNewCount = 0
  state.stickToBottom = true
  scrollToBottom()
  watchTimelineGrowth()
  updateJumpPill()
}

function stickOnce() {
  if (!state.stickToBottom) return
  scrollToBottom()
}

function scheduleStickToBottom() {
  if (booting || !state.stickToBottom || stickFrame) return
  stickFrame = window.requestAnimationFrame(() => {
    stickFrame = 0
    stickOnce()
  })
}

function noteTimelineScroll() {
  const top = els.timeline.scrollTop
  const delta = top - state.lastTimelineScrollTop
  const gap = timelineGap()
  if (delta < 0 && gap > STICK_SLACK_PX) {
    stopStickToBottom()
  } else if (!state.stickToBottom && delta > 0 && gap <= RESTICK_GAP_PX) {
    state.stickToBottom = true
    state.pendingNewCount = 0
    watchTimelineGrowth()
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
  watchTimelineFrame()
}
