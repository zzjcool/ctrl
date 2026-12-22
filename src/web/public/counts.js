import { numberOf } from "./time-format.js"
import { paintUnreadBadge } from "./rail-marks.js"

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
    unread: countReading(payload, "focusUnread"),
    focusRunning: countReading(payload, "focusRunning"),
    focusQueued: countReading(payload, "focusQueued"),
    workerRunning: countReading(payload, "workerRunning"),
    workerTotal: countReading(payload, "workerTotal"),
  }
  paintUnreadBadge(els.focusUnreadPill, view.unread)
  if (typeof publish === "function") publish(view)
  return view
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
