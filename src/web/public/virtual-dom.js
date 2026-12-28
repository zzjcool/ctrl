import { finite } from "./virtual-geometry.js"

export function px(value) {
  return `${Math.max(0, Math.round(value * 100) / 100)}px`
}

export function findScrollParent(start, win) {
  let node = start && start.parentElement
  const targetWindow = win || (typeof window !== "undefined" ? window : null)
  while (node) {
    const style = targetWindow && typeof targetWindow.getComputedStyle === "function" ? targetWindow.getComputedStyle(node) : null
    const overflowY = style && typeof style.overflowY === "string" ? style.overflowY : ""
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return node
    node = node.parentElement
  }
  const doc = start && start.ownerDocument ? start.ownerDocument : null
  return doc ? doc.scrollingElement || doc.documentElement || null : null
}

export function measureRect(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return { top: 0, height: 0, width: 0 }
  const rect = node.getBoundingClientRect()
  return {
    top: finite(rect && rect.top, 0),
    height: Math.max(0, finite(rect && rect.height, 0)),
    width: Math.max(0, finite(rect && rect.width, 0)),
  }
}

export function measureHeight(node) {
  if (!node) return 0
  const rect = measureRect(node)
  if (rect.height > 0) return rect.height
  if (typeof node.getBoundingClientRect !== "function") return finite(node.offsetHeight, 0)
  return 0
}

export function clearChildren(host) {
  if (!host) return
  if (typeof host.replaceChildren === "function") host.replaceChildren()
  else if (typeof host.textContent === "string") host.textContent = ""
  else if (Array.isArray(host.children)) host.children.length = 0
}

export function appendNode(host, node) {
  if (!host || !node) return
  if (typeof host.appendChild === "function") host.appendChild(node)
  else if (Array.isArray(host.children)) host.children.push(node)
}

export function insertNode(host, node, reference) {
  if (host && node && typeof host.insertBefore === "function") {
    try {
      host.insertBefore(node, reference || null)
      return
    } catch {}
  }
  appendNode(host, node)
}

export function removeNode(node) {
  if (!node) return
  if (typeof node.remove === "function") {
    try {
      node.remove()
      return
    } catch {}
  }
  const parent = node.parentElement || node.parentNode
  if (!parent) return
  if (Array.isArray(parent.children)) {
    const at = parent.children.indexOf(node)
    if (at >= 0) parent.children.splice(at, 1)
  }
}

export function setStyle(node, name, value) {
  if (!node || !node.style) return
  if (typeof node.style.setProperty === "function") node.style.setProperty(name, value)
  else node.style[name] = value
}

export function getStyleValue(node, name) {
  if (!node || !node.style) return ""
  if (typeof node.style.getPropertyValue === "function") return String(node.style.getPropertyValue(name) || "")
  return node.style[name] === undefined ? "" : String(node.style[name])
}

export function toggleClass(node, name, on) {
  if (!node) return
  if (node.classList && typeof node.classList.toggle === "function") {
    node.classList.toggle(name, on)
    return
  }
  if (typeof node.className === "string") {
    const names = new Set(node.className.split(/\s+/).filter(Boolean))
    if (on) names.add(name)
    else names.delete(name)
    node.className = Array.from(names).join(" ")
  }
}

export function setAttr(node, name, value) {
  if (!node) return
  if (typeof node.setAttribute === "function") node.setAttribute(name, String(value))
  else if (node.attributes && typeof node.attributes.set === "function") node.attributes.set(name, String(value))
}

export function removeAttr(node, name) {
  if (!node) return
  if (typeof node.removeAttribute === "function") node.removeAttribute(name)
  else if (node.attributes && typeof node.attributes.delete === "function") node.attributes.delete(name)
}

export function attrValue(node, name) {
  if (!node) return null
  if (typeof node.getAttribute === "function") return node.getAttribute(name)
  if (node.attributes && typeof node.attributes.get === "function") return node.attributes.get(name)
  return null
}

export function nodeContains(node, target) {
  if (!node || !target) return false
  if (node === target) return true
  if (typeof node.contains === "function") {
    try {
      return node.contains(target)
    } catch {
      return false
    }
  }
  let current = target
  while (current) {
    if (current === node) return true
    current = current.parentElement || current.parentNode || null
  }
  return false
}

export function isAttached(node, host) {
  return Boolean(node && host && (node.parentElement === host || node.parentNode === host))
}

export function measureGap(win, host, override) {
  if (typeof override === "number" && Number.isFinite(override)) return Math.max(0, override)
  if (!win || typeof win.getComputedStyle !== "function" || !host) return 0
  let style = null
  try {
    style = win.getComputedStyle(host)
  } catch {
    style = null
  }
  if (!style) return 0
  const raw = typeof style.rowGap === "string" && style.rowGap !== "normal" ? style.rowGap : style.gap
  const value = Number.parseFloat(String(raw || ""))
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

export function listTagFor(host) {
  const tag = host && typeof host.tagName === "string" ? host.tagName.toUpperCase() : ""
  return tag === "UL" || tag === "OL" ? "li" : "div"
}

export function isListTag(host) {
  const tag = host && typeof host.tagName === "string" ? host.tagName.toUpperCase() : ""
  return tag === "UL" || tag === "OL"
}

function nextSiblingOf(node) {
  return node && node.nextSibling !== undefined ? node.nextSibling : null
}

export function orderDesired(host, desired, protectedNodes) {
  let next = null
  for (let index = desired.length - 1; index >= 0; index -= 1) {
    const node = desired[index]
    if (protectedNodes.has(node)) {
      next = node
      continue
    }
    if (isAttached(node, host) && nextSiblingOf(node) === next) {
      next = node
      continue
    }
    insertNode(host, node, next)
    next = node
  }
}

export function sameNodes(left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false
  return true
}
