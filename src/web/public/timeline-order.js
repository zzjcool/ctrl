function orderChildren(host) {
  const children = host && host.children
  const out = []
  if (!children || typeof children.length !== "number") return out
  for (let index = 0; index < children.length; index += 1) {
    const child = typeof children.item === "function" ? children.item(index) : children[index]
    if (child) out.push(child)
  }
  return out
}

function orderClassHas(node, name) {
  if (!node) return false
  const className = String(node.className || "")
  if (className === "") return false
  return ` ${className.replace(/\s+/g, " ")} `.includes(` ${name} `)
}

export function orderEnsure(state) {
  let model = state && state.timelineOrder
  if (!model || typeof model !== "object") {
    model = { entries: new Map(), liveCounter: 0, pendingCounter: 0 }
    if (state) state.timelineOrder = model
  }
  if (!(model.entries instanceof Map)) model.entries = new Map()
  if (!Number.isFinite(model.liveCounter)) model.liveCounter = 0
  if (!Number.isFinite(model.pendingCounter)) model.pendingCounter = 0
  return model
}

export function orderReset(state) {
  const model = { entries: new Map(), liveCounter: 0, pendingCounter: 0 }
  if (state) state.timelineOrder = model
  return model
}

export function orderLive(state, node, key, kind) {
  const model = orderEnsure(state)
  if (!node) return null
  const wanted = typeof key === "string" && key !== "" ? key : `live:${kind || "row"}:${model.liveCounter + 1}`
  const prior = model.entries.get(wanted)
  let entry = prior && prior.node === node ? prior : null
  if (!entry) {
    const existingKey = node.__timelineKey
    if (existingKey && existingKey !== wanted) model.entries.delete(existingKey)
    const order = [Number.POSITIVE_INFINITY, model.liveCounter + 1]
    model.liveCounter += 1
    entry = { key: wanted, kind: typeof kind === "string" ? kind : "live", node, order, live: true }
    if (prior && prior.node && prior.node !== node) {
      prior.node.__timelineKey = ""
      prior.node.__timelineOrder = null
    }
    model.entries.set(wanted, entry)
  } else {
    entry.kind = typeof kind === "string" ? kind : entry.kind
    entry.live = true
  }
  node.__timelineKey = wanted
  node.__timelineOrder = entry.order
  return entry
}

export function orderPending(state, node, base) {
  if (!node) return null
  const model = orderEnsure(state)
  const existingKey = node.__timelineKey
  if (typeof existingKey === "string" && existingKey !== "") {
    const existing = model.entries.get(existingKey)
    if (existing && existing.node === node) return existing
  }
  const floor = Number.isFinite(Number(base)) ? Math.trunc(Number(base)) : 0
  let secondary = 1
  for (const other of model.entries.values()) {
    if (!other || other.node === node) continue
    const order = other.order
    if (!Array.isArray(order) || order[0] !== floor) continue
    if (Number.isFinite(order[1]) && order[1] > 0) secondary = Math.max(secondary, Math.floor(order[1]) + 1)
  }
  model.pendingCounter += 1
  const key = `pending:${floor}:${model.pendingCounter}`
  const entry = { key, kind: "pending", node, order: [floor, secondary], live: true }
  model.entries.set(key, entry)
  node.__timelineKey = key
  node.__timelineOrder = entry.order
  return entry
}

export function orderLiveNext(state, node, prefix, kind, target) {
  const field = `${prefix}Serial`
  const next = (Number.isFinite(Number(state[field])) ? Math.trunc(Number(state[field])) : 0) + 1
  state[field] = next
  const key = `live-${prefix}:${next}`
  return target ? orderLiveBefore(state, node, key, kind, target) : orderLive(state, node, key, kind)
}

export function orderLiveBefore(state, node, key, kind, target) {
  const entry = orderLive(state, node, key, kind)
  if (!entry) return null
  const targetEntry = orderEntry(state, target)
  if (targetEntry && Array.isArray(targetEntry.order) && targetEntry.order[0] === Number.POSITIVE_INFINITY) {
    entry.order = [Number.POSITIVE_INFINITY, targetEntry.order[1] - 0.5]
    if (node) node.__timelineOrder = entry.order
  }
  return entry
}

export function orderSeq(state, node, seq, key) {
  if (!node) return null
  const value = Number(seq)
  if (!Number.isFinite(value)) return null
  const model = orderEnsure(state)
  const wanted = typeof key === "string" && key !== "" ? key : `seq:${Math.trunc(value)}`
  const existingKey = node.__timelineKey
  if (existingKey && existingKey !== wanted) {
    const live = model.entries.get(existingKey)
    if (live && live.node === node) model.entries.delete(existingKey)
  }
  const prior = model.entries.get(wanted)
  if (prior && prior.node && prior.node !== node) {
    prior.node.__timelineKey = ""
    prior.node.__timelineOrder = null
  }
  const order = [Math.trunc(value), 0]
  const entry = { key: wanted, kind: "event", node, order, seq: Math.trunc(value), live: false }
  model.entries.set(wanted, entry)
  node.__timelineKey = wanted
  node.__timelineOrder = order
  return entry
}

