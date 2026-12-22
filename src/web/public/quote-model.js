import { el, oneLine } from "./web-utils.js"

const QUOTE_HEADING = "[引用]"

const QUOTE_SEPARATOR = `\n\n${QUOTE_HEADING}\n`

const QUOTE_LEAD = `${QUOTE_HEADING}\n`

const DISPLAY_PATTERN = /@(focus|message) 【([^】\n]*)】/gu

const MESSAGE_PREFIX_CHARS = 18

const FOCUS_LABEL_CHARS = 24

const MESSAGE_EXCERPT_CHARS = 1200

const messageQuotes = new WeakMap()

export function quoteLineText(value) {
  return oneLine(value)
}

export function quoteClip(value, limit) {
  const chars = [...String(value ?? "")]
  if (chars.length <= limit) return chars.join("")
  return `${chars.slice(0, Math.max(1, limit - 1)).join("")}…`
}

export function quoteMessageLabel(text) {
  const line = quoteLineText(text)
  if (line === "") return "空消息"
  return quoteClip(line, MESSAGE_PREFIX_CHARS)
}

export function quoteFocusLabel(title) {
  const line = quoteLineText(title)
  if (line === "") return "未命名 Focus"
  return quoteClip(line, FOCUS_LABEL_CHARS)
}

export function quoteRefKey(ref) {
  if (!ref || typeof ref !== "object") return ""
  if (ref.kind === "focus") return `focus:${String(ref.id ?? "")}`
  return `message:${String(ref.seq ?? "")}`
}

export function quoteDisplayText(ref) {
  if (!ref || typeof ref !== "object") return ""
  if (ref.kind === "focus") return `@focus 【${quoteFocusLabel(ref.title ?? ref.label ?? ref.name)}】`
  return `@message 【${quoteMessageLabel(ref.text ?? ref.label ?? "")}】`
}

export function makeFocusQuoteRef(id, title) {
  const focusId = String(id ?? "").trim()
  const name = quoteLineText(title ?? "")
  return { kind: "focus", id: focusId, title: name, label: quoteFocusLabel(name), detail: true }
}

export function makeMessageQuoteRef(seq, role, text) {
  const value = Number(seq)
  const body = String(text ?? "")
  const kind = String(role ?? "user") === "assistant" ? "assistant" : "user"
  return {
    kind: "message",
    seq: Number.isFinite(value) ? Math.trunc(value) : null,
    role: kind,
    text: body,
    label: quoteMessageLabel(body),
    detail: true,
  }
}

export function rememberQuotableMessage(row, info) {
  if (!row || typeof row !== "object") return
  if (!info || typeof info !== "object") return
  const seq = Number(info.seq)
  messageQuotes.set(row, {
    seq: Number.isFinite(seq) ? Math.trunc(seq) : null,
    role: String(info.role ?? "user") === "assistant" ? "assistant" : "user",
    text: String(info.text ?? ""),
  })
}

export function quotableMessageInfo(row) {
  if (!row || typeof row !== "object") return null
  return messageQuotes.get(row) ?? null
}

export function quoteDetailLines(token) {
  if (!token || token.detail !== true) return []
  const display = quoteDisplayText(token)
  if (token.kind === "focus") {
    const id = String(token.id ?? "").trim()
    return [id === "" ? display : `${display} · focus:${id}`]
  }
  const parts = [display]
  if (token.seq !== null && token.seq !== undefined) parts.push(`seq:${token.seq}`)
  if (token.role === "assistant") parts.push("role:assistant")
  else if (token.role === "user") parts.push("role:user")
  const lines = [parts.join(" · ")]
  const body = String(token.text ?? "").trim()
  if (body !== "") {
    const clipped = quoteClip(body, MESSAGE_EXCERPT_CHARS)
    for (const line of clipped.split("\n")) lines.push(`> ${line}`)
  }
  return lines
}

export function quoteContextFor(tokens) {
  const list = Array.isArray(tokens) ? tokens : []
  const lines = []
  for (const token of list) {
    for (const line of quoteDetailLines(token)) lines.push(line)
  }
  if (lines.length === 0) return ""
  return `${QUOTE_HEADING}\n${lines.join("\n")}`
}

export function appendQuoteContext(text, tokens) {
  const block = quoteContextFor(tokens)
  const body = String(text ?? "")
  if (block === "") return body
  if (body.trim() === "") return block
  return `${body.trimEnd()}${QUOTE_SEPARATOR}${block.slice(QUOTE_LEAD.length)}`
}

export function splitQuoteContext(prose) {
  const value = String(prose ?? "")
  const at = value.indexOf(QUOTE_SEPARATOR)
  if (at >= 0) {
    return { text: value.slice(0, at).trimEnd(), quotes: value.slice(at + QUOTE_SEPARATOR.length) }
  }
  if (value.startsWith(QUOTE_LEAD)) return { text: "", quotes: value.slice(QUOTE_LEAD.length) }
  return { text: value, quotes: "" }
}

export function paintQuoteBlock(quotes) {
  const box = el("div", "row-quote")
  for (const raw of String(quotes ?? "").split("\n")) {
    const line = raw.trimEnd()
    if (line === "") continue
    if (line.startsWith(">")) box.appendChild(el("div", "row-quote-excerpt", line.slice(1).trimStart()))
    else box.appendChild(el("div", "row-quote-ref", line))
  }
  return box
}

export function parseQuoteDisplayTokens(text) {
  const value = String(text ?? "")
  const tokens = []
  for (const match of value.matchAll(DISPLAY_PATTERN)) {
    const start = match.index ?? 0
    const whole = match[0]
    tokens.push({
      kind: match[1] === "focus" ? "focus" : "message",
      label: match[2] ?? "",
      start,
      end: start + whole.length,
      id: "",
      title: "",
      seq: null,
      role: "",
      text: "",
      detail: false,
    })
  }
  return tokens
}
