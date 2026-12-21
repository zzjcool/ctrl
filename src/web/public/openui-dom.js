import { isOpenuiPending, textOf } from "./openui-dsl.js"

const SVG_NS = "http://www.w3.org/2000/svg"
export const CLIP_MARK = "…"

export function clip(value, limit) {
  const text = String(value ?? "")
  if (text.length <= limit) return text
  return text.slice(0, Math.max(0, limit - 1)) + CLIP_MARK
}

export function nodeOf(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.setAttribute("class", className)
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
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

export function textOrEmpty(value, limit) {
  if (isOpenuiPending(value)) return CLIP_MARK
  return clip(textOf(value), limit)
}

export function arrayOf(value) {
  if (isOpenuiPending(value)) return []
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  return [value]
}

export function numberArg(value, fallback) {
  if (isOpenuiPending(value)) return fallback
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

