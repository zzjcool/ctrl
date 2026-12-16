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
  }
  els.focusCount.textContent = countLabel(view.focus)
  els.workerCount.textContent = countLabel(view.workers)
  els.workerCount.hidden = view.workers === null || view.workers === 0
  els.workerCount.title = view.workers === null ? "worker agent 数" : `${view.workers} 个在跑 / 排队的 worker agent`
  els.memoryBtnCount.textContent = view.memories === 0 ? "" : countLabel(view.memories)
  renderUnreadPill(els.focusUnreadPill, view.unread)
  if (typeof publish === "function") publish(view)
  return view
}

function unreadPillText(unread) {
  return unread === null || unread === 0 ? "" : `${unread} 新`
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
  async function refreshCounts() {
    if (busy) return false
    busy = true
    try {
      renderCounts(els, await request(COUNTS_API), publish)
      return true
    } catch {
      renderCounts(els, null, publish)
      return false
    } finally {
      busy = false
    }
  }
  return { refreshCounts }
}
