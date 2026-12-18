function focusNodeSignature(node) {
  if (!node || typeof node !== "object") return ""
  const transient = new Set(["is-tip", "is-peek", "is-roll", "is-gone", "is-busy"])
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

function syncFocusList(list, nodes) {
  if (!list) return
  const next = Array.isArray(nodes) ? nodes : []
  const current = Array.from(list.children ?? [])
  const keyed = new Map()
  for (let index = 0; index < current.length; index += 1) {
    const node = current[index]
    const id = node && node.dataset ? String(node.dataset.id ?? "") : ""
    const key = id === "" ? `pos:${index}:${String(node && node.className ? node.className : "")}` : `id:${id}`
    keyed.set(key, node)
  }
  const used = new Set()
  const resolved = []
  for (let index = 0; index < next.length; index += 1) {
    const candidate = next[index]
    const id = candidate && candidate.dataset ? String(candidate.dataset.id ?? "") : ""
    const key = id === "" ? `pos:${index}:${String(candidate && candidate.className ? candidate.className : "")}` : `id:${id}`
    const existing = keyed.get(key)
    const keep = existing !== undefined && !used.has(existing) && focusNodeSignature(existing) === focusNodeSignature(candidate)
    if (existing !== undefined) used.add(existing)
    resolved.push(keep ? existing : candidate)
  }
  if (current.length === resolved.length && current.every((child, index) => child === resolved[index])) return
  const capable = typeof list.insertBefore === "function" && current.every((child) => child && typeof child.remove === "function")
  if (!capable) {
    if (Array.isArray(list.children)) list.children = [...resolved]
    else if (typeof list.replaceChildren === "function") list.replaceChildren(...resolved)
    else {
      if (typeof list.textContent === "string") list.textContent = ""
      for (const child of resolved) list.appendChild(child)
    }
    return
  }
  const keep = new Set(resolved)
  for (const child of current) {
    if (!keep.has(child) && child.parentElement === list) child.remove()
  }
  for (let index = 0; index < resolved.length; index += 1) {
    const desired = resolved[index]
    const at = list.children[index] ?? null
    if (at === desired) continue
    if (desired.parentElement === list) desired.remove()
    list.insertBefore(desired, list.children[index] ?? null)
  }
}

export { focusNodeSignature, syncFocusList }
