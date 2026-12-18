import { numberOf } from "./time-format.js"

export const COUNTS_API = "/api/v1/counts"

export function countLabel(value) {
  return value === null ? "—" : String(value)
}

function countReading(payload, key) {
  if (!payload || typeof payload !== "object") return null
  const entry = payload[key]
  if (!entry || typeof entry !== "object" || entry.known !== true) return null
  const value = numberOf(entry.count)
  return value === null ? null : Math.max(0, Math.floor(value))
}

export function renderCounts(els, payload, publish) {
  const view = {
    focus: countReading(payload, "focus"),
    workers: countReading(payload, "workers"),
    memories: countReading(payload, "memories"),
    unread: countReading(payload, "focusUnread"),
    focusRunning: countReading(payload, "focusRunning"),
    focusQueued: countReading(payload, "focusQueued"),
    workerRunning: countReading(payload, "workerRunning"),
    workerTotal: countReading(payload, "workerTotal"),
  }
  els.focusCount.textContent = view.focus === 0 ? "" : countLabel(view.focus)
  els.focusCount.title = view.focus === null ? "focus 数" : `${view.focus} 条进行中的 focus`
  els.memoryBtnCount.textContent = view.memories === 0 ? "" : countLabel(view.memories)
  renderUnreadPill(els.focusUnreadPill, view.unread)
  if (typeof publish === "function") publish(view)
  return view
}

function unreadPillText(unread) {
  return unread === null || unread === 0 ? "" : String(unread)
}

function renderUnreadPill(pill, unread) {
  if (!pill) return
  const text = unreadPillText(unread)
  pill.textContent = text
  pill.hidden = text === ""
  pill.title = unread === null || unread === 0 ? "" : `${unread} 条未读交付`
}

export function createCountsRail(els, request, publish) {
  let busy = false
  let pending = false
  async function refreshCounts() {
    if (busy) {
      pending = true
      return false
    }
    busy = true
    try {
      let ok = true
      do {
        pending = false
        try {
          renderCounts(els, await request(COUNTS_API), publish)
          ok = true
        } catch {
          renderCounts(els, null, publish)
          ok = false
        }
      } while (pending)
      return ok
    } finally {
      busy = false
    }
  }
  return { refreshCounts }
}
