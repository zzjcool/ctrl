import { iconMarkup } from "./icons.js"
import { el } from "./web-utils.js"

export const PASTE_COLLAPSE_CHARS = 600

export const PASTE_COLLAPSE_LINES = 8

export const PASTE_DRAFT_KEY = "ctrl-composer-draft"

const PASTE_VERSION = 1

const PREVIEW_CHARS = 56

const HANDLED_PASTE_MS = 800

const BEFORE_INPUT_DEDUP_MS = 250

const SAFE_ID = /^[a-zA-Z0-9_-]{1,48}$/u

export function pasteCharCount(text) {
  return [...String(text ?? "")].length
}

export function pasteLineCount(text) {
  return String(text ?? "").split(/\r\n|\r|\n/u).length
}

export function shouldCollapsePaste(text) {
  if (typeof text !== "string" || text === "") return false
  return pasteCharCount(text) > PASTE_COLLAPSE_CHARS || pasteLineCount(text) > PASTE_COLLAPSE_LINES
}

export function pastePreview(text) {
  const flat = String(text ?? "").replace(/\s+/gu, " ").trim()
  if (flat === "") return "空白文本"
  const chars = [...flat]
  if (chars.length <= PREVIEW_CHARS) return chars.join("")
  return `${chars.slice(0, PREVIEW_CHARS - 1).join("")}…`
}

export function pasteMeta(text) {
  return `${pasteCharCount(text)} 字 · ${pasteLineCount(text)} 行`
}

export function diffSpan(prev, next) {
  const before = String(prev ?? "")
  const after = String(next ?? "")
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return { prefix, suffix }
}

export function adjustBlockAnchors(prevValue, nextValue, blocks) {
  const prev = String(prevValue ?? "")
  const next = String(nextValue ?? "")
  const list = Array.isArray(blocks) ? blocks : []
  if (prev === next) return list.map((block) => ({ ...block }))
  const { prefix, suffix } = diffSpan(prev, next)
  const oldStart = prefix
  const oldEnd = prev.length - suffix
  const delta = next.length - prev.length
  return list.map((block) => {
    const at = Number.isFinite(Number(block.at)) ? Math.trunc(Number(block.at)) : 0
    const clamped = Math.max(0, Math.min(prev.length, at))
    let mapped = clamped
    if (clamped <= oldStart) mapped = clamped
    else if (clamped >= oldEnd) mapped = clamped + delta
    else mapped = oldStart
    return { ...block, at: Math.max(0, Math.min(next.length, mapped)) }
  })
}

function orderBlocks(blocks) {
  return [...blocks].sort((left, right) => {
    if (left.at !== right.at) return left.at - right.at
    if (left.order !== right.order) return left.order - right.order
    return String(left.id).localeCompare(String(right.id))
  })
}

export function resolvePasteText(value, blocks) {
  const text = String(value ?? "")
  const list = Array.isArray(blocks)
    ? blocks
        .filter((block) => block && typeof block.text === "string")
        .map((block) => ({
          ...block,
          at: Number.isFinite(Number(block.at)) ? Math.max(0, Math.min(text.length, Math.trunc(Number(block.at)))) : 0,
          order: Number.isFinite(Number(block.order)) ? Number(block.order) : 0,
        }))
    : []
  if (list.length === 0) return text
  const ordered = orderBlocks(list)
  let out = ""
  let cursor = 0
  for (const block of ordered) {
    const at = Math.max(cursor, Math.min(text.length, block.at))
    if (at > cursor) out += text.slice(cursor, at)
    out += block.text
    cursor = at
  }
  if (cursor < text.length) out += text.slice(cursor)
  return out
}

