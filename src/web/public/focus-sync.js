import { cancelFocusRowExit, startFocusRowExit } from "./focus-row-motion.js"
import { closeStageTips } from "./focus-stage.js"

function focusNodeSignature(node) {
  if (!node || typeof node !== "object") return ""
  const transient = new Set(["is-tip", "is-tip-off", "is-auto-out", "is-peek", "is-roll", "is-gone", "is-busy"])
  const signatureAttrs = ["role", "aria-label", "aria-expanded", "aria-hidden", "data-disclosure-open", "href", "for"]
  if (node.nodeType === 3) return `t:${String(node.textContent ?? "")}`
  const rawClass = typeof node.className === "string" ? node.className : ""
  const rawNames = rawClass.split(/\s+/).filter((name) => name !== "")
  if (rawNames.includes("focus-percent-ghost")) return ""
  const busy = rawNames.includes("is-busy")
  const cls = rawNames
    .filter((name) => !transient.has(name))
    .sort()
    .join(" ")
  const parts = [
    String(node.tagName ?? ""),
    cls,
    node.title === undefined ? "" : String(node.title),
    node.hidden === true ? "h" : "",
    !busy && node.disabled === true ? "d" : "",
    node.type === undefined ? "" : String(node.type),
    typeof node.value === "string" ? `v=${node.value}` : "",
  ]
  if (node.dataset) {
    for (const key of Object.keys(node.dataset).sort()) {
      if (key === "enter" || key === "roll") continue
      parts.push(`${key}=${String(node.dataset[key])}`)
    }
  }
  if (typeof node.getAttribute === "function") {
    for (const name of signatureAttrs) {
      const value = node.getAttribute(name)
      if (value !== null && value !== undefined) parts.push(`${name}=${String(value)}`)
    }
  }
  if (node.style && typeof node.style.width === "string" && node.style.width !== "") parts.push(`w=${node.style.width}`)
  const realChildren = node.childNodes && typeof node.childNodes.length === "number" ? Array.from(node.childNodes) : null
  const children = realChildren ?? (Array.isArray(node.children) ? node.children : [])
  const bits = []
  for (const child of children) {
    if (!child) continue
    if (typeof child.className === "string" && child.className.split(/\s+/).includes("focus-percent-ghost")) continue
    bits.push(focusNodeSignature(child))
  }
  if (bits.length > 0) parts.push(`[${bits.join("|")}]`)
  else {
    parts.push(String(node.textContent ?? ""))
    if (!realChildren && typeof node.innerHTML === "string" && node.innerHTML !== "") parts.push(String(node.innerHTML))
  }
  return parts.join("\u0001")
}

function mergeFocusNode(existing, candidate) {
  if (!existing || !candidate) return existing
  existing.className = candidate.className
  if (candidate.title !== undefined && candidate.title !== null && candidate.title !== "") existing.title = candidate.title
  else if (typeof existing.removeAttribute === "function") existing.removeAttribute("title")
  existing.hidden = candidate.hidden
  existing.tabIndex = candidate.tabIndex
  const nextData = candidate.dataset && typeof candidate.dataset === "object" ? candidate.dataset : {}
  if (!existing.dataset || typeof existing.dataset !== "object") existing.dataset = {}
  for (const key of Object.keys(existing.dataset)) {
    if (!Object.hasOwn(nextData, key)) delete existing.dataset[key]
  }
  for (const key of Object.keys(nextData)) existing.dataset[key] = nextData[key]
  const nextLabel = typeof candidate.getAttribute === "function" ? candidate.getAttribute("aria-label") : null
  if (nextLabel !== null && nextLabel !== undefined) {
    if (typeof existing.setAttribute === "function") existing.setAttribute("aria-label", String(nextLabel))
  } else if (typeof existing.removeAttribute === "function") {
    existing.removeAttribute("aria-label")
  } else if (existing.attributes && typeof existing.attributes.delete === "function") {
    existing.attributes.delete("aria-label")
  }
  const source = candidate.children && typeof candidate.children.length === "number" ? candidate.children : candidate.childNodes && typeof candidate.childNodes.length === "number" ? candidate.childNodes : []
  const kids = Array.from(source)
  if (typeof existing.replaceChildren === "function") existing.replaceChildren(...kids)
  else if (Array.isArray(existing.children)) {
    existing.children.splice(0, existing.children.length, ...kids)
    for (const child of kids) if (child && typeof child === "object" && "parentElement" in child) child.parentElement = existing
  }
  return existing
}

function mergeFocusRow(existing, candidate) {
  if (typeof closeStageTips === "function") closeStageTips()
  mergeFocusNode(existing, candidate)
}

