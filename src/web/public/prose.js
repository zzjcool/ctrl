import { t, onLocaleChange } from "./i18n.js"
import { iuiHostOf, renderMarkdown } from "./markdown.js"
import { cardPaint } from "./card.js"
import { htmlPaint } from "./html.js"
import { mermaidPaint } from "./mermaid.js"
import { previewPaint } from "./preview.js"
import { iuiPaint } from "./iui.js"
import { proseArrive } from "./arrival.js"

function renderProse(container, rawText) {
  const html = renderMarkdown(String(rawText ?? ""))
  if (prosePatch(container, html)) return
  container.innerHTML = html
  if ((container.classList && typeof container.classList.contains === "function" && container.classList.contains("focus-md")) || (typeof container.closest === "function" && container.closest("#focus-detail, .work-detail, .job-detail"))) for (const img of container.querySelectorAll('img[loading="lazy"]')) img.setAttribute("loading", "eager")
  proseCache.set(container, proseSplit(html))
  for (const host of container.querySelectorAll("[data-card-src]")) cardPaint(host)
  for (const host of container.querySelectorAll("[data-html-src]")) htmlPaint(host)
  for (const host of container.querySelectorAll("[data-mermaid-src]")) mermaidPaint(host)
  for (const host of container.querySelectorAll("[data-preview-src]")) previewPaint(host)
  for (const host of container.querySelectorAll("[data-iui-src]")) iuiPaint(host)
  mountCodeCopy(container)
}

let COPY_LABEL = t("tools.copy")
onLocaleChange(() => { COPY_LABEL = t("tools.copy") })

let COPIED_LABEL = t("tools.copied")
onLocaleChange(() => { COPIED_LABEL = t("tools.copied") })

let COPY_FAILED_LABEL = t("focus.copy-failed")
onLocaleChange(() => { COPY_FAILED_LABEL = t("focus.copy-failed") })

const COPY_RESET_MS = 1600

const PROSE_EMBED_CLASSES = new Set([
  "card-embed",
  "html-embed",
  "mermaid-embed",
  "preview-embed",
  "fence-card",
  "fence-html",
  "fence-mermaid",
  "fence-preview",
  "fence-iui",
])

function proseParent(node) {
  if (!node) return null
  return node.parentNode ?? node.parentElement ?? null
}

function proseClasses(node) {
  if (!node) return []
  const className = typeof node.className === "string" ? node.className : ""
  const attr = typeof node.getAttribute === "function" ? node.getAttribute("class") : ""
  return String(`${className} ${attr ?? ""}`).split(/\s+/).filter((name) => name !== "")
}

function proseEmbedded(node) {
  for (const name of proseClasses(node)) {
    if (PROSE_EMBED_CLASSES.has(name)) return true
  }
  return false
}

function prosePreOf(code) {
  let current = proseParent(code)
  while (current) {
    if (String(current.tagName ?? "").toLowerCase() === "pre") return current
    current = proseParent(current)
  }
  return null
}

function proseInEmbed(node, stopAt) {
  let current = node
  while (current) {
    if (proseEmbedded(current)) return true
    if (current === stopAt) break
    current = proseParent(current)
  }
  return false
}

function timerHost() {
  if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") return window
  return globalThis
}

function clipboardFor(options) {
  if (options && options.clipboard !== undefined) return options.clipboard
  if (typeof navigator !== "undefined" && navigator && navigator.clipboard) return navigator.clipboard
  if (typeof window !== "undefined" && window && window.navigator && window.navigator.clipboard) return window.navigator.clipboard
  return null
}

async function copyCodeText(text, clipboard) {
  try {
    const target = clipboard === undefined ? clipboardFor(null) : clipboard
    if (!target || typeof target.writeText !== "function") return false
    await target.writeText(String(text ?? ""))
    return true
  } catch {
    return false
  }
}

function proseCodeText(code) {
  if (!code) return ""
  return typeof code.textContent === "string" ? code.textContent : ""
}

function hasProseCopy(pre) {
  if (!pre) return false
  if (typeof pre.querySelectorAll === "function") return pre.querySelectorAll(".prose-copy").length > 0
  return false
}

function proseDocOf(node) {
  if (node && node.ownerDocument && typeof node.ownerDocument.createElement === "function") return node.ownerDocument
  if (typeof document !== "undefined" && document && typeof document.createElement === "function") return document
  return null
}

function mountCopyButton(pre, code, options) {
  if (!pre || hasProseCopy(pre)) return false
  const doc = proseDocOf(pre) ?? proseDocOf(code)
  if (!doc) return false
  const button = doc.createElement("button")
  button.setAttribute("type", "button")
  button.setAttribute("class", "prose-copy")
  button.setAttribute("aria-label", t("prose.copy-code"))
  button.className = "prose-copy"
  button.textContent = COPY_LABEL
  let resetTimer = 0
  button.addEventListener("click", () => {
    const host = timerHost()
    if (resetTimer !== 0) host.clearTimeout(resetTimer)
    void copyCodeText(proseCodeText(code), options && options.clipboard).then((ok) => {
      button.textContent = ok ? COPIED_LABEL : COPY_FAILED_LABEL
      resetTimer = host.setTimeout(() => {
        resetTimer = 0
        button.textContent = COPY_LABEL
      }, COPY_RESET_MS)
    })
  })
  pre.appendChild(button)
  return true
}

function mountCodeCopy(root, options) {
  if (!root || typeof root.querySelectorAll !== "function") return 0
  const codes = []
  if (typeof root.matches === "function" && root.matches(".fence-code")) codes.push(root)
  else codes.push(...root.querySelectorAll(".fence-code"))
  let mounted = 0
  for (const code of codes) {
    if (proseInEmbed(code, root)) continue
    const pre = prosePreOf(code)
    if (!pre || proseInEmbed(pre, root)) continue
    if (mountCopyButton(pre, code, options)) mounted += 1
  }
  return mounted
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
  for (const host of proseHosts(nodes, "data-iui-src")) iuiPaint(host)
  for (const node of nodes) mountCodeCopy(node)
}

function proseReuseIui(node, oldBlock, newBlock) {
  if (!node || node.nodeType !== 1 || typeof node.getAttribute !== "function") return false
  if (node.getAttribute("data-iui-state") === "invalid") return false
  if (typeof node.hasAttribute !== "function" || !node.hasAttribute("data-iui-src")) return false
  if (iuiHostOf(oldBlock) === null) return false
  const next = iuiHostOf(newBlock)
  if (next === null) return false
  node.setAttribute("data-iui-src", next.source)
  node.setAttribute("data-iui-streaming", next.streaming ? "1" : "0")
  iuiPaint(node)
  return true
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
  if (keep < cached.length && keep < blocks.length && proseReuseIui(live[keep], cached[keep], blocks[keep])) {
    cached[keep] = blocks[keep]
    keep += 1
    while (keep < blocks.length && keep < cached.length && cached[keep] === blocks[keep]) keep += 1
    if (keep === cached.length && keep === blocks.length) {
      proseCache.set(container, blocks)
      return true
    }
  }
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
  if ((container.classList && typeof container.classList.contains === "function" && container.classList.contains("focus-md")) || (typeof container.closest === "function" && container.closest("#focus-detail, .work-detail, .job-detail"))) for (const img of container.querySelectorAll('img[loading="lazy"]')) img.setAttribute("loading", "eager")
  return true
}

export { renderProse, prosePatch, mountCodeCopy, copyCodeText }