export function encodeDraft(text, blocks, quotes) {
  const list = Array.isArray(blocks)
    ? blocks
        .filter((block) => block && typeof block.text === "string" && block.text !== "")
        .map((block) => ({
          id: String(block.id ?? ""),
          text: block.text,
          at: Number.isFinite(Number(block.at)) ? Math.max(0, Math.trunc(Number(block.at))) : 0,
          order: Number.isFinite(Number(block.order)) ? Number(block.order) : 0,
        }))
    : []
  const payload = { v: PASTE_VERSION, text: String(text ?? ""), blocks: list }
  if (Array.isArray(quotes)) payload.quotes = quotes
  return JSON.stringify(payload)
}

export function parseDraft(raw, textLength) {
  if (typeof raw !== "string" || raw === "") return null
  let data = null
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== "object" || data.v !== PASTE_VERSION) return null
  const text = typeof data.text === "string" ? data.text : ""
  const limit = Number.isFinite(Number(textLength)) ? Math.max(0, Math.min(text.length, Math.trunc(Number(textLength)))) : text.length
  const list = Array.isArray(data.blocks) ? data.blocks : []
  const blocks = []
  const ids = new Set()
  let fallbackOrder = 0
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.text !== "string" || item.text === "") continue
    const rawAt = Number(item.at)
    const at = Number.isFinite(rawAt) ? Math.max(0, Math.min(limit, Math.trunc(rawAt))) : 0
    const rawOrder = Number(item.order)
    const order = Number.isFinite(rawOrder) ? rawOrder : fallbackOrder
    fallbackOrder = Math.max(fallbackOrder, order + 1)
    let id = typeof item.id === "string" && SAFE_ID.test(item.id) ? item.id : `paste-restored-${blocks.length + 1}`
    while (ids.has(id)) id = `${id}-${blocks.length + 1}`
    ids.add(id)
    blocks.push({ id, text: item.text, at, order })
  }
  return {
    text,
    blocks: orderBlocks(blocks),
    quotes: Array.isArray(data.quotes) ? data.quotes : null,
  }
}

export function readStoredDraft(storage) {
  if (!storage || typeof storage.getItem !== "function") return null
  try {
    return parseDraft(storage.getItem(PASTE_DRAFT_KEY))
  } catch {
    return null
  }
}

export function writeStoredDraft(storage, text, blocks, quotes) {
  if (!storage) return false
  try {
    const body = String(text ?? "")
    const list = Array.isArray(blocks) ? blocks : []
    if (body === "" && list.length === 0) {
      if (typeof storage.removeItem === "function") storage.removeItem(PASTE_DRAFT_KEY)
      return true
    }
    if (typeof storage.setItem !== "function") return false
    storage.setItem(PASTE_DRAFT_KEY, encodeDraft(body, list, quotes))
    return true
  } catch {
    return false
  }
}

function clipboardHasFiles(data) {
  if (!data) return false
  if (data.files && data.files.length > 0) return true
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item && item.kind === "file") return true
    }
  }
  return Boolean(data.types && Array.from(data.types).includes("Files"))
}

function clipboardText(data) {
  if (!data || typeof data.getData !== "function") return ""
  try {
    return String(data.getData("text/plain") ?? "")
  } catch {
    return ""
  }
}

function timerHost() {
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") return window
  if (typeof globalThis !== "undefined" && typeof globalThis.setTimeout === "function") return globalThis
  return null
}

function nowMs() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now()
  return Date.now()
}

function defaultStorage() {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage
  } catch {
    return null
  }
  return null
}

function keepButtonFocus(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault()
}

class ComposerPasteController {
  constructor(options) {
    const opts = options && typeof options === "object" ? options : {}
    this.input = opts.input ?? null
    this.container = opts.container ?? null
    this.hooks = opts.hooks && typeof opts.hooks === "object" ? opts.hooks : {}
    this.storage = opts.storage !== undefined ? opts.storage : defaultStorage()
    this.items = []
    this.expanded = new Set()
    this.partsById = new Map()
    this.mounted = false
    this.composing = false
    this.pending = []
    this.lastValue = this.input && typeof this.input.value === "string" ? this.input.value : ""
    this.lastPasteHandled = null
    this.idSeq = 0
    this.orderSeq = 0
    this.boundPaste = (event) => this.handlePaste(event)
    this.boundBeforeInput = (event) => this.handleBeforeInput(event)
    this.boundInput = (event) => this.handleInput(event)
    this.boundCompositionStart = () => {
      this.composing = true
    }
    this.boundCompositionEnd = () => this.handleCompositionEnd()
  }

