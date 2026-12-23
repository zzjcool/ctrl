import { state } from "./store.js"
import { dropThinkingNode } from "./thinking.js"
import { orderEntry } from "./timeline-order.js"

export function retireClaimedThinking(node) {
  if (!node) return false
  dropThinkingNode(node)
  return true
}

export function pruneUnclaimedThinking() {
  if (!Array.isArray(state.thinkingBlocks)) return []
  const removed = []
  for (const entry of state.thinkingBlocks.slice()) {
    const node = entry && entry.node
    if (!node || !node.row) continue
    const model = orderEntry(state, node.row)
    if (!model || model.live !== true) continue
    dropThinkingNode(node)
    removed.push(node)
  }
  const active = state.thinkingEl
  if (active && active.row) {
    const model = orderEntry(state, active.row)
    if (model && model.live === true) {
      dropThinkingNode(active)
      removed.push(active)
    }
  }
  return removed
}