export function orderClaim(state, node, seq) {
  return orderSeq(state, node, seq)
}

export function orderDropNode(state, node) {
  if (!node) return false
  const model = orderEnsure(state)
  const key = typeof node.__timelineKey === "string" && node.__timelineKey !== "" ? node.__timelineKey : ""
  let dropped = false
  if (key) {
    const entry = model.entries.get(key)
    if (entry && (!entry.node || entry.node === node)) {
      model.entries.delete(key)
      dropped = true
    }
  }
  for (const [name, entry] of model.entries) {
    if (entry && entry.node === node) {
      model.entries.delete(name)
      dropped = true
    }
  }
  node.__timelineKey = ""
  node.__timelineOrder = null
  return dropped
}

export function orderDropKey(state, key) {
  if (!key) return false
  const model = orderEnsure(state)
  const entry = model.entries.get(key)
  if (!entry) return false
  model.entries.delete(key)
  if (entry.node) {
    if (entry.node.__timelineKey === key) entry.node.__timelineKey = ""
    entry.node.__timelineOrder = null
  }
  return true
}

export function orderEntry(state, node) {
  if (!state || !node) return null
  const model = state.timelineOrder
  if (!model || !(model.entries instanceof Map)) return null
  const key = node.__timelineKey
  if (typeof key === "string" && key !== "") {
    const entry = model.entries.get(key)
    if (entry && entry.node === node) return entry
  }
  for (const entry of model.entries.values()) {
    if (entry && entry.node === node) return entry
  }
  return null
}

export function orderCompare(left, right) {
  const a = Array.isArray(left) ? left : [Number.POSITIVE_INFINITY, 0]
  const b = Array.isArray(right) ? right : [Number.POSITIVE_INFINITY, 0]
  for (let index = 0; index < 2; index += 1) {
    const x = typeof a[index] === "number" && Number.isFinite(a[index]) || a[index] === Number.POSITIVE_INFINITY || a[index] === Number.NEGATIVE_INFINITY ? a[index] : Number.POSITIVE_INFINITY
    const y = typeof b[index] === "number" && Number.isFinite(b[index]) || b[index] === Number.POSITIVE_INFINITY || b[index] === Number.NEGATIVE_INFINITY ? b[index] : Number.POSITIVE_INFINITY
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

export function orderOf(state, node) {
  if (!node || typeof node !== "object") return null
  if (orderClassHas(node, "sep")) return null
  const entry = orderEntry(state, node)
  if (entry && Array.isArray(entry.order)) return entry.order
  if (Array.isArray(node.__timelineOrder)) return node.__timelineOrder
  if (typeof node.__timelineSeq === "number" && Number.isFinite(node.__timelineSeq)) return [node.__timelineSeq, 0]
  if (node.dataset && node.dataset.seq !== undefined && node.dataset.seq !== "") {
    const seq = Number(node.dataset.seq)
    if (Number.isFinite(seq)) return [seq, 0]
  }
  return [Number.POSITIVE_INFINITY, 0]
}

export function orderAnchorBefore(state, host, order) {
  if (!host || !order) return null
  const wanted = Array.isArray(order) ? order : [Number.POSITIVE_INFINITY, 0]
  const rows = orderChildren(host)
  for (const row of rows) {
    if (orderClassHas(row, "sep")) continue
    const other = orderOf(state, row)
    if (other !== null && orderCompare(other, wanted) > 0) return row
  }
  return null
}

function orderParent(node) {
  if (!node) return null
  return node.parentNode || node.parentElement || null
}

export function orderPlaceRow(state, host, node) {
  if (!host || !node) return false
  const order = orderOf(state, node)
  if (!order) return false
  const rows = orderChildren(host).filter((row) => !orderClassHas(row, "sep"))
  const at = rows.indexOf(node)
  const anchor = orderAnchorBefore(state, host, order)
  if (at >= 0) {
    const before = at > 0 ? orderOf(state, rows[at - 1]) : null
    const after = at + 1 < rows.length ? orderOf(state, rows[at + 1]) : null
    if ((before === null || orderCompare(before, order) <= 0) && (after === null || orderCompare(order, after) <= 0)) return false
  } else if (orderParent(node) === host) {
    const siblings = orderChildren(host)
    const index = siblings.indexOf(node)
    if (index >= 0 && typeof node.remove === "function") node.remove()
  }
  if (anchor === null) {
    const parent = orderParent(node)
    if (parent === host && at >= 0 && at === rows.length - 1) return false
    if (parent === host && typeof node.remove === "function") node.remove()
    if (typeof host.appendChild === "function") host.appendChild(node)
    else if (typeof host.insertBefore === "function") host.insertBefore(node, null)
    return true
  }
  if (orderParent(node) === host && typeof node.remove === "function") node.remove()
  if (typeof host.insertBefore === "function") host.insertBefore(node, anchor)
  else if (typeof host.appendChild === "function") host.appendChild(node)
  return true
}

export function orderLiveEntries(state) {
  const model = orderEnsure(state)
  const list = []
  for (const entry of model.entries.values()) if (entry && entry.live === true) list.push(entry)
  list.sort((left, right) => orderCompare(left.order, right.order))
  return list
}