  ordered() {
    return orderBlocks(this.items)
  }

  nextBlockId() {
    const taken = new Set(this.items.map((block) => block.id))
    let id = `paste-${this.idSeq + 1}`
    while (taken.has(id)) {
      this.idSeq += 1
      id = `paste-${this.idSeq + 1}`
    }
    this.idSeq += 1
    return id
  }

  nextOrder() {
    this.orderSeq += 1
    return this.orderSeq
  }

  rememberPaste(text, fromEvent, ttl = HANDLED_PASTE_MS) {
    const token = { text, at: nowMs(), fromEvent: fromEvent === true, ttl }
    this.lastPasteHandled = token
    const host = timerHost()
    if (!host) return
    host.setTimeout(() => {
      if (this.lastPasteHandled === token) this.lastPasteHandled = null
    }, ttl)
  }

  pasteAlreadyHandled(text, fromEventOnly) {
    if (!this.lastPasteHandled) return false
    if (fromEventOnly && this.lastPasteHandled.fromEvent !== true) return false
    const same = this.lastPasteHandled.text === text
    const recent = nowMs() - this.lastPasteHandled.at < this.lastPasteHandled.ttl
    if (same && recent) {
      this.lastPasteHandled = null
      return true
    }
    return false
  }

  persistNow() {
    const text = this.input && typeof this.input.value === "string" ? this.input.value : ""
    const quotes = typeof this.hooks.captureQuotes === "function" ? this.hooks.captureQuotes() : undefined
    writeStoredDraft(this.storage, text, this.items, quotes)
  }

  notifyBlocks() {
    if (typeof this.hooks.onBlocksChanged === "function") this.hooks.onBlocksChanged(this.items.length)
  }

  notifyTextReplaced() {
    if (typeof this.hooks.onTextReplaced === "function") this.hooks.onTextReplaced()
  }

  blockNode(block, index) {
    const card = el("div", "paste-block")
    card.dataset.pasteId = block.id
    card.setAttribute("role", "group")
    card.setAttribute("aria-label", `粘贴文本块 ${index + 1}`)
    const isOpen = this.expanded.has(block.id)
    if (isOpen) card.classList.add("is-open")
    const head = el("div", "paste-block-head")
    const preview = el("span", "paste-block-preview", pastePreview(block.text))
    const meta = el("span", "paste-block-meta", pasteMeta(block.text))
    const toggle = el("button", "paste-block-toggle", isOpen ? "收起" : "展开")
    toggle.type = "button"
    toggle.setAttribute("aria-expanded", isOpen ? "true" : "false")
    toggle.setAttribute("aria-label", `${isOpen ? "收起" : "展开"}粘贴文本块 ${index + 1}`)
    const bodyId = `paste-body-${block.id}`
    toggle.setAttribute("aria-controls", bodyId)
    toggle.addEventListener("pointerdown", keepButtonFocus)
    toggle.addEventListener("mousedown", keepButtonFocus)
    toggle.addEventListener("click", (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault()
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
      this.toggleBlock(block.id)
    })
    const remove = el("button", "paste-block-x")
    remove.type = "button"
    remove.title = "删除粘贴文本块"
    remove.setAttribute("aria-label", `删除粘贴文本块 ${index + 1}`)
    remove.innerHTML = iconMarkup("x")
    remove.addEventListener("pointerdown", keepButtonFocus)
    remove.addEventListener("mousedown", keepButtonFocus)
    remove.addEventListener("click", (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault()
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
      this.removeBlock(block.id)
    })
    head.append(preview, meta, toggle, remove)
    const body = el("pre", "paste-block-body", block.text)
    body.id = bodyId
    body.hidden = !isOpen
    card.append(head, body)
    this.partsById.set(block.id, { card, body, toggle, index: index + 1 })
    return card
  }

