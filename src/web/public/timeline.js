import { api, toast, messageOf } from "./api.js"
import { numberOf } from "./time-format.js"
import { TAIL } from "./constants.js"
import { state, els } from "./store.js"
import { scrollToBottom } from "./scroll.js"

let appendEvents = () => {}

let prependEvents = () => {}

let updateLoadEarlier = () => {}

let updateHead = () => {}

let showProblem = () => {}

let clearProblem = () => {}

async function loadTail({ scroll = true } = {}) {
  try {
    const data = await api(`/events?tail=${TAIL}&view=conversation`)
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    const events = Array.isArray(data && data.events) ? data.events : []
    appendEvents(events)
    clearProblem()
    if (scroll && state.stickToBottom) scrollToBottom()
  } catch (error) {
    showProblem(`拉不到会话：${messageOf(error)}`)
  }
  if (state.oldest === null) state.since = Math.max(state.since, state.eventCount)
}

async function loadEarlier() {
  if (state.loadingEarlier || state.oldest === null || state.oldest <= 0) return
  const before = state.oldest
  state.loadingEarlier = true
  updateLoadEarlier()
  const offset = els.timeline.scrollHeight - els.timeline.scrollTop
  try {
    const data = await api(`/events?before=${before}&tail=${TAIL}&view=conversation`)
    const events = Array.isArray(data && data.events) ? data.events : []
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    if (!events.length) state.exhausted = true
    else prependEvents(events)
    if (state.oldest === null || state.oldest >= before) state.exhausted = true
    els.timeline.scrollTop = els.timeline.scrollHeight - offset
  } catch (error) {
    toast(`加载更早失败：${messageOf(error)}`)
  } finally {
    state.loadingEarlier = false
    updateLoadEarlier()
    updateHead()
  }
}

export { loadTail, loadEarlier }

export function wireTimeline(deps) {
  ({ appendEvents, prependEvents, updateLoadEarlier, updateHead, showProblem, clearProblem } = deps)
}
