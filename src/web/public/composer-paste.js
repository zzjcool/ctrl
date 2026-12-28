import { t } from "./i18n.js"
import {
  addPasteBlock,
  attachmentList,
  clearPasteBlocks,
  dropPasteBlock,
  pasteBlocks,
  putAttachments,
  syncPasteBlocks,
} from "./composer-attach.js"

export const PASTE_COLLAPSE_CHARS = 600

export const PASTE_COLLAPSE_LINES = 8

export const PASTE_DRAFT_KEY = "ctrl-composer-draft"

const PASTE_VERSION = 2

const LEGACY_VERSION = 1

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
  if (flat === "") return t("composer.blank-text")
  const chars = [...flat]
  if (chars.length <= PREVIEW_CHARS) return chars.join("")
  return `${chars.slice(0, PREVIEW_CHARS - 1).join("")}…`
}

export function pasteMeta(text) {
  return t("composer.0-chars-1-lines", [pasteCharCount(text), pasteLineCount(text)])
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

function encodeItem(item) {
  if (!item || typeof item !== "object") return null
  if (item.kind === "paste" || (item.text !== undefined && item.path === undefined)) {
    if (typeof item.id !== "string" || typeof item.text !== "string" || item.text === "") return null
    const rawAt = Number(item.at)
    const rawOrder = Number(item.order)
    return {
      kind: "paste",
      id: item.id,
      text: item.text,
      at: Number.isFinite(rawAt) ? Math.max(0, Math.trunc(rawAt)) : 0,
      order: Number.isFinite(rawOrder) ? rawOrder : 0,
    }
  }
  if (typeof item.path !== "string" || item.path === "") return null
  const rawBytes = Number(item.bytes)
  const name = typeof item.name === "string" ? item.name.slice(0, 512) : ""
  const displayName = typeof item.displayName === "string" ? item.displayName.slice(0, 512) : ""
  return {
    kind: item.kind === "image" ? "image" : "file",
    path: item.path,
    bytes: Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : 0,
    ...(name === "" ? {} : { name }),
    ...(displayName === "" ? {} : { displayName }),
  }
}

export function encodeDraft(text, items, quotes) {
  const list = Array.isArray(items) ? items : []
  const clean = list.map(encodeItem).filter(Boolean)
  const payload = { v: PASTE_VERSION, text: String(text ?? ""), items: clean }
  if (Array.isArray(quotes)) payload.quotes = quotes
  return JSON.stringify(payload)
}

function parsePasteItem(item, limit, state) {
  if (!item || typeof item !== "object" || typeof item.text !== "string" || item.text === "") return null
  const rawAt = Number(item.at)
  const at = Number.isFinite(rawAt) ? Math.max(0, Math.min(limit, Math.trunc(rawAt))) : 0
  const rawOrder = Number(item.order)
  const order = Number.isFinite(rawOrder) ? rawOrder : state.fallbackOrder
  state.fallbackOrder = Math.max(state.fallbackOrder, order + 1)
  let id = typeof item.id === "string" && SAFE_ID.test(item.id) ? item.id : `paste-restored-${state.pasteCount + 1}`
  while (state.ids.has(id)) id = `${id}-${state.pasteCount + 1}`
  state.ids.add(id)
  state.pasteCount += 1
  return { kind: "paste", id, text: item.text, at, order }
}

function parseDraftItem(item, limit, state) {
  if (!item || typeof item !== "object") return null
  if (item.kind === "paste" || (item.text !== undefined && item.path === undefined)) return parsePasteItem(item, limit, state)
  if (typeof item.path !== "string" || item.path === "") return null
  const rawBytes = Number(item.bytes)
  const name = typeof item.name === "string" ? item.name.slice(0, 512) : ""
  const displayName = typeof item.displayName === "string" ? item.displayName.slice(0, 512) : ""
  return {
    kind: item.kind === "image" ? "image" : "file",
    path: item.path,
    bytes: Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : 0,
    ...(name === "" ? {} : { name }),
    ...(displayName === "" ? {} : { displayName }),
  }
}

export function parseDraft(raw, textLength) {
  if (typeof raw !== "string" || raw === "") return null
  let data = null
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== "object" || (data.v !== PASTE_VERSION && data.v !== LEGACY_VERSION)) return null
  const text = typeof data.text === "string" ? data.text : ""
  const limit = Number.isFinite(Number(textLength)) ? Math.max(0, Math.min(text.length, Math.trunc(Number(textLength)))) : text.length
  const source = data.v === PASTE_VERSION && Array.isArray(data.items)
    ? data.items
    : (Array.isArray(data.blocks) ? data.blocks.map((block) => ({ ...block, kind: "paste" })) : [])
  const state = { ids: new Set(), pasteCount: 0, fallbackOrder: 0 }
  const items = []
  for (const entry of source) {
    const parsed = parseDraftItem(entry, limit, state)
    if (parsed) items.push(parsed)
  }
  const blocks = orderBlocks(items.filter((item) => item.kind === "paste"))
  return {
    text,
    items,
    blocks,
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

export function writeStoredDraft(storage, text, items, quotes) {
  if (!storage) return false
  try {
    const body = String(text ?? "")
    const list = Array.isArray(items) ? items : []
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

function maxPasteSeq(items) {
  let max = 0
  for (const block of items) {
    const match = /^paste-(\d+)$/u.exec(String(block.id))
    if (match) max = Math.max(max, Number(match[1]) || 0)
  }
  return max
}

class ComposerPasteController {
  constructor(options) {
    const opts = options && typeof options === "object" ? options : {}
    this.input = opts.input ?? null
    this.hooks = opts.hooks && typeof opts.hooks === "object" ? opts.hooks : {}
    this.storage = opts.storage !== undefined ? opts.storage : defaultStorage()
    this.mounted = false
    this.composing = false
    this.pending = []
    this.restoring = false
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

  nextBlockId() {
    const taken = new Set(pasteBlocks().map((block) => block.id))
    let id = `paste-${this.idSeq + 1}`
    while (taken.has(id)) {
      this.idSeq += 1
      id = `paste-${this.idSeq + 1}`
    }
    this.idSeq += 1
    return id
  }

  nextOrder() {
    const max = pasteBlocks().reduce((highest, block) => Math.max(highest, Number(block.order) || 0), 0)
    this.orderSeq = Math.max(this.orderSeq, max) + 1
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
    if (this.restoring) return
    const text = this.input && typeof this.input.value === "string" ? this.input.value : ""
    const items = typeof this.hooks.captureAttachments === "function" ? this.hooks.captureAttachments() : attachmentList()
    const quotes = typeof this.hooks.captureQuotes === "function" ? this.hooks.captureQuotes() : undefined
    writeStoredDraft(this.storage, text, items, quotes)
  }

  notifyTextReplaced() {
    if (typeof this.hooks.onTextReplaced === "function") this.hooks.onTextReplaced()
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
      syncPasteBlocks(adjustBlockAnchors(prev, next, pasteBlocks()))
      this.lastValue = next
      textRemoved = true
    }
    const at = Math.max(0, Math.min(this.lastValue.length, start))
    const added = addPasteBlock({ kind: "paste", id: this.nextBlockId(), text, at, order: this.nextOrder() })
    if (!added) return null
    this.persistNow()
    if (textRemoved) this.notifyTextReplaced()
    return added
  }

  syncValue(nextValue) {
    const value = typeof nextValue === "string" ? nextValue : String(nextValue ?? "")
    if (value === this.lastValue) return false
    const previous = this.lastValue
    this.lastValue = value
    syncPasteBlocks(adjustBlockAnchors(previous, value, pasteBlocks()))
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
    syncPasteBlocks(adjustBlockAnchors(prev, finalValue, pasteBlocks()))
    this.lastValue = finalValue
    if (!known) {
      const at = Math.max(0, Math.min(this.lastValue.length, start))
      addPasteBlock({ kind: "paste", id: this.nextBlockId(), text: inserted, at, order: this.nextOrder() })
    }
    this.persistNow()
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
    if ((typeof this.input.value === "string" ? this.input.value : "") !== "" || attachmentList().length > 0) return false
    const parsed = readStoredDraft(this.storage)
    if (!parsed) return false
    if (parsed.text === "" && parsed.items.length === 0) return false
    this.restoring = true
    if (parsed.text !== "") this.input.value = parsed.text
    this.lastValue = typeof this.input.value === "string" ? this.input.value : parsed.text
    const paste = parsed.items.filter((item) => item.kind === "paste")
    this.idSeq = maxPasteSeq(paste)
    this.orderSeq = paste.reduce((max, block) => Math.max(max, Number(block.order) || 0), 0)
    putAttachments(parsed.items)
    if (typeof this.hooks.restoreQuotes === "function") this.hooks.restoreQuotes(parsed.quotes)
    this.restoring = false
    if (typeof this.hooks.onRestored === "function") this.hooks.onRestored()
    return true
  }

  resolveText(value) {
    return resolvePasteText(value, pasteBlocks())
  }

  captureBlocks() {
    return pasteBlocks()
  }

  restoreBlocks(snapshot) {
    clearPasteBlocks()
    for (const block of Array.isArray(snapshot) ? snapshot : []) {
      if (!block || typeof block.text !== "string" || block.text === "") continue
      addPasteBlock({
        kind: "paste",
        id: typeof block.id === "string" && SAFE_ID.test(block.id) ? block.id : `paste-restored-${this.nextBlockId()}`,
        text: block.text,
        at: Number.isFinite(Number(block.at)) ? Math.trunc(Number(block.at)) : 0,
        order: Number.isFinite(Number(block.order)) ? Number(block.order) : this.nextOrder(),
      })
    }
    this.idSeq = Math.max(this.idSeq, maxPasteSeq(pasteBlocks()))
    this.orderSeq = Math.max(this.orderSeq, pasteBlocks().reduce((max, block) => Math.max(max, Number(block.order) || 0), 0))
    this.persistNow()
  }

  clearBlocks() {
    const changed = clearPasteBlocks()
    this.persistNow()
    return changed
  }

  removeBlock(id) {
    const removed = dropPasteBlock(id)
    if (removed) this.persistNow()
    return removed
  }

  blocks() {
    return pasteBlocks()
  }

  blockCount() {
    return pasteBlocks().length
  }

  hasBlocks() {
    return pasteBlocks().length > 0
  }

  flush() {
    this.persistNow()
  }
}

export function createComposerPaste(options) {
  return new ComposerPasteController(options)
}
