import { t } from "./i18n.js"
import {
  IUI_DEPTH_LIMIT,
  IUI_INVALID_NOTE,
  IUI_NODE_LIMIT,
  IUI_PARSE_DEPTH_LIMIT,
  IUI_SOURCE_LIMIT,
  IUI_STATEMENT_LIMIT,
} from "./iui-base.js"
import { iuiComponentSpec } from "./iui-catalog.js"
import { findMatchingBrace, parseExpressionSource, parseIuiStatement } from "./iui-expr.js"

class LimitHit extends Error {}

function tagStartAt(source, pos) {
  if (source[pos] !== "<") return null
  const match = /^<(\/?)([A-Za-z][A-Za-z0-9_.-]*)/.exec(source.slice(pos, pos + 80))
  if (match === null) return null
  return { closing: match[1] === "/", name: match[2].toLowerCase(), length: match[0].length }
}

function isClosingFor(source, pos, name) {
  if (source[pos] !== "<" || source[pos + 1] !== "/") return false
  const match = /^<\/([A-Za-z][A-Za-z0-9_.-]*)\s*>/.exec(source.slice(pos, pos + 80))
  return match !== null && match[1].toLowerCase() === name
}

function readQuoted(source, start, quote) {
  let index = start + 1
  let out = ""
  while (index < source.length) {
    const char = source[index]
    if (char === "\\") {
      const next = source[index + 1]
      if (next === undefined) return null
      out += next
      index += 2
      continue
    }
    if (char === quote) return { value: out, next: index + 1 }
    out += char
    index += 1
  }
  return null
}

function readAttrValue(source, index) {
  const char = source[index]
  if (char === '"' || char === "'") {
    const quoted = readQuoted(source, index, char)
    if (quoted === null) return null
    return { value: { kind: "string", value: quoted.value }, next: quoted.next }
  }
  if (char === "{") {
    const close = findMatchingBrace(source, index)
    if (close < 0) return null
    const raw = source.slice(index + 1, close).trim()
    let ast = null
    let error = ""
    try {
      ast = parseExpressionSource(raw)
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    return { value: { kind: "expr", ast, raw, error }, next: close + 1 }
  }
  let end = index
  while (end < source.length && !/[\s/>]/.test(source[end])) end += 1
  if (end === index) return null
  return { value: { kind: "string", value: source.slice(index, end) }, next: end }
}

function readStartTag(source, pos) {
  const head = tagStartAt(source, pos)
  if (head === null || head.closing) return null
  let index = pos + 1 + head.name.length
  const attrs = []
  for (;;) {
    while (index < source.length && /\s/.test(source[index])) index += 1
    if (source[index] === ">" || source.startsWith("/>", index)) {
      const selfClosing = source.startsWith("/>", index)
      return { name: head.name, attrs, selfClosing, next: index + (selfClosing ? 2 : 1) }
    }
    if (index >= source.length) return { incomplete: true, name: head.name, next: source.length }
    const nameMatch = /^[A-Za-z_:][A-Za-z0-9_:.-]*/.exec(source.slice(index, index + 80))
    if (nameMatch === null) {
      if (source[index] === "<") return { incomplete: true, name: head.name, next: index }
      index += 1
      continue
    }
    const attrName = nameMatch[0]
    index += attrName.length
    while (index < source.length && /\s/.test(source[index])) index += 1
    if (source[index] !== "=") {
      attrs.push({ name: attrName, value: { kind: "boolean" } })
      continue
    }
    index += 1
    while (index < source.length && /\s/.test(source[index])) index += 1
    const read = readAttrValue(source, index)
    if (read === null) return { incomplete: true, name: head.name, next: source.length }
    attrs.push({ name: attrName, value: read.value })
    index = read.next
  }
}

function markerAt(source, pos) {
  if (source[pos] !== "{" || (source[pos + 1] !== ":" && source[pos + 1] !== "/")) return null
  const close = findMatchingBrace(source, pos)
  if (close < 0) return { incomplete: true, start: pos, end: source.length, raw: source.slice(pos) }
  const inner = source.slice(pos + 1, close).trim()
  return { start: pos, end: close + 1, inner }
}

function markerKind(marker) {
  if (marker.incomplete) return "incomplete"
  if (marker.inner === ":else") return "else"
  if (marker.inner.startsWith(":else if")) return "elseif"
  if (marker.inner === "/if") return "endif"
  if (marker.inner === "/each") return "endeach"
  return "other"
}

function parseMarkdownInline(source, depth = 0) {
  const text = String(source ?? "")
  const items = []
  let buffer = ""
  let index = 0
  const flush = () => {
    if (buffer !== "") items.push({ type: "text", text: buffer })
    buffer = ""
  }
  while (index < text.length) {
    if (text.startsWith("**", index)) {
      const close = text.indexOf("**", index + 2)
      if (close > index + 2 && depth < 8) {
        flush()
        items.push({ type: "strong", children: parseMarkdownInline(text.slice(index + 2, close), depth + 1) })
        index = close + 2
        continue
      }
    }
    if (text[index] === "`") {
      const close = text.indexOf("`", index + 1)
      if (close > index + 1) {
        flush()
        items.push({ type: "code", text: text.slice(index + 1, close) })
        index = close + 1
        continue
      }
    }
    if (text[index] === "[" && depth < 8) {
      const match = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text.slice(index))
      if (match !== null) {
        flush()
        items.push({ type: "link", href: match[2], children: parseMarkdownInline(match[1], depth + 1) })
        index += match[0].length
        continue
      }
    }
    if (text[index] === "*" && depth < 8) {
      const next = text[index + 1]
      if (next !== undefined && !/\s/.test(next)) {
        const close = text.indexOf("*", index + 2)
        if (close > index + 2 && !/\s/.test(text[close - 1])) {
          flush()
          items.push({ type: "em", children: parseMarkdownInline(text.slice(index + 1, close), depth + 1) })
          index = close + 1
          continue
        }
      }
    }
    buffer += text[index]
    index += 1
  }
  flush()
  return items
}

