import { Marked } from "./vendor/marked/marked.esm.js"
import { IUI_FENCE_LANG, IUI_INVALID_NOTE, IUI_SOURCE_LIMIT } from "./iui-base.js"
import { iuiCheck } from "./iui-parse.js"

const TABLE_ALIGNMENTS = ["left", "center", "right"]

function fenceLang(token) {
  const first = String(token.lang ?? "")
    .trim()
    .split(/\s+/)[0]
  return first.replace(/[^A-Za-z0-9+#._-]/g, "")
}

function fenceClosed(token) {
  const source = String(token.raw ?? "").replace(/\s+$/, "")
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(source)
  if (!open || source.indexOf("\n") === -1) return false
  const marker = open[1][0]
  const last = source.slice(source.lastIndexOf("\n") + 1).trim()
  return last.length >= open[1].length && last.split("").every((char) => char === marker)
}

function fenceTail(raw) {
  const text = String(raw ?? "").trim()
  const at = text.search(/\s/)
  return at === -1 ? "" : text.slice(at + 1).trim()
}

function tableAlign(aligns, index) {
  const align = aligns[index]
  return TABLE_ALIGNMENTS.includes(align) ? ` style="text-align:${align}"` : ""
}

function tableLabel(cell, parser) {
  const inline = parser === undefined || cell === undefined ? "" : String(parser.parseInline(cell.tokens))
  const text = unescapeHtml(inline.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim()
  return text === "" ? "" : ` data-label="${escapeHtml(text)}"`
}

const proseParser = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    space() {
      return ""
    },
    paragraph({ tokens }) {
      return `<p class="prose">${this.parser.parseInline(tokens)}</p>`
    },
    heading({ tokens, depth }) {
      return `<h${depth}>${this.parser.parseInline(tokens)}</h${depth}>`
    },
    blockquote({ tokens }) {
      return `<blockquote>${this.parser.parse(tokens)}</blockquote>`
    },
    checkbox({ checked }) {
      return `<input ${checked ? 'checked="" ' : ""}disabled="" type="checkbox" class="prose-task-input"> `
    },
    hr() {
      return "<hr>"
    },
    code(token) {
      return fenceHtml(fenceLang(token), escapeHtml(String(token.text ?? "")), fenceClosed(token), fenceTail(token.lang))
    },
    table(token) {
      const aligns = token.align ?? []
      const width = token.header.length
      const row = (cells, tag) => {
        const parts = []
        for (let index = 0; index < width; index += 1) {
          const cell = cells[index]
          const inner = cell ? this.parser.parseInline(cell.tokens) : ""
          const label = tag === "td" ? tableLabel(token.header[index], this.parser) : ""
          parts.push(`<${tag}${label}${tableAlign(aligns, index)}>${inner}</${tag}>`)
        }
        return parts.join("")
      }
      const head = `<thead><tr>${row(token.header, "th")}</tr></thead>`
      const body = token.rows.map((cells) => `<tr>${row(cells, "td")}</tr>`).join("")
      return `<div class="table-wrap"><table>${head}<tbody>${body}</tbody></table></div>`
    },
    list(token) {
      const tag = token.ordered ? "ol" : "ul"
      const start = token.ordered && Number(token.start) > 1 ? ` start="${Number(token.start)}"` : ""
      const items = token.items.map((item) => this.listitem(item)).join("")
      return `<${tag}${start}>${items}</${tag}>`
    },
    listitem(item) {
      return `<li>${this.parser.parse(item.tokens)}</li>`
    },
    link(token) {
      const href = String(token.href ?? "")
      if (!isSafeUrl(href)) return escapeHtml(String(token.raw ?? ""))
      const label = this.parser.parseInline(token.tokens)
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
    },
    image(token) {
      const src = String(token.href ?? "")
      if (!isSafeUrl(src)) return escapeHtml(String(token.raw ?? ""))
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(String(token.text ?? ""))}" loading="lazy" decoding="async">`
    },
    html(token) {
      const text = escapeHtml(String(token.text ?? ""))
      if (!token.block) return text
      return `<p class="prose">${text.replace(/\n+$/, "").split("\n").join("<br>")}</p>`
    },
  },
})

export function renderMarkdown(text) {
  return String(proseParser.parse(String(text ?? ""))).trim()
}

let inlineParserInstance = null

function inlineParser() {
  if (inlineParserInstance === null) inlineParserInstance = new proseParser.Parser(proseParser.defaults)
  return inlineParserInstance
}

