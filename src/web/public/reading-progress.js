import { els, state } from "./store.js"
import { updateJumpPill } from "./scroll.js"
import { countUnreadRows, effectiveSeenSeq, freshSeenFloor } from "./reading-anchor.js"

export const READ_DWELL_MS = 160
const READABLE_FRACTION = 0.5
const READABLE_MIN_PX = 48
const MAX_READ_SPEED_PX_PER_MS = 1

let activeSeen = null
let candidateSeq = null
let candidateSince = 0
let dwellTimer = 0
let checkFrame = 0
let lastEvalAt = 0
let lastScrollTop = null
let mutationObserver = null
let observedRows = null
let mutationFrame = 0
let hooks = { canRead: () => false, onAdvance: () => {} }

function normalizeSeq(raw) {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null
}

function isPageHidden() {
  return typeof document !== "undefined" && document.hidden === true
}

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

function clearTimer() {
  if (dwellTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(dwellTimer)
  dwellTimer = 0
}

function cancelCheckFrame() {
  if (checkFrame && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(checkFrame)
  checkFrame = 0
}

function clearCandidate() {
  clearTimer()
  candidateSeq = null
  candidateSince = 0
}

function clearMotion() {
  lastEvalAt = 0
  lastScrollTop = null
}

function scheduleTimer(delay) {
  clearTimer()
  if (activeSeen === null || typeof window === "undefined" || typeof window.setTimeout !== "function") return
  dwellTimer = window.setTimeout(() => {
    dwellTimer = 0
    evaluateReadingProgress()
  }, Math.max(0, delay))
}

function rowNodes(rows) {
  const out = []
  if (!rows) return out
  if (typeof rows.querySelectorAll === "function") {
    for (const node of rows.querySelectorAll(".row")) out.push(node)
    return out
  }
  const children = rows.children
  if (children && typeof children.length === "number") {
    for (let index = 0; index < children.length; index += 1) {
      const node = typeof children.item === "function" ? children.item(index) : children[index]
      if (node) out.push(node)
    }
  }
  return out
}

function latestDurableSeq(rows) {
  let max = null
  for (const node of rowNodes(rows)) {
    if (!node || !node.classList || !node.classList.contains("row")) continue
    if (node.classList.contains("row-pending") || node.classList.contains("row-optimistic") || node.classList.contains("row-partial")) continue
    if (node.isConnected === false) continue
    const raw = node.dataset ? node.dataset.seq : undefined
    if (raw === undefined || raw === "") continue
    const seq = Number(raw)
    if (!Number.isInteger(seq) || seq < 0) continue
    if (max === null || seq > max) max = seq
  }
  return max
}

function eligibleRow(node) {
  if (!node || !node.classList || !node.classList.contains("row")) return null
  if (node.classList.contains("row-pending") || node.classList.contains("row-optimistic") || node.classList.contains("row-partial")) return null
  if (!node.dataset || node.dataset.seq === undefined || node.dataset.seq === "") return null
  const seq = Number(node.dataset.seq)
  if (!Number.isInteger(seq) || seq < 0) return null
  if (node.isConnected === false) return null
  if (typeof node.getBoundingClientRect !== "function") return null
  const rect = node.getBoundingClientRect()
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.height) || rect.height <= 0.5) return null
  return { node, seq, rect }
}

function liveReplyCount(rows) {
  if (rows && typeof rows.querySelectorAll === "function") {
    const live = rows.querySelectorAll(".row-partial, .row-partial-frozen")
    if (live && live.length > 0) return 1
  }
  if (state.partialEl && state.partialEl.row && state.partialEl.row.isConnected !== false) return 1
  if (state.thinkingEl && state.thinkingEl.row && state.thinkingEl.row.isConnected !== false) return 1
  return 0
}

function nextUnreadRow(rows, seen) {
  let next = null
  for (const node of rowNodes(rows)) {
    const info = eligibleRow(node)
    if (!info || info.seq <= seen) continue
    if (next === null || info.seq < next.seq) next = info
  }
  return next
}

function hasLaterRow(rows, seq) {
  for (const node of rowNodes(rows)) {
    const info = eligibleRow(node)
    if (info && info.seq > seq) return true
  }
  return false
}

function readableEnough(rect, box) {
  const overlap = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top)
  if (!(overlap > 0.5)) return false
  const boxHeight = box.bottom - box.top
  const required = Math.min(rect.height * READABLE_FRACTION, Math.max(READABLE_MIN_PX, boxHeight * READABLE_FRACTION))
  return overlap >= required - 0.5
}

export function readingBaselineSeen(position) {
  if (!position || typeof position !== "object") return null
  return normalizeSeq(effectiveSeenSeq(position) ?? freshSeenFloor(position))
}

