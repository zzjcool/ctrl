import { els, state } from "./store.js"
import { captureReadingSnapshot, effectiveSeenSeq, maxDurableSeq, resolveReadingTarget } from "./reading-anchor.js"
import { noteProgrammaticScroll, setTimelineTop } from "./reading-apply.js"
import { scrollToBottom } from "./scroll.js"
import { readingProgressSeen } from "./reading-progress.js"
import { setReadingLayoutHooks } from "./reading-layout.js"

let observedBottomSeen = null
let layoutAnchor = null
let layoutUserTouched = false
let layoutRestoreRaf = 0
let layoutRestoreTimer = 0
let deps = { flushPending: () => false, hasPendingCapture: () => false }

function isHiddenNow() {
  return typeof document !== "undefined" && document.hidden === true
}

function cancelLayoutRestoreTimers() {
  if (layoutRestoreRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(layoutRestoreRaf)
  layoutRestoreRaf = 0
  if (layoutRestoreTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(layoutRestoreTimer)
  layoutRestoreTimer = 0
}

export function noteObservedSnapshot(snap) {
  if (!snap || snap.atBottom !== true) return observedBottomSeen
  const latest = maxDurableSeq(els.rows)
  let seen = snap.seenThroughSeq
  if (latest !== null && (seen === null || latest > seen)) seen = latest
  if (seen !== null && (observedBottomSeen === null || seen > observedBottomSeen)) observedBottomSeen = seen
  return observedBottomSeen
}

export function observeBottomViewport(force = false) {
  if (!state.loaded && !force) return observedBottomSeen
  if (isHiddenNow() && !force) return observedBottomSeen
  return noteObservedSnapshot(captureReadingSnapshot(els.timeline, els.rows))
}

function localBottomSeen(allowLive) {
  let seen = observedBottomSeen
  const progress = readingProgressSeen()
  if (progress !== null && (seen === null || progress > seen)) seen = progress
  if (allowLive && !isHiddenNow()) {
    const latest = maxDurableSeq(els.rows)
    if (state.stickToBottom === true && latest !== null && (seen === null || latest > seen)) seen = latest
    const snap = captureReadingSnapshot(els.timeline, els.rows)
    if (snap && snap.atBottom === true) {
      const live = latest !== null ? latest : snap.seenThroughSeq
      if (live !== null && (seen === null || live > seen)) seen = live
    }
  }
  return seen
}

export function remoteRegressesLocal(position, recency) {
  if (recency > 0) return false
  const serverSeen = effectiveSeenSeq(position)
  if (serverSeen === null) return false
  const seen = localBottomSeen(true)
  return seen !== null && seen > serverSeen
}

export function shouldSkipStaleUnread(position, reference, options = {}) {
  const notNewer = !reference || (typeof reference.revision === "number" && position.revision <= reference.revision && options.recency <= 0)
  if (!notNewer) return false
  const serverSeen = effectiveSeenSeq(position)
  if (serverSeen === null) return false
  const seen = localBottomSeen(options.fromHidden !== true)
  return seen !== null && seen > serverSeen
}

function restoreLayoutAnchor() {
  if (!layoutAnchor || layoutUserTouched) return false
  if (isHiddenNow()) return false
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows) return false
  const snap = captureReadingSnapshot(timeline, rows)
  if (!snap) return false
  if (layoutAnchor.atBottom === true) {
    const maxTop = Math.max(0, Number(timeline.scrollHeight) - Number(timeline.clientHeight))
    if (!Number.isFinite(maxTop)) return false
    if (state.stickToBottom) {
      if (Math.abs(Number(timeline.scrollTop) - maxTop) >= 0.5) {
        scrollToBottom()
        noteProgrammaticScroll(maxTop)
      }
      return true
    }
    if (Math.abs(Number(timeline.scrollTop) - maxTop) >= 0.5) setTimelineTop(timeline, maxTop)
    return true
  }
  const target = resolveReadingTarget(timeline, rows, { anchor: layoutAnchor.anchor, atBottom: false, scrollRatio: layoutAnchor.scrollRatio })
  if (!target || !Number.isFinite(target.scrollTop)) return false
  if (Math.abs(target.scrollTop - Number(timeline.scrollTop)) < 0.5) return true
  setTimelineTop(timeline, target.scrollTop)
  return true
}

function runLayoutRestore() {
  if (layoutUserTouched) return false
  const restored = restoreLayoutAnchor()
  if (restored && deps.hasPendingCapture()) deps.flushPending()
  return restored
}

function scheduleLayoutRestore() {
  cancelLayoutRestoreTimers()
  if (layoutUserTouched) return
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    layoutRestoreRaf = window.requestAnimationFrame(() => {
      layoutRestoreRaf = 0
      if (layoutUserTouched) return
      runLayoutRestore()
    })
  }
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
    layoutRestoreTimer = window.setTimeout(() => {
      layoutRestoreTimer = 0
      runLayoutRestore()
    }, 140)
  }
}

function handleLayoutBegin() {
  layoutUserTouched = false
  cancelLayoutRestoreTimers()
  const snap = captureReadingSnapshot(els.timeline, els.rows)
  if (snap) {
    layoutAnchor = { anchor: snap.anchor, atBottom: snap.atBottom, scrollRatio: snap.scrollRatio }
    noteObservedSnapshot(snap)
  }
  deps.flushPending()
}

function handleLayoutEnd() {
  runLayoutRestore()
  scheduleLayoutRestore()
}

export function noteLayoutUserInput() {
  layoutUserTouched = true
  cancelLayoutRestoreTimers()
}

export function wireReadingLayout(options = {}) {
  deps = {
    flushPending: typeof options.flushPending === "function" ? options.flushPending : () => false,
    hasPendingCapture: typeof options.hasPendingCapture === "function" ? options.hasPendingCapture : () => false,
  }
  setReadingLayoutHooks({ onBegin: handleLayoutBegin, onEnd: handleLayoutEnd })
}