  render() {
    if (!this.container) return
    this.partsById = new Map()
    const list = this.ordered()
    if (list.length === 0) {
      this.container.hidden = true
      if (typeof this.container.replaceChildren === "function") this.container.replaceChildren()
      else this.container.textContent = ""
      return
    }
    const nodes = list.map((block, index) => this.blockNode(block, index))
    if (typeof this.container.replaceChildren === "function") this.container.replaceChildren(...nodes)
    else {
      this.container.textContent = ""
      for (const node of nodes) this.container.appendChild(node)
    }
    this.container.hidden = false
  }

  toggleBlock(id) {
    const block = this.items.find((item) => item.id === id)
    if (!block) return false
    const next = !this.expanded.has(id)
    if (next) this.expanded.add(id)
    else this.expanded.delete(id)
    const part = this.partsById.get(id)
    if (part) {
      part.card.classList.toggle("is-open", next)
      part.body.hidden = !next
      part.toggle.textContent = next ? "收起" : "展开"
      part.toggle.setAttribute("aria-expanded", next ? "true" : "false")
      part.toggle.setAttribute("aria-label", `${next ? "收起" : "展开"}粘贴文本块 ${part.index}`)
    } else {
      this.render()
    }
    return next
  }

  removeBlock(id) {
    const next = this.items.filter((block) => block.id !== id)
    if (next.length === this.items.length) return false
    const doc = typeof document !== "undefined" ? document : null
    const active = doc ? doc.activeElement : null
    const hadFocus = Boolean(this.container && active && typeof this.container.contains === "function" && this.container.contains(active))
    this.items = next
    this.expanded.delete(id)
    this.render()
    this.persistNow()
    this.notifyBlocks()
    if (hadFocus) focusFirstToggle(this.container)
    return true
  }

  addBlock(text) {
    if (!this.input || typeof text !== "string" || text === "") return null
    const current = typeof this.input.value === "string" ? this.input.value : ""
    this.syncValue(current)
    const len = current.length
    const rawStart = Number(this.input.selectionStart)
    const rawEnd = Number(this.input.selectionEnd)
    const start = Number.isFinite(rawStart) ? Math.max(0, Math.min(len, Math.trunc(rawStart))) : len
    const end = Number.isFinite(rawEnd) ? Math.max(start, Math.min(len, Math.trunc(rawEnd))) : start
    let textRemoved = false
    if (end > start) {
      const prev = current
      if (typeof this.input.setRangeText === "function") this.input.setRangeText("", start, end, "start")
      else {
        this.input.value = `${prev.slice(0, start)}${prev.slice(end)}`
        if (typeof this.input.setSelectionRange === "function") this.input.setSelectionRange(start, start)
      }
      const next = typeof this.input.value === "string" ? this.input.value : ""
      this.items = orderBlocks(adjustBlockAnchors(prev, next, this.items))
      this.lastValue = next
      textRemoved = true
    }
    const at = Math.max(0, Math.min(this.lastValue.length, start))
    const block = { id: this.nextBlockId(), text, at, order: this.nextOrder() }
    this.items = orderBlocks(this.items.concat(block))
    this.render()
    this.persistNow()
    this.notifyBlocks()
    if (textRemoved) this.notifyTextReplaced()
    return block
  }

  syncValue(nextValue) {
    const value = typeof nextValue === "string" ? nextValue : String(nextValue ?? "")
    if (value === this.lastValue) return false
    const previous = this.lastValue
    const previousOrder = this.ordered()
      .map((block) => block.id)
      .join("\u0000")
    this.lastValue = value
    this.items = orderBlocks(adjustBlockAnchors(previous, value, this.items))
    const nextOrderIds = this.ordered()
      .map((block) => block.id)
      .join("\u0000")
    if (nextOrderIds !== previousOrder) this.render()
    this.persistNow()
    return true
  }