function inlineFlow(tokens) {
  const parser = inlineParser()
  const parts = []
  for (const token of Array.isArray(tokens) ? tokens : []) {
    const type = token.type
    if (type === "space" || type === "hr") continue
    if (type === "paragraph" || type === "heading") {
      const part = parser.parseInline(token.tokens).trim()
      if (part !== "") parts.push(part)
      continue
    }
    if (type === "text" || type === "strong" || type === "em" || type === "del" || type === "link") {
      const part = parser.parseInline([token]).trim()
      if (part !== "") parts.push(part)
      continue
    }
    if (type === "list") {
      const items = token.items.map((item) => inlineFlow(item.tokens)).filter((part) => part !== "")
      if (items.length > 0) parts.push(items.join(" · "))
      continue
    }
    if (type === "table") {
      const cell = (entry) => parser.parseInline(entry.tokens).trim()
      const line = (cells) => cells.map(cell).filter((part) => part !== "").join(" ")
      for (const cells of [token.header, ...token.rows]) {
        const part = line(cells)
        if (part !== "") parts.push(part)
      }
      continue
    }
    if (type === "blockquote") {
      const part = inlineFlow(token.tokens)
      if (part !== "") parts.push(part)
      continue
    }
    if (type === "code") {
      parts.push(`<code>${escapeHtml(String(token.text ?? ""))}</code>`)
      continue
    }
    const raw = escapeHtml(String(token.raw ?? "").trim())
    if (raw !== "") parts.push(raw)
  }
  return parts.join("<br>")
}

export function renderMarkdownInline(text) {
  return inlineFlow(proseParser.lexer(String(text ?? ""))).trim()
}

export function paintMarkdownInline(node, rawText) {
  const source = String(rawText ?? "")
  const html = renderMarkdownInline(source)
  if (html === source) {
    node.textContent = source
    return node
  }
  node.innerHTML = html
  return node
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export function isSafeUrl(url) {
  const candidate = url.toLowerCase()
  return candidate.startsWith("http://") || candidate.startsWith("https://")
}

function unescapeHtml(text) {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => {
    if (entity === "&amp;") return "&"
    if (entity === "&lt;") return "<"
    if (entity === "&gt;") return ">"
    if (entity === "&quot;") return '"'
    return "'"
  })
}

const CARD_KIND = "card"
const CARD_TYPES = ["table", "list", "callout"]
const CARD_VARIANTS = ["info", "warn", "danger", "success"]
const CARD_SOURCE_LIMIT = 50 * 1024
const CARD_TEXT_LIMIT = 2000
const CARD_TITLE_LIMIT = 200
const CARD_ITEM_LIMIT = 100
const CARD_HEADER_LIMIT = 20
const CARD_DEPTH_LIMIT = 3
const CARD_CACHE_LIMIT = 200
const CARD_INVALID_NOTE = "这张卡片的数据不完整，已按原文显示"
const CARD_NONFINITE = "card-nonfinite-number"

const cardCache = new Map()

function cardFail(reason) {
  return { ok: false, note: `${CARD_INVALID_NOTE}；${reason}` }
}

function cardPlain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function cardString(value, limit) {
  const ceiling = limit ?? CARD_TEXT_LIMIT
  return typeof value === "string" && value.length <= ceiling ? value : null
}

function cardReviver(_key, value) {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error(CARD_NONFINITE)
  return value
}

function cardTable(value) {
  const headers = value.headers
  if (!Array.isArray(headers) || headers.length < 1 || headers.length > CARD_HEADER_LIMIT) {
    return cardFail(`headers 必须是 1-${CARD_HEADER_LIMIT} 列的字符串数组`)
  }
  for (const header of headers) {
    if (cardString(header) === null) return cardFail("headers 的每一项都必须是不超过 2000 字的字符串")
  }
  const rows = value.rows
  if (!Array.isArray(rows) || rows.length > CARD_ITEM_LIMIT) {
    return cardFail(`rows 必须是不超过 ${CARD_ITEM_LIMIT} 行的二维字符串数组`)
  }
  const built = []
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== headers.length) {
      return cardFail("rows 的每一行都必须和 headers 一样宽")
    }
    const cells = []
    for (const cell of row) {
      const text = cardString(cell)
      if (text === null) return cardFail("rows 的每一格都必须是不超过 2000 字的字符串")
      cells.push(text)
    }
    built.push(cells)
  }
  return { ok: true, card: { type: "table", headers: [...headers], rows: built } }
}