function splitLines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").split("\n")
}

function parseMarkdownBlocks(source) {
  const lines = splitLines(source)
  const nodes = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line.trim() === "") {
      index += 1
      continue
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence !== null) {
      const marker = fence[1][0]
      const lang = fence[2].trim().split(/\s+/)[0] ?? ""
      const body = []
      index += 1
      while (index < lines.length) {
        const closing = new RegExp(`^ {0,3}${marker}{${fence[1].length},}\\s*$`)
        if (closing.test(lines[index])) {
          index += 1
          break
        }
        body.push(lines[index])
        index += 1
      }
      nodes.push({ type: "mdCode", lang, text: body.join("\n") })
      continue
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading !== null) {
      nodes.push({ type: "mdHeading", level: heading[1].length, inlines: parseMarkdownInline(heading[2]) })
      index += 1
      continue
    }
    if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      nodes.push({ type: "mdHr" })
      index += 1
      continue
    }
    const listMatch = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (listMatch !== null) {
      const ordered = /\d/.test(listMatch[1])
      const items = []
      while (index < lines.length) {
        const item = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(lines[index])
        if (item === null || /\d/.test(item[1]) !== ordered) break
        items.push(parseMarkdownInline(item[2]))
        index += 1
      }
      nodes.push({ type: "mdList", ordered, items })
      continue
    }
    if (/^>\s?/.test(line)) {
      const quote = []
      while (index < lines.length && /^>\s?/.test(lines[index])) {
        quote.push(lines[index].replace(/^>\s?/, ""))
        index += 1
      }
      nodes.push({ type: "mdQuote", inlines: parseMarkdownInline(quote.join(" ")) })
      continue
    }
    const para = [line]
    index += 1
    while (index < lines.length && lines[index].trim() !== "") {
      const next = lines[index]
      if (/^\s*([-*+]|\d+[.)])\s+/.test(next) || /^#{1,6}\s+/.test(next) || /^>\s?/.test(next) || /^ {0,3}(`{3,}|~{3,})/.test(next)) break
      para.push(next)
      index += 1
    }
    nodes.push({ type: "mdPara", inlines: parseMarkdownInline(para.join("\n")) })
  }
  return nodes
}

function parseTagName(source, pos) {
  const match = /^<\/([A-Za-z][A-Za-z0-9_.-]*)\s*>/.exec(source.slice(pos, pos + 80))
  return match === null ? null : { name: match[1].toLowerCase(), next: pos + match[0].length }
}

class IuiParser {
  constructor(source, options = {}) {
    this.src = String(source ?? "")
    this.len = this.src.length
    this.pos = 0
    this.streaming = options.streaming === true
    this.depth = 0
    this.statements = []
    this.nodes = []
    this.diagnostics = []
    this.recovery = []
    this.nodeCount = 0
    this.fatal = ""
  }

  report(message) {
    if (this.diagnostics.length < 80) this.diagnostics.push(message)
  }

  repair(message) {
    if (!this.recovery.includes(message)) this.recovery.push(message)
  }