  collapseInserted(prev, next, inserted, known) {
    const { prefix, suffix } = diffSpan(prev, next)
    const start = prefix
    const end = next.length - suffix
    const after = `${next.slice(0, start)}${next.slice(end)}`
    if (typeof this.input.setRangeText === "function") this.input.setRangeText("", start, end, "start")
    else {
      this.input.value = after
      if (typeof this.input.setSelectionRange === "function") this.input.setSelectionRange(start, start)
    }
    const finalValue = typeof this.input.value === "string" ? this.input.value : after
    this.items = orderBlocks(adjustBlockAnchors(prev, finalValue, this.items))
    this.lastValue = finalValue
    if (!known) {
      const at = Math.max(0, Math.min(this.lastValue.length, start))
      this.items = orderBlocks(this.items.concat({ id: this.nextBlockId(), text: inserted, at, order: this.nextOrder() }))
    }
    this.render()
    this.persistNow()
    this.notifyBlocks()
    if (finalValue !== prev) this.notifyTextReplaced()
  }

  handlePaste(event) {
    if (!this.input || !event) return
    const data = event.clipboardData
    if (!data) return
    if (clipboardHasFiles(data)) return
    const text = clipboardText(data)
    if (!shouldCollapsePaste(text)) return
    if (typeof event.preventDefault === "function") event.preventDefault()
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
    else if (typeof event.stopPropagation === "function") event.stopPropagation()
    this.rememberPaste(text, true)
    if (this.composing || event.isComposing) {
      this.pending.push(text)
      return
    }
    this.syncValue(typeof this.input.value === "string" ? this.input.value : "")
    this.addBlock(text)
  }

  handleBeforeInput(event) {
    if (!this.input || !event) return
    const type = String(event.inputType || "")
    if (type !== "insertFromPaste" && type !== "insertFromPasteAsQuotation") return
    const data = event.dataTransfer
    if (clipboardHasFiles(data)) return
    let text = typeof event.data === "string" ? event.data : ""
    if (text === "") text = clipboardText(data)
    if (!shouldCollapsePaste(text)) return
    if (typeof event.preventDefault === "function") event.preventDefault()
    if (this.pasteAlreadyHandled(text, true)) return
    this.rememberPaste(text, false, BEFORE_INPUT_DEDUP_MS)
    if (this.composing || event.isComposing) {
      this.pending.push(text)
      return
    }
    this.syncValue(typeof this.input.value === "string" ? this.input.value : "")
    this.addBlock(text)
  }

  handleInput(event) {
    if (!this.input) return
    const prev = this.lastValue
    const next = typeof this.input.value === "string" ? this.input.value : ""
    const type = String(event && event.inputType ? event.inputType : "")
    if (type === "insertFromPaste" || type === "insertFromPasteAsQuotation") {
      if (!this.composing && !(event && event.isComposing) && next !== prev) {
        const { prefix, suffix } = diffSpan(prev, next)
        const inserted = next.slice(prefix, next.length - suffix)
        if (inserted !== "" && shouldCollapsePaste(inserted)) {
          const known = this.pasteAlreadyHandled(inserted, false)
          this.collapseInserted(prev, next, inserted, known)
          return
        }
      }
    }
    this.syncValue(next)
  }

  handleCompositionEnd() {
    this.composing = false
    if (this.input) this.syncValue(typeof this.input.value === "string" ? this.input.value : "")
    if (this.pending.length === 0) return
    const queued = this.pending.splice(0, this.pending.length)
    for (const text of queued) this.addBlock(text)
  }

