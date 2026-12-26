function captureTimelineLocaleAnchor(state, els, rowsOf) {
  const timeline = els.timeline
  const host = els.rows
  if (!timeline || !host || typeof timeline.getBoundingClientRect !== "function") return null
  const box = timeline.getBoundingClientRect()
  if (!box || !Number.isFinite(box.top) || box.bottom <= box.top) return null
  for (const node of rowsOf(host)) {
    if (!node || !node.classList || !node.classList.contains("row")) continue
    if (!node.dataset || !node.dataset.seq || node.dataset.seq === "") continue
    if (typeof node.getBoundingClientRect !== "function") continue
    const rect = node.getBoundingClientRect()
    if (!rect || !Number.isFinite(rect.top)) continue
    if (rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    return { seq: Number(node.dataset.seq), top: rect.top, scrollTop: timeline.scrollTop, stick: state.stickToBottom === true }
  }
  return { seq: null, top: 0, scrollTop: timeline.scrollTop, stick: state.stickToBottom === true }
}

function restoreTimelineLocaleAnchor(state, els, anchor, rowOf, scrollBottom) {
  const timeline = els.timeline
  if (!timeline) return
  if (!anchor || anchor.stick === true) {
    if (state.stickToBottom) scrollBottom()
    return
  }
  if (anchor.seq !== null && Number.isFinite(anchor.seq)) {
    const node = rowOf(anchor.seq)
    if (node && typeof node.getBoundingClientRect === "function" && typeof timeline.getBoundingClientRect === "function") {
      const timelineTop = timeline.getBoundingClientRect().top
      const nodeTop = node.getBoundingClientRect().top
      const next = Math.max(0, anchor.scrollTop + (nodeTop - timelineTop) - anchor.top)
      if (typeof window !== "undefined" && typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic(next)
      timeline.scrollTop = next
      if (typeof window !== "undefined" && typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic(next)
      state.lastTimelineScrollTop = timeline.scrollTop
      return
    }
  }
  timeline.scrollTop = Math.max(0, anchor.scrollTop)
  state.lastTimelineScrollTop = timeline.scrollTop
}

export function timelineLocaleBusy(state, partialText, partialHold) {
  const running = Boolean(state.turn && state.turn.running === true)
  const partial = typeof partialText === "function" ? partialText() !== "" || (partialHold && typeof partialHold.text === "function" && partialHold.text() !== "") : false
  const optimistic = Array.isArray(state.optimisticRows) && state.optimisticRows.length > 0
  return running || Boolean(state.partialEl) || partial || optimistic
}

export function replayTimelineLocale({ state, els, events, rowsOf, rowOf, scrollBottom, clearPartial, appendEvents, invalidate, measure }) {
  const anchor = captureTimelineLocaleAnchor(state, els, rowsOf)
  const host = els.rows
  if (typeof host.replaceChildren === "function") host.replaceChildren()
  else host.innerHTML = ""
  state.rows = Array.from([])
  state.tools = new Map()
  state.seen = new Set()
  state.toolStreamRows = []
  state.thinkingDedupe = null
  clearPartial(true)
  state.pendingNewCount = 0
  try {
    appendEvents(events, { history: true, defer: false, localeReplay: true })
  } catch {}
  restoreTimelineLocaleAnchor(state, els, anchor, rowOf, scrollBottom)
  invalidate()
  measure()
  return true
}
