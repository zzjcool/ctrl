import { numberOf } from "./time-format.js"

export const COUNTS_API = "/api/counts"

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

export function renderCounts(els, payload) {
  const view = {
    inbox: countReading(payload, "inbox"),
    focus: countReading(payload, "focus"),
    workers: countReading(payload, "workers"),
    changes: countReading(payload, "changes"),
    memories: countReading(payload, "memories"),
  }
  if (els.inboxCount) els.inboxCount.textContent = countLabel(view.inbox)
  els.focusCount.textContent = countLabel(view.focus)
  els.workerCount.textContent = countLabel(view.workers)
  els.proposalCount.textContent = countLabel(view.changes)
  els.memoryBtnCount.textContent = view.memories === 0 ? "" : countLabel(view.memories)
}

export function createCountsRail(els, request) {
  let busy = false
  async function refreshCounts() {
    if (busy) return false
    busy = true
    try {
      renderCounts(els, await request(COUNTS_API))
      return true
    } catch {
      renderCounts(els, null)
      return false
    } finally {
      busy = false
    }
  }
  return { refreshCounts }
}
