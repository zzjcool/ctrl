import { state, els } from "./store.js"
import { claimOptimisticUser, clearPartial, consumeFrozenPartial, dropUnclaimedDrafts, partialHold, partialText } from "./composer-queue.js"
import { invalidatePillAnchor, scheduleStickToBottom, updateJumpPill } from "./scroll.js"
import { scheduleTaskMeasure } from "./cards.js"
import { restoreTimelineAnchor } from "./timeline-anchor.js"
import { orderClaim, orderSeq } from "./timeline-order.js"

function yieldTimelineFrame() {
  const useTimer = (typeof document !== "undefined" && document.visibilityState === "hidden") || typeof window.requestAnimationFrame !== "function"
  return new Promise((resolve) => {
    if (useTimer) window.setTimeout(resolve, 0)
    else window.requestAnimationFrame(() => resolve())
  })
}

function appendTimelineChunk(slice, options, prevDay, ops) {
  const { recordOf, timelineSeqOf, placeTimelineRow, insertTimelineRow } = ops
  const records = []
  const frozenTexts = []
  for (const event of slice) {
    const record = recordOf(event, options)
    if (!record) continue
    if (claimOptimisticUser(event, record)) continue
    records.push(record)
    const text = event && event.type === "assistant_message" && event.data && typeof event.data.text === "string" && event.data.text !== "" ? event.data.text : null
    frozenTexts.push(text)
  }
  const assistant = records.some((record) => record.el && record.el.dataset && record.el.dataset.type === "assistant_message")
  if (assistant) {
    const activeText = state.partialEl && typeof partialText === "function" ? partialText() : ""
    const matchesActive = activeText !== "" && records.some((record, index) => frozenTexts[index] === activeText)
    if (matchesActive || partialHold.text() !== "" || !(state.turn && state.turn.running)) clearPartial(true)
  }
  for (let index = 0; index < records.length; index += 1) {
    if (frozenTexts[index] !== null && typeof consumeFrozenPartial === "function") consumeFrozenPartial(frozenTexts[index])
    const record = records[index]
    const seq = timelineSeqOf(record)
    if (seq !== null) {
      if (record.reused === true) orderClaim(state, record.el, seq)
      else orderSeq(state, record.el, seq)
      prevDay = placeTimelineRow(record, prevDay)
      insertTimelineRow(record)
    } else {
      if (record.reused !== true) prevDay = placeTimelineRow(record, prevDay)
      insertTimelineRow(record)
    }
  }
  return { count: records.length, assistant, prevDay }
}

export async function appendDeferredBatch(ordered, options, anchor, ops) {
  const { lastTimelineDay, reconcileLive } = ops
  let index = 0
  let keptCount = 0
  let anyAssistant = false
  let prevDay = lastTimelineDay()
  while (index < ordered.length) {
    const end = Math.min(ordered.length, index + 64)
    const chunk = appendTimelineChunk(ordered.slice(index, end), options, prevDay, ops)
    index = end
    keptCount += chunk.count
    prevDay = chunk.prevDay
    if (chunk.assistant) anyAssistant = true
    if (index < ordered.length) await yieldTimelineFrame()
  }
  if (keptCount === 0) return
  if (anchor && typeof restoreTimelineAnchor === "function" && restoreTimelineAnchor(anchor, els.timeline)) state.lastTimelineScrollTop = els.timeline.scrollTop
  invalidatePillAnchor()
  if (!state.stickToBottom) {
    state.pendingNewCount += keptCount
    updateJumpPill()
  }
  if (typeof window !== "undefined" && window && typeof window.__ctrlReadingClampUnread === "function") window.__ctrlReadingClampUnread()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  if (state.turn && state.turn.running === false && anyAssistant) {
    reconcileLive()
    if (typeof dropUnclaimedDrafts === "function") {
      const dropped = dropUnclaimedDrafts()
      if (dropped.length > 0) {
        invalidatePillAnchor()
        scheduleTaskMeasure()
        scheduleStickToBottom()
      }
    }
  }
}