function detachForeignParents(list, resolved) {
  for (const node of resolved) {
    const parent = node && node.parentElement
    if (!parent || parent === list) continue
    if (typeof node.remove === "function") {
      node.remove()
      if (typeof cancelFocusRowExit === "function") cancelFocusRowExit(node)
    } else if (Array.isArray(parent.children) && typeof parent.remove === "function") {
      try { if (parent.remove.length > 0) parent.remove(node); else parent.remove() } catch {}
    }
    if (Array.isArray(parent.children) && parent.children.includes(node)) parent.children.splice(parent.children.indexOf(node), 1)
    if (node.parentElement === parent) node.parentElement = null
  }
}

function syncFocusList(list, nodes, options) {
  if (!list) return
  const next = Array.isArray(nodes) ? nodes : []
  const current = Array.from(list.children ?? [])
  const hidden = options && typeof options === "object" && typeof options.hidden === "boolean" ? options.hidden : null
  const merge = typeof mergeFocusNode === "function"
  const pool = merge ? (syncFocusList.pool instanceof Map ? syncFocusList.pool : (syncFocusList.pool = new Map())) : null
  const keyed = new Map()
  const keyOf = (node, index) => { const raw = merge ? String(node?.dataset?.focusId || node?.dataset?.id || "") : String(node?.dataset?.id ?? ""); return raw === "" ? `pos:${index}:${String(node && node.className ? node.className : "")}` : `id:${raw}` }
  for (let index = 0; index < current.length; index += 1) {
    const node = current[index], key = keyOf(node, index)
    keyed.set(key, node)
    if (merge && key.startsWith("id:")) pool.set(key.slice(3), node)
  }
  const used = new Set(), resolved = []
  for (let index = 0; index < next.length; index += 1) {
    const candidate = next[index]
    const key = keyOf(candidate, index)
    const id = key.startsWith("id:") ? key.slice(3) : ""
    const local = keyed.get(key)
    let existing = local
    if (merge && id !== "" && (existing === undefined || used.has(existing))) {
      const pooled = pool.get(id)
      if (pooled !== undefined && !used.has(pooled)) existing = pooled
    }
    if (!merge) {
      const keep = existing !== undefined && !used.has(existing) && focusNodeSignature(existing) === focusNodeSignature(candidate)
      if (existing !== undefined) used.add(existing)
      resolved.push(keep ? existing : candidate)
      continue
    }
    if (existing !== undefined && !used.has(existing)) {
      used.add(existing)
      const nextRoll = candidate && candidate.dataset ? candidate.dataset.roll : undefined
      if (existing.dataset && existing.dataset.roll !== undefined && (nextRoll === undefined || nextRoll === "")) delete existing.dataset.roll
      if (id !== "" && (existing !== local || focusNodeSignature(existing) !== focusNodeSignature(candidate))) mergeFocusRow(existing, candidate)
      if (id !== "") pool.set(id, existing)
      resolved.push(existing)
      continue
    }
    resolved.push(candidate)
    if (id !== "") pool.set(id, candidate)
  }
  if (typeof cancelFocusRowExit === "function") for (const child of current) if (child.dataset?.exiting === "1" && resolved.includes(child)) cancelFocusRowExit(child)
  if (current.length === resolved.length && current.every((child, index) => child === resolved[index])) {
    if (hidden !== null) list.hidden = hidden
    return
  }
  if (typeof closeStageTips === "function") closeStageTips()
  if (merge) detachForeignParents(list, resolved)
  const capable = typeof list.insertBefore === "function" && current.every((child) => child && typeof child.remove === "function")
  if (!capable) {
    if (Array.isArray(list.children)) list.children = [...resolved]
    else if (typeof list.replaceChildren === "function") list.replaceChildren(...resolved)
    else {
      if (typeof list.textContent === "string") list.textContent = ""
      for (const child of resolved) list.appendChild(child)
    }
    if (hidden !== null) list.hidden = hidden
    return
  }
  const keep = new Set(resolved)
  const removed = current.filter((child) => !keep.has(child) && child.parentElement === list)
  if (!(options && options.skipExit) && list.hidden !== true && removed.length > 0 && typeof startFocusRowExit === "function" && startFocusRowExit(list, removed, resolved, nodes, options, syncFocusList)) { list.hidden = false; return }
  if (hidden !== null) list.hidden = hidden
  for (const child of removed) if (child.parentElement === list) child.remove()
  for (let index = 0; index < resolved.length; index += 1) {
    const desired = resolved[index]
    const at = list.children[index] ?? null
    if (at === desired) continue
    if (desired.parentElement === list) desired.remove()
    list.insertBefore(desired, list.children[index] ?? null)
  }
}

export { focusNodeSignature, syncFocusList, mergeFocusNode }
