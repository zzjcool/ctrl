const SVG_NS = "http://www.w3.org/2000/svg"
const ICON_PATHS = {
  "arrow-right": "M5 12h14M13 6l6 6-6 6",
  "arrow-left": "M19 12H5M11 6l-6 6 6 6",
  check: "M5 12.5l4.5 4.5L19 7.5",
  x: "M6 6l12 12M18 6L6 18",
  copy: "M9 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2zM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
  external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  info: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 11v6M12 7.5v.5",
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M16.5 16.5L21 21",
  "chevron-down": "M6 9l6 6 6-6",
  "chevron-up": "M18 15l-6-6-6 6",
  "chevron-left": "M15 6l-6 6 6 6",
  "chevron-right": "M9 6l6 6-6 6",
  alert: "M12 3l9 17H3zM12 9v5M12 17v.5",
  clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l4 2",
  refresh: "M20 5v5h-5M4 19v-5h5M19 10a7 7 0 0 0-12-4L4 10M5 14a7 7 0 0 0 12 4l3-4",
  download: "M12 4v11M7 11l5 5 5-5M5 20h14",
  upload: "M12 20V9M7 13l5-5 5 5M5 4h14",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5",
  settings: "M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6M12 2l1 2h3l1-2 2 2-2 1v3l2 1-2 2-2-1h-3l-1 2-2-2 2-1v-3l-2-1 2-2M12 22l-1-2h-3l-1 2-2-2 2-1v-3l-2-1 2-2 2 1h3l1-2 2 2-2 1v3l2 1-2 2",
  play: "M7 4l13 8-13 8z",
  pause: "M8 4v16M16 4v16",
}

export function nodeOf(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.setAttribute("class", className)
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

export function codeLineNumbers(text) {
  const value = String(text ?? "")
  if (value === "") return ""
  let newlines = 0
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) newlines += 1
  }
  const count = newlines + (value.endsWith("\n") ? 0 : 1)
  const parts = []
  for (let line = 1; line <= count; line += 1) parts.push(String(line))
  return parts.join("\n")
}

export function svgOf(doc, tag) {
  return doc.createElementNS(SVG_NS, tag)
}

export function setClass(node, className) {
  if (node.getAttribute("class") !== className) node.setAttribute("class", className)
}

export function setAttr(node, name, value) {
  if (value === null || value === undefined) {
    if (node.hasAttribute(name)) node.removeAttribute(name)
    return
  }
  const text = String(value)
  if (node.getAttribute(name) !== text) node.setAttribute(name, text)
}

export function setText(node, value) {
  const text = String(value ?? "")
  if (node.textContent !== text) node.textContent = text
}

export function setHidden(node, hidden) {
  const next = hidden === true
  if (node.hidden !== next) node.hidden = next
}

export function setProp(node, name, value) {
  if (node[name] !== value) node[name] = value
}

export function setData(node, name, value) {
  if (value === null || value === undefined || value === "") setAttr(node, name, null)
  else setAttr(node, name, String(value))
}

export function textNodeOf(doc, text) {
  const value = String(text ?? "")
  if (typeof doc.createTextNode === "function") return doc.createTextNode(value)
  const holder = doc.createElement("span")
  holder.textContent = value
  return holder.firstChild ?? holder
}

export function numberArg(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function arrayOf(value) {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  return [value]
}

export function entryFor(inst, key, type, doc, tag, className) {
  let entry = inst.entries.get(key)
  if (!entry || entry.type !== type) {
    const el = nodeOf(doc, tag, className)
    entry = { type, key, el, wired: false }
    inst.entries.set(key, entry)
  } else if (className !== undefined) {
    setClass(entry.el, className)
  }
  return entry
}

export function reconcileMounted(parentEl, entry, targets) {
  const prev = Array.isArray(entry.mounted) ? entry.mounted : []
  const wanted = new Set(targets)
  for (const old of prev) {
    if (!wanted.has(old) && old.parentNode === parentEl) parentEl.removeChild(old)
  }
  const mounted = prev.filter((el) => wanted.has(el))
  for (let index = 0; index < targets.length; index += 1) {
    const el = targets[index]
    if (mounted[index] === el) continue
    const at = mounted.indexOf(el)
    if (at >= 0) mounted.splice(at, 1)
    const reference = mounted[index] ?? null
    parentEl.insertBefore(el, reference)
    mounted.splice(index, 0, el)
  }
  while (mounted.length > targets.length) {
    const extra = mounted.pop()
    if (extra && extra.parentNode === parentEl) parentEl.removeChild(extra)
  }
  entry.mounted = mounted
}

export function renderIconNode(doc, name) {
  const pathData = ICON_PATHS[name] ?? ICON_PATHS.info
  const span = nodeOf(doc, "span", "iui-icon")
  span.setAttribute("aria-hidden", "true")
  const svg = svgOf(doc, "svg")
  setAttr(svg, "viewBox", "0 0 24 24")
  setAttr(svg, "width", "18")
  setAttr(svg, "height", "18")
  setAttr(svg, "fill", "none")
  const path = svgOf(doc, "path")
  setAttr(path, "d", pathData)
  setAttr(path, "fill", "none")
  setAttr(path, "stroke", "currentColor")
  setAttr(path, "stroke-width", "1.5")
  setAttr(path, "stroke-linecap", "round")
  setAttr(path, "stroke-linejoin", "round")
  svg.appendChild(path)
  span.appendChild(svg)
  return span
}

function inlineNode(doc, item) {
  if (item === null || item === undefined) return null
  if (item.type === "text") return textNodeOf(doc, item.text)
  if (item.type === "strong") {
    const el = nodeOf(doc, "strong", "iui-strong")
    el.replaceChildren(...renderInlineNodes(doc, item.children))
    return el
  }
  if (item.type === "em") {
    const el = nodeOf(doc, "em", "iui-em")
    el.replaceChildren(...renderInlineNodes(doc, item.children))
    return el
  }
  if (item.type === "inlineCode") {
    const el = nodeOf(doc, "code", "iui-code")
    if (Array.isArray(item.children) && item.children.length > 0) el.replaceChildren(...renderInlineNodes(doc, item.children))
    else el.textContent = String(item.text ?? "")
    return el
  }
  if (item.type === "link") {
    const el = nodeOf(doc, "a", "iui-link")
    setAttr(el, "href", item.href)
    setAttr(el, "target", "_blank")
    setAttr(el, "rel", "noopener noreferrer")
    el.replaceChildren(...renderInlineNodes(doc, item.children))
    return el
  }
  if (item.type === "inlineIcon") return renderIconNode(doc, item.name)
  return textNodeOf(doc, item.text ?? "")
}

export function renderInlineNodes(doc, items) {
  const nodes = []
  for (const item of Array.isArray(items) ? items : []) {
    const node = inlineNode(doc, item)
    if (node !== null) nodes.push(node)
  }
  return nodes
}

export function setInlineContent(el, doc, items) {
  el.replaceChildren(...renderInlineNodes(doc, items))
}
