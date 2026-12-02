function reducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function proseArrived(event) {
  const node = event && event.currentTarget
  if (!node) return
  if (event.target && event.target !== node) return
  if (typeof node.removeAttribute === "function") node.removeAttribute("data-fresh")
  if (typeof node.removeEventListener === "function") node.removeEventListener("animationend", proseArrived)
}

export function proseArrive(nodes) {
  if (reducedMotion()) return
  for (const node of nodes) {
    if (!node || typeof node.setAttribute !== "function") continue
    node.setAttribute("data-fresh", "")
    if (typeof node.addEventListener === "function") node.addEventListener("animationend", proseArrived)
  }
}

export function rowBlocks(row) {
  const body = row && typeof row.querySelector === "function" ? row.querySelector(":scope > .row-body") : null
  return body ? Array.from(body.children ?? []) : []
}

const ARRIVE_MAX_ROWS = 6

export function landingArrivals(records, streamed) {
  if (records.length > ARRIVE_MAX_ROWS) return []
  const nodes = []
  for (const record of records) {
    const type = record.el && record.el.dataset ? record.el.dataset.type : ""
    if (type === "user_message" || (type === "assistant_message" && !streamed)) nodes.push(...rowBlocks(record.el))
  }
  return nodes
}