  addNode(target, node) {
    if (node === null || node === undefined) return
    this.nodeCount += 1
    if (this.nodeCount > IUI_NODE_LIMIT) {
      this.fatal = t("iui.too-many-ui-elements-showing-raw-text-instea")
      throw new LimitHit()
    }
    target.push(node)
  }

  flushMarkdown(target, buffer) {
    const text = String(buffer ?? "")
    if (text.trim() === "") return
    const nodes = parseMarkdownBlocks(text)
    for (const node of nodes) this.addNode(target, node)
  }

  parse() {
    try {
      const result = this.parseBlocks({ closingTag: null, markers: false })
      this.nodes = result.nodes
    } catch (error) {
      if (!(error instanceof LimitHit)) throw error
    }
    return {
      ok: this.fatal === "",
      fatal: this.fatal !== "",
      note: this.fatal || (this.recovery.length > 0 && !this.streaming ? t("iui.ui-syntax-is-incomplete-showing-raw-text") : ""),
      nodes: this.nodes,
      statements: this.statements,
      diagnostics: this.diagnostics,
      recovery: this.recovery,
    }
  }

  enter() {
    this.depth += 1
    if (this.depth > IUI_PARSE_DEPTH_LIMIT) {
      this.depth -= 1
      throw new Error("parse depth exceeded")
    }
  }

  leave() {
    this.depth -= 1
  }

  parseBlocks(stop) {
    const nodes = []
    let text = ""
    while (this.pos < this.len) {
      const marker = markerAt(this.src, this.pos)
      if (marker !== null) {
        if (stop.markers === true) {
          this.flushMarkdown(nodes, text)
          return { nodes, stop: "marker" }
        }
        if (marker.incomplete) {
          this.repair("unclosed_block")
          this.pos = this.len
          break
        }
        this.flushMarkdown(nodes, text)
        text = ""
        this.report(`unexpected_block:${marker.inner}`)
        this.pos = marker.end
        continue
      }
      if (stop.closingTag !== null && isClosingFor(this.src, this.pos, stop.closingTag)) {
        this.flushMarkdown(nodes, text)
        return { nodes, stop: "closeTag" }
      }
      if (this.src.startsWith("{@body", this.pos)) {
        this.flushMarkdown(nodes, text)
        text = ""
        this.parseBodyStatement()
        continue
      }
      if (this.src.startsWith("{#if", this.pos) || this.src.startsWith("{#each", this.pos)) {
        this.flushMarkdown(nodes, text)
        text = ""
        const node = this.parseControl("block")
        this.addNode(nodes, node)
        continue
      }
      if (this.src[this.pos] === "<" && tagStartAt(this.src, this.pos) !== null) {
        const head = tagStartAt(this.src, this.pos)
        if (head.closing) {
          const closed = parseTagName(this.src, this.pos)
          if (closed === null) {
            this.repair("unterminated_tag")
            this.pos = this.len
            break
          }
          this.flushMarkdown(nodes, text)
          text = ""
          this.report(`unexpected_close:${closed.name}`)
          this.pos = closed.next
          continue
        }
        this.flushMarkdown(nodes, text)
        text = ""
        const element = this.parseElement()
        this.addNode(nodes, element)
        continue
      }
      text += this.src[this.pos]
      this.pos += 1
    }
    this.flushMarkdown(nodes, text)
    return { nodes, stop: "eof" }
  }

  parseBodyStatement() {
    const close = findMatchingBrace(this.src, this.pos)
    if (close < 0) {
      this.repair("unclosed_block")
      this.pos = this.len
      return
    }
    const content = this.src.slice(this.pos + "{@body".length, close).trim()
    this.pos = close + 1
    if (this.statements.length >= IUI_STATEMENT_LIMIT) {
      this.report("statement_limit")
      return
    }
    const statement = parseIuiStatement(content)
    if (!statement.ok) {
      this.report(`statement_syntax:${statement.error}`)
      return
    }
    this.statements.push(statement)
  }

