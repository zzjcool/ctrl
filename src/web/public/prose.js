import { renderMarkdown } from "./markdown.js"
import { cardPaint } from "./card.js"
import { htmlPaint } from "./html.js"
import { mermaidPaint } from "./mermaid.js"
import { previewPaint } from "./preview.js"
import { proseArrive } from "./arrival.js"

function renderProse(container, rawText) {
  const html = renderMarkdown(String(rawText ?? ""))
  if (prosePatch(container, html)) return
  container.innerHTML = renderMarkdown(String(rawText ?? ""))
  proseCache.set(container, proseSplit(html))
  for (const host of container.querySelectorAll("[data-card-src]")) cardPaint(host)
  for (const host of container.querySelectorAll("[data-html-src]")) htmlPaint(host)
  for (const host of container.querySelectorAll("[data-mermaid-src]")) mermaidPaint(host)
  for (const host of container.querySelectorAll("[data-preview-src]")) previewPaint(host)
}

const PROSE_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

const proseCache = new WeakMap()

function proseSplit(html) {
  const source = String(html ?? "")
  const blocks = []
  let index = 0
  while (index < source.length) {
    const start = index
    if (source[index] !== "<") {
      while (index < source.length && source[index] !== "<") index += 1
      blocks.push(source.slice(start, index))
      continue
    }
    let depth = 0
    while (index < source.length) {
      if (source[index] !== "<") {
        const next = source.indexOf("<", index)
        index = next === -1 ? source.length : next
        continue
      }
      const close = source.indexOf(">", index)
      if (close === -1) {
        index = source.length
        break
      }
      const tag = source.slice(index, close + 1)
      index = close + 1
      if (tag.startsWith("</")) {
        depth = Math.max(0, depth - 1)
      } else if (!tag.startsWith("<!") && !tag.endsWith("/>") && !PROSE_VOID_TAGS.has(proseTagName(tag))) {
        depth += 1
      }
      if (depth === 0) break
    }
    blocks.push(source.slice(start, index))
  }
  return blocks
}

function proseTagName(tag) {
  const name = /^<\s*([A-Za-z][A-Za-z0-9-]*)/.exec(String(tag ?? ""))
  return name ? name[1].toLowerCase() : ""
}

function proseHosts(nodes, attribute) {
  const found = []
  const selector = `[${attribute}]`
  for (const node of nodes) {
    if (typeof node.matches === "function" && node.matches(selector)) found.push(node)
    if (typeof node.querySelectorAll === "function") found.push(...node.querySelectorAll(selector))
  }
  return found
}

function prosePaint(nodes) {
  for (const host of proseHosts(nodes, "data-card-src")) cardPaint(host)
  for (const host of proseHosts(nodes, "data-html-src")) htmlPaint(host)
  for (const host of proseHosts(nodes, "data-mermaid-src")) mermaidPaint(host)
  for (const host of proseHosts(nodes, "data-preview-src")) previewPaint(host)
}

function prosePatch(container, html) {
  const cached = proseCache.get(container)
  if (!cached) return false
  const live = container.childNodes
  if (!live || live.length !== cached.length) return false
  const blocks = proseSplit(html)
  let keep = 0
  while (keep < blocks.length && keep < cached.length && cached[keep] === blocks[keep]) keep += 1
  if (keep === cached.length && keep === blocks.length) return true
  const doc = container.ownerDocument
  const holder = doc && typeof doc.createElement === "function" ? doc.createElement("div") : null
  if (!holder) return false
  holder.innerHTML = blocks.slice(keep).join("")
  const fresh = Array.from(holder.childNodes ?? [])
  if (fresh.length !== blocks.length - keep) return false
  const taken = Array.from(live)
  for (let index = taken.length - 1; index >= keep; index -= 1) container.removeChild(taken[index])
  for (const node of fresh) container.appendChild(node)
  proseCache.set(container, blocks)
  proseArrive(fresh.slice(Math.max(cached.length - keep, 0)))
  prosePaint(fresh)
  return true
}

export { renderProse, PROSE_VOID_TAGS, proseCache, proseSplit, proseTagName, proseHosts, prosePaint, prosePatch }