export function configureReadingProgress(options = {}) {
  hooks = {
    canRead: typeof options.canRead === "function" ? options.canRead : () => false,
    onAdvance: typeof options.onAdvance === "function" ? options.onAdvance : () => {},
  }
}

export function readingProgressSeen() {
  return activeSeen
}

export function resetReadingProgress(seen) {
  clearCandidate()
  cancelCheckFrame()
  clearMotion()
  activeSeen = normalizeSeq(seen)
}

export function pauseReadingProgress() {
  clearCandidate()
  cancelCheckFrame()
  clearMotion()
}

export function syncReadingProgressSeen(seen) {
  const next = normalizeSeq(seen)
  if (next === null) return
  if (activeSeen === null) {
    activeSeen = next
    refreshReadingUnreadCount()
    return
  }
  if (next <= activeSeen) return
  activeSeen = next
  if (candidateSeq !== null && candidateSeq <= activeSeen) clearCandidate()
  refreshReadingUnreadCount()
}

function scheduleMutationRefresh() {
  if (mutationFrame || activeSeen === null) return
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    refreshReadingUnreadCount()
    return
  }
  mutationFrame = window.requestAnimationFrame(() => {
    mutationFrame = 0
    refreshReadingUnreadCount()
  })
}

function observeRows() {
  const rows = els.rows
  if (rows === observedRows && mutationObserver) return
  if (mutationObserver) mutationObserver.disconnect()
  observedRows = rows || null
  mutationObserver = null
  if (!rows || typeof MutationObserver === "undefined") return
  mutationObserver = new MutationObserver(scheduleMutationRefresh)
  mutationObserver.observe(rows, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "data-seq"] })
}

export function refreshReadingUnreadCount() {
  if (activeSeen === null) return
  observeRows()
  if (state.stickToBottom === true) {
    if (!isPageHidden()) {
      const latest = latestDurableSeq(els.rows)
      if (latest !== null && latest > activeSeen) {
        activeSeen = latest
        clearCandidate()
      }
    }
    if (state.pendingNewCount !== 0) state.pendingNewCount = 0
    updateJumpPill()
    return
  }
  const count = countUnreadRows(els.rows, activeSeen) + liveReplyCount(els.rows)
  if (state.pendingNewCount !== count) state.pendingNewCount = count
  updateJumpPill()
}

export function markReadingAtBottom() {
  if (isPageHidden()) return
  const latest = latestDurableSeq(els.rows)
  if (latest !== null && (activeSeen === null || latest > activeSeen)) {
    activeSeen = latest
    clearCandidate()
  }
  refreshReadingUnreadCount()
}

export function evaluateReadingProgress() {
  if (activeSeen === null) return false
  if (state.stickToBottom !== true) refreshReadingUnreadCount()
  if (!hooks.canRead()) {
    clearCandidate()
    clearMotion()
    return false
  }
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows || typeof timeline.getBoundingClientRect !== "function") return false
  const box = timeline.getBoundingClientRect()
  if (!box || !Number.isFinite(box.top) || !Number.isFinite(box.bottom) || box.bottom <= box.top) return false
  const now = nowMs()
  const top = Number(timeline.scrollTop)
  const elapsed = lastEvalAt > 0 ? Math.max(1, now - lastEvalAt) : Infinity
  const speed = lastScrollTop === null || !Number.isFinite(elapsed) ? 0 : Math.abs(top - lastScrollTop) / elapsed
  lastEvalAt = now
  lastScrollTop = top
  const next = nextUnreadRow(rows, activeSeen)
  const readable = Boolean(next && readableEnough(next.rect, box))
  const fast = speed > MAX_READ_SPEED_PX_PER_MS
  let advanced = false
  if (!readable) {
    clearCandidate()
    return false
  }
  if (fast) {
    clearCandidate()
    scheduleTimer(READ_DWELL_MS)
    return false
  }
  if (candidateSeq !== next.seq) {
    candidateSeq = next.seq
    candidateSince = now
  }
  if (now - candidateSince >= READ_DWELL_MS - 1) {
    const cursor = Number(state.since)
    const knownSeq = Number.isFinite(cursor) && cursor > 0 ? Math.trunc(cursor) - 1 : next.seq
    activeSeen = hasLaterRow(rows, next.seq) ? next.seq : Math.max(next.seq, knownSeq)
    candidateSeq = null
    candidateSince = 0
    advanced = true
    refreshReadingUnreadCount()
    hooks.onAdvance(activeSeen)
    scheduleTimer(READ_DWELL_MS)
    return advanced
  }
  scheduleTimer(Math.max(0, READ_DWELL_MS - (now - candidateSince)))
  return advanced
}

export function queueReadingProgressCheck() {
  if (activeSeen === null) return
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
  if (checkFrame) return
  checkFrame = window.requestAnimationFrame(() => {
    checkFrame = 0
    evaluateReadingProgress()
  })
}
