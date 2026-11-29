export function renderMarkdown(text) {
  return renderBlocks(escapeHtml(String(text ?? "")))
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function renderInline(source) {
  const slots = []
  let work = source.replace(/`([^`\n]*)`/g, (_match, code) => {
    slots.push(`<code>${code}</code>`)
    return `\u0000${slots.length - 1}\u0000`
  })
  work = work.replace(/\*\*([^\n]+?)\*\*/g, "<strong>$1</strong>")
  work = work.replace(/\*([^*\n]+?)\*/g, "<em>$1</em>")
  work = work.replace(/\[([^\]\n]*)\]\(([^\s)]*)\)/g, (match, label, url) => {
    if (url.includes("<") || url.includes("\u0000")) return match
    const href = url.trim()
    if (!isSafeUrl(href)) return match
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
  })
  return work.replace(/\u0000(\d+)\u0000/g, (_match, index) => slots[Number(index)] ?? "")
}

export function isSafeUrl(url) {
  const candidate = url.toLowerCase()
  return candidate.startsWith("http://") || candidate.startsWith("https://")
}

function indentWidth(indent) {
  let width = 0
  for (const char of indent) width += char === "\t" ? 2 : 1
  return width
}

function listItemFrom(line) {
  const indent = /^[ \t]*/.exec(line)[0]
  const rest = line.slice(indent.length)
  const depth = Math.floor(indentWidth(indent) / 2)
  const unordered = /^[-*+] (.*)$/.exec(rest)
  if (unordered) return { depth, ordered: false, text: unordered[1] }
  const ordered = /^(\d{1,3})\. (.*)$/.exec(rest)
  if (ordered) return { depth, ordered: true, text: ordered[2] }
  return null
}

function buildList(items, start, depth) {
  const ordered = items[start].ordered
  const tag = ordered ? "ol" : "ul"
  let html = `<${tag}>`
  let index = start
  while (index < items.length && items[index].depth >= depth) {
    const item = items[index]
    if (item.depth > depth || item.ordered !== ordered) break
    index += 1
    let inner = `<li>${renderInline(item.text)}`
    while (index < items.length && items[index].depth > depth) {
      const child = buildList(items, index, items[index].depth)
      inner += child.html
      index = child.next
    }
    inner += "</li>"
    html += inner
  }
  html += `</${tag}>`
  return { html, next: index }
}

function renderList(items) {
  let html = ""
  let index = 0
  while (index < items.length) {
    const built = buildList(items, index, items[index].depth)
    html += built.html
    index = built.next
  }
  return html
}

function quoteHtml(lines) {
  const parts = []
  let buffer = []
  const flush = () => {
    if (!buffer.length) return
    parts.push(`<p class="prose">${buffer.map(renderInline).join("<br>")}</p>`)
    buffer = []
  }
  for (const line of lines) {
    if (!line.trim()) {
      flush()
      continue
    }
    buffer.push(line)
  }
  flush()
  return parts.join("")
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
const HTML_SOURCE_LIMIT = 64 * 1024
const HTML_CACHE_LIMIT = 200
const HTML_INVALID_NOTE = "这个内嵌页面没有渲染，已按原文显示"

const htmlCache = new Map()

function htmlFail(reason) {
  return { ok: false, note: `${HTML_INVALID_NOTE}；${reason}` }
}

function htmlCheckSource(text) {
  if (!text.trim()) return htmlFail("这段 HTML 是空的")
  if (text.length > HTML_SOURCE_LIMIT) return htmlFail(`这段 HTML 超过 ${HTML_SOURCE_LIMIT} 字符`)
  return { ok: true, source: text }
}

export function htmlParse(source) {
  const text = String(source ?? "")
  const cached = htmlCache.get(text)
  if (cached !== undefined) return cached
  const checked = htmlCheckSource(text)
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

function fenceHtml(lang, body, closed) {
  const label = lang ? `<div class="fence-lang">${lang}</div>` : ""
  const code = `<pre><code class="fence-code">${body}</code></pre>`
  const kind = lang.toLowerCase()
  if (kind === CARD_KIND && closed) return cardFenceHtml(unescapeHtml(body), label, code)
  if (kind === HTML_KIND && closed) return htmlFenceHtml(unescapeHtml(body), label, code)
  if (!closed || kind !== "mermaid") return `<div class="fence">${label}${code}</div>`
  const source = escapeHtml(unescapeHtml(body))
  return `<div class="fence fence-mermaid" data-mermaid-state="pending" data-mermaid-src="${source}">${code}</div>`
}

function tableRowFrom(line) {
  if (!line || !line.includes("|")) return null
  const cells = []
  let cell = ""
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === "\\" && line[index + 1] === "|") {
      cell += "|"
      index += 1
      continue
    }
    if (char === "|") {
      cells.push(cell.trim())
      cell = ""
      continue
    }
    cell += char
  }
  cells.push(cell.trim())
  if (cells.length > 1 && cells[0] === "") cells.shift()
  if (cells.length > 1 && cells[cells.length - 1] === "") cells.pop()
  return cells
}

function isTableAlignLine(line) {
  const cells = tableRowFrom(line)
  if (!cells || !cells.length) return false
  return cells.every((cell) => /^:?-+:?$/.test(cell))
}

function tableAlignments(line) {
  const cells = tableRowFrom(line) ?? []
  return cells.map((cell) => {
    const left = cell.startsWith(":")
    const right = cell.endsWith(":")
    if (left && right) return "center"
    if (right) return "right"
    if (left) return "left"
    return ""
  })
}

function tableHtml(lines) {
  const header = tableRowFrom(lines[0]) ?? []
  const aligns = tableAlignments(lines[1])
  const width = header.length
  const style = (index) => (aligns[index] ? ` style="text-align:${aligns[index]}"` : "")
  const row = (cells, tag) => {
    const parts = []
    for (let index = 0; index < width; index += 1) {
      const content = index < cells.length ? renderInline(cells[index]) : ""
      parts.push(`<${tag}${style(index)}>${content}</${tag}>`)
    }
    return parts.join("")
  }
  const head = `<thead><tr>${row(header, "th")}</tr></thead>`
  const body = lines.slice(2).map((line) => `<tr>${row(tableRowFrom(line) ?? [], "td")}</tr>`)
  return `<div class="table-wrap"><table>${head}<tbody>${body.join("")}</tbody></table></div>`
}

function renderBlocks(source) {
  if (!source.trim()) return ""
  const lines = source.split("\n")
  const out = []
  let paragraph = []
  let index = 0

  const flushParagraph = () => {
    while (paragraph.length && !paragraph[0].trim()) paragraph.shift()
    while (paragraph.length && !paragraph[paragraph.length - 1].trim()) paragraph.pop()
    if (!paragraph.length) return
    out.push(`<p class="prose">${paragraph.map(renderInline).join("<br>")}</p>`)
    paragraph = []
  }

  while (index < lines.length) {
    const line = lines[index]
    const open = /^\s*```(.*)$/.exec(line)
    if (open) {
      flushParagraph()
      const lang = open[1].trim().replace(/[^A-Za-z0-9+#._-]/g, "")
      const body = []
      let closed = false
      index += 1
      while (index < lines.length) {
        if (/^\s*```\s*$/.test(lines[index])) {
          index += 1
          closed = true
          break
        }
        body.push(lines[index])
        index += 1
      }
      out.push(fenceHtml(lang, body.join("\n"), closed))
      continue
    }
    if (!line.trim()) {
      flushParagraph()
      index += 1
      continue
    }
    const heading = /^(#{1,6}) (.*)$/.exec(line)
    if (heading) {
      flushParagraph()
      out.push(`<h${heading[1].length}>${renderInline(heading[2])}</h${heading[1].length}>`)
      index += 1
      continue
    }
    if (/^&gt;/.test(line)) {
      flushParagraph()
      const quote = []
      while (index < lines.length && /^&gt;/.test(lines[index])) {
        quote.push(lines[index].replace(/^&gt;\s?/, ""))
        index += 1
      }
      out.push(`<blockquote>${quoteHtml(quote)}</blockquote>`)
      continue
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushParagraph()
      out.push("<hr>")
      index += 1
      continue
    }
    if (tableRowFrom(line) && isTableAlignLine(lines[index + 1])) {
      flushParagraph()
      const rows = [line, lines[index + 1]]
      index += 2
      while (index < lines.length && lines[index].trim() && tableRowFrom(lines[index])) {
        rows.push(lines[index])
        index += 1
      }
      out.push(tableHtml(rows))
      continue
    }
    if (listItemFrom(line)) {
      flushParagraph()
      const items = []
      while (index < lines.length) {
        const item = listItemFrom(lines[index])
        if (!item) break
        items.push(item)
        index += 1
      }
      out.push(renderList(items))
      continue
    }
    paragraph.push(line)
    index += 1
  }
  flushParagraph()
  return out.join("")
}
