function rowChildren(rows) {
  const out = []
  if (!rows || !rows.children) return out
  const children = rows.children
  for (let index = 0; index < children.length; index += 1) {
    const child = typeof children.item === "function" ? children.item(index) : children[index]
    if (child) out.push(child)
  }
  return out
}

function visibleAnchor(timeline, rows) {
  if (!timeline || !rows || typeof timeline.getBoundingClientRect !== "function") return null
  const box = timeline.getBoundingClientRect()
  if (!box || !Number.isFinite(box.top) || !Number.isFinite(box.bottom) || box.bottom <= box.top) return null
  let fallback = null
  for (const node of rowChildren(rows)) {
    if (!node || !node.classList || !node.classList.contains("row")) continue
    if (!node.dataset || !node.dataset.seq) continue
    if (typeof node.getBoundingClientRect !== "function") continue
    const rect = node.getBoundingClientRect()
    if (!rect || !Number.isFinite(rect.top)) continue
    if (rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    const candidate = { node, top: rect.top, scrollTop: timeline.scrollTop }
    if (rect.top >= box.top + 0.5) return candidate
    if (fallback === null) fallback = candidate
  }
  return fallback
}

export function captureTimelineAnchor(timeline, rows) {
  if (!timeline || !rows) return null
  if (typeof timeline.scrollHeight !== "number" || typeof timeline.clientHeight !== "number") return null
  if (timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 4) return null
  return visibleAnchor(timeline, rows)
}

export function restoreTimelineAnchor(anchor, timeline) {
  if (!anchor || !anchor.node || !timeline) return false
  if (anchor.node.parentNode === null || anchor.node.parentNode === undefined) return false
  if (typeof anchor.node.getBoundingClientRect !== "function") return false
  const rect = anchor.node.getBoundingClientRect()
  if (!rect || !Number.isFinite(rect.top)) return false
  const delta = rect.top - anchor.top
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.5) return false
  const next = Math.max(0, anchor.scrollTop + delta)
  if (Math.abs(next - timeline.scrollTop) < 0.5) return false
  if (typeof window !== "undefined" && typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic(next)
  timeline.scrollTop = next
  if (typeof window !== "undefined" && typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic(next)
  return true
}