function cardItems(items, depth) {
  if (depth > CARD_DEPTH_LIMIT) return null
  if (!Array.isArray(items) || items.length < 1 || items.length > CARD_ITEM_LIMIT) return null
  const built = []
  for (const item of items) {
    if (typeof item === "string") {
      const text = cardString(item)
      if (text === null) return null
      built.push({ text })
      continue
    }
    if (!cardPlain(item)) return null
    const text = cardString(item.text)
    if (text === null) return null
    if (item.items === undefined) {
      built.push({ text })
      continue
    }
    const children = cardItems(item.items, depth + 1)
    if (children === null) return null
    built.push({ text, items: children })
  }
  return built
}

function cardList(value) {
  const items = cardItems(value.items, 1)
  if (items === null) {
    return cardFail(`items 必须是字符串或 {text, items} 组成的数组，最多 ${CARD_ITEM_LIMIT} 项、嵌套最多 ${CARD_DEPTH_LIMIT} 层`)
  }
  return { ok: true, card: { type: "list", items } }
}

function cardCallout(value) {
  const variant = value.variant
  if (typeof variant !== "string" || !CARD_VARIANTS.includes(variant)) {
    return cardFail(`variant 必须是 ${CARD_VARIANTS.join(" / ")} 之一`)
  }
  let title = null
  if (value.title !== undefined) {
    title = cardString(value.title, CARD_TITLE_LIMIT)
    if (title === null) return cardFail(`title 必须是不超过 ${CARD_TITLE_LIMIT} 字的字符串`)
  }
  const body = cardString(value.body)
  if (body === null) return cardFail("body 必须是不超过 2000 字的字符串")
  return { ok: true, card: { type: "callout", variant, title, body } }
}

function cardCheck(value) {
  if (!cardPlain(value)) return cardFail("顶层必须是一个对象")
  const type = value.type
  if (typeof type !== "string" || !CARD_TYPES.includes(type)) {
    return cardFail(`type 必须是 ${CARD_TYPES.join(" / ")} 之一`)
  }
  if (type === "table") return cardTable(value)
  if (type === "list") return cardList(value)
  return cardCallout(value)
}

function cardCheckSource(text) {
  if (!text.trim()) return cardFail("卡片内容是空的")
  if (text.length > CARD_SOURCE_LIMIT) return cardFail(`卡片原文超过 ${CARD_SOURCE_LIMIT} 字符`)
  let value
  try {
    value = JSON.parse(text, cardReviver)
  } catch (error) {
    const code = error instanceof Error ? error.message : ""
    return cardFail(code === CARD_NONFINITE ? "数字必须是有限数" : "JSON 解析失败")
  }
  return cardCheck(value)
}

export function cardParse(source) {
  const text = String(source ?? "")
  const cached = cardCache.get(text)
  if (cached !== undefined) return cached
  const checked = cardCheckSource(text)
  if (cardCache.size >= CARD_CACHE_LIMIT) cardCache.clear()
  cardCache.set(text, checked)
  return checked
}

function cardFenceHtml(raw, label, code) {
  const checked = cardParse(raw)
  const note = checked.ok ? "" : `<p class="fence-note disclosure-label">${escapeHtml(checked.note)}</p>`
  const state = checked.ok ? "pending" : "invalid"
  const source = checked.ok ? ` data-card-src="${escapeHtml(raw)}"` : ""
  return `<div class="fence fence-card" data-card-state="${state}"${source}>${label}${note}${code}</div>`
}

const HTML_KIND = "html"
export const HTML_SOURCE_LIMIT = 64 * 1024
const HTML_CACHE_LIMIT = 200
const HTML_INVALID_NOTE = "这个内嵌页面没有渲染，已按原文显示"

const htmlCache = new Map()

function htmlFail(reason) {
  return { ok: false, note: `${HTML_INVALID_NOTE}；${reason}` }
}

function htmlCheckSource(text, limit = HTML_SOURCE_LIMIT) {
  if (!text.trim()) return htmlFail("这段 HTML 是空的")
  if (text.length > limit) return htmlFail(`这段 HTML 超过 ${limit} 字符`)
  return { ok: true, source: text }
}

export function htmlParse(source, limit = HTML_SOURCE_LIMIT) {
  const text = String(source ?? "")
  if (limit !== HTML_SOURCE_LIMIT) return htmlCheckSource(text, limit)
  const cached = htmlCache.get(text)
  if (cached !== undefined) return cached
  const checked = htmlCheckSource(text, limit)
  if (htmlCache.size >= HTML_CACHE_LIMIT) htmlCache.clear()
  htmlCache.set(text, checked)
  return checked
}