  mount() {
    if (!this.input || this.mounted) return
    this.mounted = true
    this.lastValue = typeof this.input.value === "string" ? this.input.value : ""
    this.input.addEventListener("paste", this.boundPaste, true)
    this.input.addEventListener("beforeinput", this.boundBeforeInput, true)
    this.input.addEventListener("input", this.boundInput, true)
    this.input.addEventListener("compositionstart", this.boundCompositionStart, true)
    this.input.addEventListener("compositionend", this.boundCompositionEnd, true)
  }

  restoreDraft() {
    if (!this.input) return false
    if ((typeof this.input.value === "string" ? this.input.value : "") !== "" || this.items.length > 0) return false
    const parsed = readStoredDraft(this.storage)
    if (!parsed) return false
    if (parsed.text === "" && parsed.blocks.length === 0) return false
    if (parsed.text !== "") this.input.value = parsed.text
    this.lastValue = typeof this.input.value === "string" ? this.input.value : parsed.text
    this.items = parsed.blocks
    this.expanded = new Set()
    this.idSeq = maxPasteSeq(this.items)
    this.orderSeq = this.items.reduce((max, block) => Math.max(max, Number(block.order) || 0), 0)
    this.render()
    if (typeof this.hooks.restoreQuotes === "function") this.hooks.restoreQuotes(parsed.quotes)
    this.notifyBlocks()
    if (typeof this.hooks.onRestored === "function") this.hooks.onRestored()
    return true
  }

  resolveText(value) {
    return resolvePasteText(value, this.items)
  }

  captureBlocks() {
    return this.items.map((block) => ({ ...block }))
  }

  restoreBlocks(snapshot) {
    this.items = orderBlocks(
      (Array.isArray(snapshot) ? snapshot : [])
        .filter((block) => block && typeof block.text === "string" && block.text !== "")
        .map((block) => ({
          id: typeof block.id === "string" && SAFE_ID.test(block.id) ? block.id : `paste-restored-${this.idSeq + 1}`,
          text: block.text,
          at: Number.isFinite(Number(block.at)) ? Math.trunc(Number(block.at)) : 0,
          order: Number.isFinite(Number(block.order)) ? Number(block.order) : this.nextOrder(),
        })),
    )
    this.expanded = new Set()
    this.lastValue = this.input && typeof this.input.value === "string" ? this.input.value : ""
    this.idSeq = Math.max(this.idSeq, maxPasteSeq(this.items))
    this.orderSeq = Math.max(this.orderSeq, this.items.reduce((max, block) => Math.max(max, Number(block.order) || 0), 0))
    this.render()
    this.persistNow()
    this.notifyBlocks()
  }

  clearBlocks() {
    this.items = []
    this.expanded = new Set()
    this.lastValue = this.input && typeof this.input.value === "string" ? this.input.value : ""
    this.render()
    this.persistNow()
    this.notifyBlocks()
  }

  setExpanded(id, open) {
    const want = open === true
    if (this.expanded.has(id) === want) return false
    return this.toggleBlock(id)
  }

  expandBlock(id) {
    return this.setExpanded(id, true)
  }

  collapseBlock(id) {
    return this.setExpanded(id, false)
  }

  blocks() {
    return this.items.map((block) => ({ ...block }))
  }

  blockCount() {
    return this.items.length
  }

  hasBlocks() {
    return this.items.length > 0
  }

  isExpanded(id) {
    return this.expanded.has(id)
  }

  flush() {
    this.persistNow()
  }
}

function maxPasteSeq(items) {
  let max = 0
  for (const block of items) {
    const match = /^paste-(\d+)$/u.exec(String(block.id))
    if (match) max = Math.max(max, Number(match[1]) || 0)
  }
  return max
}

function focusFirstToggle(container) {
  if (!container || typeof container.querySelector !== "function") return
  const button = container.querySelector(".paste-block-toggle")
  if (!button || typeof button.focus !== "function") return
  try {
    button.focus({ preventScroll: true })
  } catch {
    button.focus()
  }
}

export function createComposerPaste(options) {
  return new ComposerPasteController(options)
}
