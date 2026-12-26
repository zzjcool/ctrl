import { t, onLocaleChange } from "./i18n.js"
import { el, oneLine } from "./web-utils.js"

let QUOTE_HEADING = t("quote.quote-2")
onLocaleChange(() => { QUOTE_HEADING = t("quote.quote-2") })

const QUOTE_SEPARATOR = `\n\n${QUOTE_HEADING}\n`

const QUOTE_LEAD = `${QUOTE_HEADING}\n`

const DISPLAY_PATTERN = /@(focus|message) (?:【([^】\n]*)】|\[([^\]\n]*)\])/gu

const REF_LINE_PATTERN = /^@(focus|message) (?:【([^】\n]*)】|\[([^\]\n]*)\])(.*)$/u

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
  if (line === "") return t("quote.empty-message")
  return quoteClip(line, MESSAGE_PREFIX_CHARS)
}

export function quoteFocusLabel(title) {
  const line = quoteLineText(title)
  if (line === "") return t("quote.untitled-focus")
  return quoteClip(line, FOCUS_LABEL_CHARS)
}

export function quoteRefKey(ref) {
  if (!ref || typeof ref !== "object") return ""
  if (ref.kind === "focus") return `focus:${String(ref.id ?? "")}`
  return `message:${String(ref.seq ?? "")}`
}

export function quoteDisplayText(ref) {
  if (!ref || typeof ref !== "object") return ""
  if (ref.kind === "focus") return t("quote.focusToken", [quoteFocusLabel(ref.title ?? ref.label ?? ref.name)])
  return t("quote.messageToken", [quoteMessageLabel(ref.text ?? ref.label ?? "")])
}

export function makeFocusQuoteRef(id, title) {
  const focusId = String(id ?? "").trim()
  const name = quoteLineText(title ?? "")
  return { kind: "focus", id: focusId, title: name, label: quoteFocusLabel(name), detail: true }
}

export function makeMessageQuoteRef(seq, role, text) {
  const value = seq === null || seq === undefined || seq === "" ? Number.NaN : Number(seq)
  const body = String(text ?? "")
  const raw = String(role ?? "user").trim().toLowerCase()
  const kind = /^[a-z][a-z-]{0,15}$/.test(raw) ? raw : "user"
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
  if (typeof token.role === "string" && token.role !== "") parts.push(`role:${token.role}`)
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
  const escaped = QUOTE_HEADING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const current = new RegExp(`(?:^|\\r?\\n)${escaped}\\r?\\n`, "u").exec(value)
  const marker = current ?? /(?:^|\r?\n)\[引用\]\r?\n/u.exec(value)
  if (marker !== null) {
    return { text: value.slice(0, marker.index).trimEnd(), quotes: value.slice(marker.index + marker[0].length) }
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
      label: match[2] ?? match[3] ?? "",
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

function parseQuoteRefMeta(kind, label, rest) {
  const parts = String(rest ?? "").split(" · ").map((part) => part.trim()).filter((part) => part !== "")
  let id = ""
  let seq = null
  let role = ""
  for (const part of parts) {
    if (part.startsWith("focus:")) id = part.slice("focus:".length).trim()
    else if (part.startsWith("seq:")) {
      const value = Number(part.slice("seq:".length))
      if (Number.isFinite(value)) seq = Math.trunc(value)
    } else if (part.startsWith("role:")) {
      const raw = part.slice("role:".length).trim().toLowerCase()
      role = /^[a-z][a-z-]{0,15}$/.test(raw) ? raw : ""
    }
  }
  return { kind, label, id: kind === "focus" ? id : "", seq: kind === "message" ? seq : null, role: kind === "message" ? role : "", lines: [] }
}

export function parseQuoteContext(quotes) {
  const refs = []
  let current = null
  for (const raw of String(quotes ?? "").split("\n")) {
    const line = raw.trimEnd()
    if (line === "") continue
    if (line.startsWith(">")) {
      if (current !== null) current.lines.push(line.slice(1).trimStart())
      continue
    }
    const match = REF_LINE_PATTERN.exec(line)
    if (match === null) {
      current = null
      continue
    }
    const kind = match[1] === "focus" ? "focus" : "message"
    current = parseQuoteRefMeta(kind, match[2] ?? match[3] ?? "", match[4] ?? "")
    refs.push(current)
  }
  return refs.map((ref) => ({ kind: ref.kind, label: ref.label, id: ref.id, seq: ref.seq, role: ref.role, text: ref.lines.join("\n") }))
}

export function resolveQuoteMentions(text, refs) {
  const value = String(text ?? "")
  const tokens = parseQuoteDisplayTokens(value)
  const groups = new Map()
  for (const ref of Array.isArray(refs) ? refs : []) {
    if (!ref || typeof ref !== "object") continue
    const key = `${ref.kind}\u0000${String(ref.label ?? "")}`
    const queue = groups.get(key)
    if (queue) queue.push(ref)
    else groups.set(key, [ref])
  }
  return tokens.map((token) => {
    const display = value.slice(token.start, token.end)
    const key = `${token.kind}\u0000${token.label}`
    const queue = groups.get(key)
    if (!queue || queue.length === 0) return { ...token, display }
    const ref = queue.shift()
    const seqValue = Number(ref.seq)
    return {
      ...token,
      display,
      id: String(ref.id ?? ""),
      seq: ref.seq !== null && ref.seq !== undefined && Number.isFinite(seqValue) ? Math.trunc(seqValue) : null,
      role: String(ref.role ?? ""),
      text: String(ref.text ?? ""),
      detail: true,
    }
  })
}

function mentionLinkEl(display, token) {
  const link = el("a", "mention-link", display)
  link.setAttribute("role", "button")
  link.setAttribute("tabindex", "0")
  link.dataset.mentionKind = token.kind === "message" ? "message" : "focus"
  const id = String(token.id ?? "").trim()
  if (token.kind === "focus" && id !== "") {
    link.dataset.focusId = id
    link.title = t("quote.open-focus-0", [id])
  } else if (token.kind === "message" && token.seq !== null && token.seq !== undefined) {
    link.dataset.messageSeq = String(token.seq)
    link.title = t("quote.jump-to-message-0", [token.seq])
  } else {
    link.title = token.kind === "message" ? t("quote.go-to-message") : t("quote.open-focus")
  }
  return link
}

export function paintQuoteText(parent, text, tokens, paintPlain) {
  const value = String(text ?? "")
  const list = Array.isArray(tokens) ? tokens : []
  const plain = typeof paintPlain === "function" ? paintPlain : (host, chunk) => host.appendChild(document.createTextNode(chunk))
  let last = 0
  for (const token of list) {
    if (!token || !Number.isFinite(token.start) || !Number.isFinite(token.end) || token.start < last || token.end <= token.start) continue
    if (token.start > last) plain(parent, value.slice(last, token.start))
    parent.appendChild(mentionLinkEl(value.slice(token.start, token.end), token))
    last = token.end
  }
  if (last < value.length) plain(parent, value.slice(last))
}