  parseElement() {
    const tag = readStartTag(this.src, this.pos)
    if (tag === null) return null
    if (tag.incomplete) {
      this.repair("unterminated_tag")
      this.pos = tag.next
      return null
    }
    this.pos = tag.next
    const spec = iuiComponentSpec(tag.name)
    const kind = spec === null ? "block" : spec.kind
    const props = []
    for (const attr of tag.attrs) {
      const prop = { name: attr.name, value: attr.value }
      if (prop.value.kind === "expr" && prop.value.error !== "") this.report(`expression_syntax:${prop.value.error}`)
      props.push(prop)
    }
    if (tag.selfClosing) {
      return { type: "element", name: tag.name, props, children: [], childrenMode: kind === "inline" ? "inline" : "block" }
    }
    if (this.depth >= IUI_DEPTH_LIMIT) {
      this.repair("depth_limit")
      return { type: "element", name: tag.name, props, children: [], childrenMode: "block" }
    }
    this.enter()
    let children = []
    let mode = kind === "inline" ? "inline" : "block"
    let stop = "eof"
    try {
      if (mode === "inline") {
        const result = this.parseInlineSequence({ closingTag: tag.name, markers: false })
        children = result.items
        stop = result.stop
      } else {
        const result = this.parseBlocks({ closingTag: tag.name, markers: false })
        children = result.nodes
        stop = result.stop
      }
    } finally {
      this.leave()
    }
    if (stop === "closeTag" && isClosingFor(this.src, this.pos, tag.name)) {
      const closed = parseTagName(this.src, this.pos)
      this.pos = closed === null ? this.pos : closed.next
    } else if (!tag.selfClosing) {
      this.repair("unclosed_tag")
    }
    return { type: "element", name: tag.name, props, children, childrenMode: mode }
  }

  flushInline(items, buffer) {
    const text = String(buffer ?? "")
    if (text === "") return
    for (const item of parseMarkdownInline(text)) items.push(item)
  }

  parseInlineSequence(stop) {
    const items = []
    let text = ""
    while (this.pos < this.len) {
      if (stop.closingTag !== null && isClosingFor(this.src, this.pos, stop.closingTag)) {
        this.flushInline(items, text)
        return { items, stop: "closeTag" }
      }
      const marker = markerAt(this.src, this.pos)
      if (marker !== null) {
        if (stop.markers === true) {
          this.flushInline(items, text)
          return { items, stop: "marker" }
        }
        this.flushInline(items, text)
        text = ""
        if (marker.incomplete) {
          this.repair("unclosed_block")
          this.pos = this.len
          break
        }
        this.report(`unexpected_block:${marker.inner}`)
        this.pos = marker.end
        continue
      }
      if (this.src[this.pos] === "<" && tagStartAt(this.src, this.pos) !== null) {
        const head = tagStartAt(this.src, this.pos)
        this.flushInline(items, text)
        text = ""
        if (head.closing) {
          const closed = parseTagName(this.src, this.pos)
          if (closed === null) {
            this.repair("unterminated_tag")
            this.pos = this.len
            break
          }
          this.report(`unexpected_close:${closed.name}`)
          this.pos = closed.next
          continue
        }
        const element = this.parseElement()
        if (element !== null) items.push(element)
        if (this.pos >= this.len) break
        continue
      }
      if (this.src[this.pos] === "{") {
        if (this.src.startsWith("{#if", this.pos) || this.src.startsWith("{#each", this.pos)) {
          this.flushInline(items, text)
          text = ""
          const node = this.parseControl("inline")
          if (node !== null) items.push(node)
          continue
        }
        const close = findMatchingBrace(this.src, this.pos)
        if (close < 0) {
          this.flushInline(items, text)
          text = ""
          this.repair("unterminated_braced_value")
          this.pos = this.len
          break
        }
        const raw = this.src.slice(this.pos + 1, close).trim()
        this.pos = close + 1
        this.flushInline(items, text)
        text = ""
        if (raw !== "") {
          try {
            items.push({ type: "expr", ast: parseExpressionSource(raw), raw })
          } catch (error) {
            this.report(`expression_syntax:${error instanceof Error ? error.message : String(error)}`)
          }
        }
        continue
      }
      text += this.src[this.pos]
      this.pos += 1
    }
    this.flushInline(items, text)
    return { items, stop: "eof" }
  }