function htmlFenceHtml(raw, label, code) {
  const checked = htmlParse(raw)
  const note = checked.ok ? "" : `<p class="fence-note disclosure-label">${escapeHtml(checked.note)}</p>`
  const state = checked.ok ? "pending" : "invalid"
  const source = checked.ok ? ` data-html-src="${escapeHtml(raw)}"` : ""
  return `<div class="fence fence-html" data-html-state="${state}"${source}>${label}${note}${code}</div>`
}

const IUI_KIND = IUI_FENCE_LANG

function iuiFenceInvalid(note, label, code) {
  return `<div class="fence fence-iui" data-iui-state="invalid">${label}<p class="fence-note disclosure-label">${escapeHtml(note)}</p>${code}</div>`
}

function iuiFenceHtml(raw, label, code, closed) {
  if (raw.length > IUI_SOURCE_LIMIT) {
    return iuiFenceInvalid(`UI 源超过 ${IUI_SOURCE_LIMIT} 字符，已按原文显示`, label, code)
  }
  if (!closed) {
    return `<div class="fence fence-iui" data-iui-state="pending" data-iui-streaming="1" data-iui-src="${escapeHtml(raw)}">${label}${code}</div>`
  }
  const checked = iuiCheck(raw)
  if (!checked.ok) return iuiFenceInvalid(checked.note || IUI_INVALID_NOTE, label, code)
  return `<div class="fence fence-iui" data-iui-state="pending" data-iui-streaming="0" data-iui-src="${escapeHtml(raw)}">${label}${code}</div>`
}

export function iuiHostOf(block) {
  const sourceMatch = /data-iui-src="([^"]*)"/.exec(String(block ?? ""))
  if (sourceMatch === null) return null
  const streamMatch = /data-iui-streaming="([01])"/.exec(String(block ?? ""))
  return { source: unescapeHtml(sourceMatch[1] ?? ""), streaming: streamMatch !== null && streamMatch[1] === "1" }
}

const PREVIEW_KIND = "preview"
const PREVIEW_PATH_LIMIT = 512
const PREVIEW_COUNT_LIMIT = 20
const PREVIEW_IMAGE_PATH = /\.(png|jpe?g|webp|gif)$/i
const PREVIEW_INVALID_NOTE = "这个引用预览没有可用的路径，路径要以 / 开头"

export function previewParse(source) {
  const paths = []
  for (const line of String(source ?? "").split("\n")) {
    const value = line.trim()
    if (value === "" || value.startsWith("#")) continue
    if (!value.startsWith("/") || value.length > PREVIEW_PATH_LIMIT) return { ok: false, note: PREVIEW_INVALID_NOTE }
    if (paths.length >= PREVIEW_COUNT_LIMIT) return { ok: false, note: PREVIEW_INVALID_NOTE }
    paths.push(value)
  }
  if (paths.length < 1) return { ok: false, note: PREVIEW_INVALID_NOTE }
  return { ok: true, paths }
}

function previewFenceHtml(raw, code) {
  const checked = previewParse(raw)
  const note = checked.ok ? "" : `<p class="fence-note disclosure-label">${escapeHtml(checked.note)}</p>`
  const state = checked.ok ? "pending" : "invalid"
  const source = checked.ok ? ` data-preview-src="${escapeHtml(checked.paths.join("\n"))}"` : ""
  const images = checked.ok && checked.paths.every((path) => PREVIEW_IMAGE_PATH.test(path)) ? ` data-preview-image="1"` : ""
  return `<div class="fence fence-preview" data-preview-state="${state}"${source}${images}>${note}${code}</div>`
}

function fenceHtml(lang, body, closed, tail = "") {
  const label = lang ? `<div class="fence-lang">${lang}</div>` : ""
  const code = `<pre><code class="fence-code">${body}</code></pre>`
  const kind = lang.toLowerCase()
  if (kind === CARD_KIND && closed) return cardFenceHtml(unescapeHtml(body), label, code)
  if (kind === HTML_KIND && closed) return htmlFenceHtml(unescapeHtml(body), label, code)
  if (kind === PREVIEW_KIND && closed) return previewFenceHtml(unescapeHtml(tail === "" ? body : `${tail}\n${body}`), code)
  if (kind === IUI_KIND) return iuiFenceHtml(unescapeHtml(body), label, code, closed)
  if (!closed || kind !== "mermaid") return `<div class="${lang ? "fence" : "fence fence-plain"}">${label}${code}</div>`
  const source = escapeHtml(unescapeHtml(body))
  return `<div class="fence fence-mermaid" data-mermaid-state="pending" data-mermaid-src="${source}">${code}</div>`
}