  parseControlExpr(source) {
    const raw = String(source ?? "").trim()
    if (raw === "") {
      this.report("expression_syntax:empty condition")
      return null
    }
    try {
      return parseExpressionSource(raw)
    } catch (error) {
      this.report(`expression_syntax:${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  parseSequence(mode, stop) {
    if (mode === "inline") return this.parseInlineSequence({ closingTag: stop.closingTag ?? null, markers: stop.markers === true })
    return this.parseBlocks({ closingTag: stop.closingTag ?? null, markers: stop.markers === true })
  }

  consumeMarker() {
    const marker = markerAt(this.src, this.pos)
    if (marker === null) return null
    this.pos = marker.end
    return marker
  }

  parseIf(mode, header) {
    let current = this.parseControlExpr(header.slice(3))
    const branches = []
    let elseChildren = []
    for (;;) {
      const seq = this.parseSequence(mode, { closingTag: null, markers: true })
      branches.push({ cond: current, children: mode === "inline" ? seq.items : seq.nodes })
      if (seq.stop !== "marker") {
        this.repair("unclosed_block")
        break
      }
      const marker = markerAt(this.src, this.pos)
      if (marker === null || marker.incomplete) {
        this.repair("unclosed_block")
        if (marker !== null) this.pos = marker.end
        break
      }
      this.pos = marker.end
      const kind = markerKind(marker)
      if (kind === "elseif") {
        current = this.parseControlExpr(marker.inner.slice(":else if".length))
        continue
      }
      if (kind === "else") {
        const rest = this.parseSequence(mode, { closingTag: null, markers: true })
        elseChildren = mode === "inline" ? rest.items : rest.nodes
        if (rest.stop === "marker") {
          const end = markerAt(this.src, this.pos)
          if (end !== null && markerKind(end) === "endif") this.pos = end.end
          else if (end !== null && !end.incomplete) {
            this.pos = end.end
            this.report(`unexpected_marker:${end.inner}`)
            this.repair("unclosed_block")
          } else this.repair("unclosed_block")
        } else this.repair("unclosed_block")
        break
      }
      if (kind === "endif") break
      this.report(`unexpected_marker:${marker.inner}`)
      this.repair("unclosed_block")
      break
    }
    return { type: "if", branches, elseChildren, childrenMode: mode }
  }

  parseEachHeader(header, node) {
    const rest = header.slice(5).trim()
    const match = /^(.*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*))?\s*$/s.exec(rest)
    if (match === null) {
      this.report("each_syntax")
      node.list = null
      node.item = "item"
      node.indexName = ""
      return
    }
    node.list = this.parseControlExpr(match[1])
    node.item = match[2]
    node.indexName = match[3] ?? ""
  }

  parseEach(mode, header) {
    const node = { type: "each", list: null, item: "item", indexName: "", children: [], elseChildren: [], childrenMode: mode }
    this.parseEachHeader(header, node)
    const seq = this.parseSequence(mode, { closingTag: null, markers: true })
    node.children = mode === "inline" ? seq.items : seq.nodes
    if (seq.stop !== "marker") {
      this.repair("unclosed_block")
      return node
    }
    const marker = markerAt(this.src, this.pos)
    if (marker === null || marker.incomplete) {
      this.repair("unclosed_block")
      if (marker !== null) this.pos = marker.end
      return node
    }
    this.pos = marker.end
    const kind = markerKind(marker)
    if (kind === "endeach") return node
    if (kind === "else") {
      const rest = this.parseSequence(mode, { closingTag: null, markers: true })
      node.elseChildren = mode === "inline" ? rest.items : rest.nodes
      if (rest.stop === "marker") {
        const end = markerAt(this.src, this.pos)
        if (end !== null && markerKind(end) === "endeach") this.pos = end.end
        else this.repair("unclosed_block")
      } else this.repair("unclosed_block")
      return node
    }
    this.report(`unexpected_marker:${marker.inner}`)
    this.repair("unclosed_block")
    return node
  }

  parseControl(mode) {
    const close = findMatchingBrace(this.src, this.pos)
    if (close < 0) {
      this.repair("unclosed_block")
      this.pos = this.len
      return null
    }
    const header = this.src.slice(this.pos + 1, close).trim()
    this.pos = close + 1
    if (header.startsWith("#if")) return this.parseIf(mode, header)
    if (header.startsWith("#each")) return this.parseEach(mode, header)
    this.report(`unexpected_block:${header.slice(0, 20)}`)
    return null
  }
}

export function parseIui(source, options = {}) {
  const text = String(source ?? "")
  if (text.length > IUI_SOURCE_LIMIT) {
    return {
      ok: false,
      fatal: true,
      note: t("iui.ui-source-exceeds-0-characters-showing-raw-t", [IUI_SOURCE_LIMIT]),
      nodes: [],
      statements: [],
      diagnostics: [],
      recovery: ["source_limit"],
    }
  }
  const parser = new IuiParser(text, options)
  return parser.parse()
}

export function iuiCheck(source) {
  const parsed = parseIui(source, { streaming: false })
  if (parsed.fatal) return { ok: false, note: parsed.note || IUI_INVALID_NOTE }
  if (parsed.recovery.length > 0) return { ok: false, note: t("iui.ui-syntax-is-incomplete-showing-raw-text") }
  if (parsed.nodes.length === 0) return { ok: false, note: t("iui.this-interactive-ui-is-empty-displaying-the") }
  return { ok: true }
}
