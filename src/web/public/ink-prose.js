import { attachFenceLabel, mountCodeCopy, renderProse, syncBlockCodeLines, trackCodeLines } from "./prose.js"
import { createInkTable, inkTableApplyAlignments, inkTableCommitHeader, inkTableFinishRow, inkTableLineIsSeparator, inkTablePipe, inkTableStartRow } from "./ink-table.js"
import { feedInlineText, flushInlineText, inkUsesRichFence, quoteContentStart } from "./ink-inline.js"
import { classifyLead } from "./ink-block.js"
const INK_CLASS = "ink-batch"
const INK_BATCH_MS = 30
const INK_BATCH_CHARS = 28
const INK_CLEANUP_MS = 640
const inkStates = new WeakMap()
function inkNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}
function timerHost() {
  return typeof window !== "undefined" && window && typeof window.setTimeout === "function" ? window : globalThis
}
function inkDoc(container) {
  if (container && container.ownerDocument) return container.ownerDocument
  return typeof document !== "undefined" && document && typeof document.createElement === "function" ? document : null
}
function selectionOf() {
  try {
    return typeof window === "undefined" || typeof window.getSelection !== "function" ? null : window.getSelection()
  } catch {
    return null
  }
}
function clearInkTimers(state) {
  if (!state) return
  const host = timerHost()
  for (const id of state.timers) {
    try {
      host.clearTimeout(id)
    } catch {}
  }
  state.timers.clear()
}
function clearSpanTimer(state, span) {
  if (!state || !span || span.__inkTimer === undefined) return
  const id = span.__inkTimer
  span.__inkTimer = undefined
  state.timers.delete(id)
  try {
    timerHost().clearTimeout(id)
  } catch {}
}
function scheduleSpanFallback(state, span) {
  const host = timerHost()
  if (typeof host.setTimeout !== "function") return
  const id = host.setTimeout(() => {
    state.timers.delete(id)
    if (span.__inkDone !== true) cleanupSpan(span)
  }, INK_CLEANUP_MS)
  span.__inkTimer = id
  state.timers.add(id)
}
function maybeFinalize(block) {
  if (!block || block.finalized === true || block.pendingFinalize !== true || block.active > 0) return
  block.pendingFinalize = false
  finalizeBlock(block)
}
function cleanupSpan(span) {
  if (!span || span.__inkDone === true) return
  span.__inkDone = true
  const block = span.__inkBlock || null
  const state = span.__inkState || (block && block.state) || null
  clearSpanTimer(state, span)
  if (block) {
    block.active = Math.max(0, block.active - 1)
    if (block.batch && block.batch.el === span) block.batch = null
  }
  const live = span.isConnected !== false
  const selection = live ? selectionOf() : null
  const selected = Boolean(selection && typeof selection.containsNode === "function" && selection.isCollapsed !== true && selection.containsNode(span, true))
  const styled = Boolean(span.classList && (span.classList.contains("ink-strong") || span.classList.contains("ink-em") || span.classList.contains("ink-del") || span.classList.contains("ink-code")))
  if (live && !selected && !styled) {
    const text = typeof span.textContent === "string" ? span.textContent : ""
    const prev = span.previousSibling
    if (prev && prev.nodeType === 3) {
      prev.data = String(prev.data ?? "") + text
      if (typeof span.remove === "function") span.remove()
    } else if (typeof span.replaceWith === "function") {
      const doc = span.ownerDocument
      const node = doc && typeof doc.createTextNode === "function" ? doc.createTextNode(text) : null
      if (node) span.replaceWith(node)
    }
  } else if (styled && span.classList) {
    span.classList.remove(INK_CLASS)
  }
  maybeFinalize(block)
}
function inkAnimationEnd(container, event) {
  const span = event && event.target
  if (!span || !span.classList || typeof span.classList.contains !== "function") return
  if (!span.classList.contains(INK_CLASS) || span.__inkDone === true) return
  cleanupSpan(span)
}
function bindInk(container, state) {
  if (!container || state.bound === true) return
  state.bound = true
  if (typeof container.addEventListener === "function") container.addEventListener("animationend", (event) => inkAnimationEnd(container, event))
}
function createInkState(container) {
  const state = {
    container, doc: inkDoc(container), source: "", pending: "", initialized: false, lastCommit: -Infinity,
    flushId: 0, active: null, mode: "none", lineStart: true, leadRaw: "", pendingNewline: false,
    code: null, table: null, segment: null, animate: true, timers: new Set(), bound: false,
  }
  inkStates.set(container, state)
  bindInk(container, state)
  return state
}
function resetInkFields(state) {
  clearInkTimers(state)
  state.source = ""; state.pending = ""; state.initialized = false; state.lastCommit = -Infinity
  state.flushId += 1; state.active = null; state.mode = "none"; state.lineStart = true
  state.leadRaw = ""; state.pendingNewline = false; state.code = null; state.table = null
  state.segment = null; state.animate = true
}
function resetInkProse(container) {
  const state = container ? inkStates.get(container) : null
  if (state) resetInkFields(state)
}
function finalizeBlock(block) {
  if (!block || block.finalized === true) return
  block.finalized = true
  block.pendingFinalize = false
  const state = block.state
  if (state) {
    if (block.timer !== undefined) {
      try {
        timerHost().clearTimeout(block.timer)
      } catch {}
      state.timers.delete(block.timer)
      block.timer = undefined
    }
    if (state.active === block) state.active = null
  }
  const el = block.el
  const parent = el && el.parentNode
  if (!el || !parent) return
  const doc = block.doc
  if (!doc || typeof doc.createElement !== "function") return
  const holder = doc.createElement("div")
  renderProse(holder, block.raw)
  if (typeof doc.createDocumentFragment === "function" && typeof el.replaceWith === "function") {
    const frag = doc.createDocumentFragment()
    while (holder.firstChild) frag.appendChild(holder.firstChild)
    el.replaceWith(frag)
    return
  }
  if (typeof el.replaceWith === "function") el.replaceWith(...Array.from(holder.childNodes ?? []))
}
function finishBlock(state, block) {
  if (!block || block.closed === true) return
  if (block.kind !== "code" && block.host) flushInlineText(state, block, INLINE_OPS)
  flushSegment(state)
  block.closed = true
  if (state.active === block) state.active = null
  state.pendingNewline = false
  if (state.segment && state.segment.block === block) flushSegment(state)
  if (block.active > 0) {
    block.pendingFinalize = true
    const host = timerHost()
    if (typeof host.setTimeout === "function") {
      const id = host.setTimeout(() => {
        state.timers.delete(id)
        block.timer = undefined
        block.active = 0
        maybeFinalize(block)
      }, INK_CLEANUP_MS)
      block.timer = id
      state.timers.add(id)
    }
    return
  }
  finalizeBlock(block)
}
function closeActive(state) {
  const block = state.active
  if (block) finishBlock(state, block)
  if (block && block.kind === "table") state.table = null
  state.active = null
  state.pendingNewline = false
}
function appendTextNode(host, text) {
  const doc = host && host.ownerDocument ? host.ownerDocument : null
  if (!host || !doc || typeof doc.createTextNode !== "function") return
  host.appendChild(doc.createTextNode(text))
}
function pendingClasses(block) {
  const inline = block && block.inline
  if (!inline) return ""
  const names = []
  if (Array.isArray(inline.stack)) {
    for (const entry of inline.stack) {
      const name = entry && entry.kind === "strong" ? "ink-strong" : entry && entry.kind === "em" ? "ink-em" : entry && entry.kind === "del" ? "ink-del" : ""
      if (name !== "" && !names.includes(name)) names.push(name)
    }
  }
  if (inline.code && !names.includes("ink-code")) names.push("ink-code")
  return names.join(" ")
}
function markPendingCode(span) {
  if (!span || !span.classList || !span.classList.contains("ink-code")) return
  const prev = span.previousElementSibling
  const joined = prev && prev.classList && prev.classList.contains("ink-code")
  if (joined) prev.classList.remove("ink-code-end"); else span.classList.add("ink-code-start")
  span.classList.add("ink-code-end")
}
function flushSegment(state) {
  const seg = state.segment
  state.segment = null
  if (!seg || seg.text === "" || !seg.block || seg.block.closed === true) return
  const host = seg.host
  if (!host) return
  const block = seg.block
  const doc = block.doc
  if (!seg.animate) {
    if (seg.cls && doc && typeof doc.createElement === "function" && typeof doc.createTextNode === "function") {
      const styled = doc.createElement("span")
      styled.className = seg.cls
      styled.appendChild(doc.createTextNode(seg.text))
      host.appendChild(styled)
      markPendingCode(styled)
    } else appendTextNode(host, seg.text)
    syncBlockCodeLines(block, host)
    return
  }
  let batch = block.batch
  if (!batch || batch.id !== seg.flushId || batch.el.parentNode !== host || batch.cls !== seg.cls) {
    const span = doc.createElement("span")
    span.className = seg.cls === "" ? INK_CLASS : `${INK_CLASS} ${seg.cls}`
    span.__inkBlock = block
    span.__inkState = state
    span.__inkDone = false
    block.batch = { id: seg.flushId, el: span, cls: seg.cls }
    block.active += 1
    host.appendChild(span)
    markPendingCode(span)
    scheduleSpanFallback(state, span)
    batch = block.batch
  }
  const span = batch.el
  if (typeof doc.createTextNode === "function") span.appendChild(doc.createTextNode(seg.text))
  else span.textContent = String(span.textContent ?? "") + seg.text
  syncBlockCodeLines(block, host)
}
function queueRawText(state, block, text) {
  if (!text || !block) return
  trackCodeLines(block, text)
  const seg = state.segment
  const cls = pendingClasses(block)
  if (seg && seg.block === block && seg.host === block.host && seg.animate === state.animate && seg.flushId === state.flushId && seg.cls === cls) {
    seg.text += text
    return
  }
  flushSegment(state)
  state.segment = { block, host: block.host, text, animate: state.animate, flushId: state.flushId, cls }
}
function inlineBreakBatch(state, block) {
  flushSegment(state)
  block.batch = null
}
function clearPendingStyles(state, block) {
  const host = block && block.host
  if (!host || typeof host.querySelectorAll !== "function") return
  for (const name of ["ink-strong", "ink-em", "ink-del", "ink-code", "ink-code-start", "ink-code-end"]) for (const node of host.querySelectorAll(`.${name}`)) if (node && node.classList) node.classList.remove(name)
}
const INLINE_OPS = { raw: queueRawText, breakBatch: inlineBreakBatch, clearPendingStyles }
function queueText(state, block, text) {
  if (!text || !block) return
  if (block.kind !== "code" && block.host && feedInlineText(state, block, text, INLINE_OPS)) return
  queueRawText(state, block, text)
}
function prepareLineContent(state) {
  if (!state.pendingNewline) return
  state.pendingNewline = false
  if (state.active) queueText(state, state.active, "\n")
}
function newBlock(state, kind, el, host, raw) {
  const block = {
    kind,
    el,
    host,
    raw: raw || "",
    active: 0,
    batch: null,
    closed: false,
    pendingFinalize: false,
    finalized: false,
    timer: undefined,
    state,
    doc: state.doc,
  }
  state.active = block
  state.mode = kind
  return block
}
function createParagraph(state, rawLine) {
  const el = state.doc.createElement("p")
  el.className = "prose"
  state.container.appendChild(el)
  const block = newBlock(state, "paragraph", el, el, rawLine)
  queueText(state, block, rawLine)
  return block
}
function createHeading(state, cls, rawLine) {
  const el = state.doc.createElement(`h${cls.level}`)
  state.container.appendChild(el)
  const block = newBlock(state, "heading", el, el, rawLine)
  queueText(state, block, rawLine.slice(cls.markerLen))
  return block
}
function createListBlock(state, cls, rawLine) {
  const el = state.doc.createElement(cls.ordered ? "ol" : "ul")
  if (cls.ordered && Number(cls.start) > 1) el.setAttribute("start", String(cls.start))
  state.container.appendChild(el)
  const block = newBlock(state, "list", el, null, rawLine)
  block.ordered = cls.ordered === true
  const li = state.doc.createElement("li")
  el.appendChild(li)
  block.host = li
  queueText(state, block, rawLine.slice(cls.markerLen))
  return block
}
function createQuoteBlock(state, rawLine) {
  const el = state.doc.createElement("blockquote")
  const p = state.doc.createElement("p")
  p.className = "prose"
  el.appendChild(p)
  state.container.appendChild(el)
  const block = newBlock(state, "quote", el, p, rawLine)
  queueText(state, block, rawLine.slice(quoteContentStart(rawLine)))
  return block
}
function createCodeBlock(state, cls, rawLine) {
  const el = state.doc.createElement("div")
  el.className = "fence"
  const pre = state.doc.createElement("pre")
  const codeEl = state.doc.createElement("code")
  codeEl.className = "fence-code"
  pre.appendChild(codeEl)
  el.appendChild(pre)
  state.container.appendChild(el)
  const block = newBlock(state, "code", el, codeEl, rawLine)
  mountCodeCopy(el)
  state.code = {
    char: cls.fenceChar,
    len: cls.fenceLen,
    opening: true,
    langRaw: rawLine.slice(cls.markerLen || 0),
    langEl: null,
    preEl: pre,
    phase: "start",
    hold: "",
    spaces: 0,
    markers: 0,
  }
  return block
}
function dispatchLineStart(state, cls, rawLine) {
  const active = state.active
  if (cls.kind === "hr") {
    closeActive(state)
    state.container.appendChild(state.doc.createElement("hr"))
    return
  }
  if (cls.kind === "fence") {
    closeActive(state)
    createCodeBlock(state, cls, rawLine)
    return
  }
  if (cls.kind === "table") {
    if (active && active.kind === "table" && state.table && state.table.phase === "rows") {
      flushSegment(state)
      inkTableStartRow(state.doc, state.table)
      active.host = null
      for (const ch of rawLine) feedTableChar(state, active, ch)
      return
    }
    closeActive(state)
    const table = createInkTable(state.doc, state.container)
    const block = newBlock(state, "table", table.el, null, "")
    state.table = table
    table.phase = "header"
    inkTableStartRow(state.doc, table)
    for (const ch of rawLine) feedTableChar(state, block, ch)
    return
  }
  if (cls.kind === "heading") {
    closeActive(state)
    createHeading(state, cls, rawLine)
    return
  }
  if (cls.kind === "list") {
    if (active && active.kind === "list" && active.ordered === (cls.ordered === true)) {
      flushInlineText(state, active, INLINE_OPS)
      state.pendingNewline = false
      active.raw += rawLine
      const li = state.doc.createElement("li")
      active.el.appendChild(li)
      active.host = li
      queueText(state, active, rawLine.slice(cls.markerLen))
      return
    }
    closeActive(state)
    createListBlock(state, cls, rawLine)
    return
  }
  if (cls.kind === "quote") {
    if (active && active.kind === "quote") {
      prepareLineContent(state)
      active.raw += rawLine
      queueText(state, active, rawLine.slice(quoteContentStart(rawLine)))
      return
    }
    closeActive(state)
    createQuoteBlock(state, rawLine)
    return
  }
  if (active && (active.kind === "paragraph" || active.kind === "list" || active.kind === "quote")) {
    prepareLineContent(state)
    active.raw += rawLine
    queueText(state, active, rawLine)
    return
  }
  closeActive(state)
  createParagraph(state, rawLine)
}
function feedTableChar(state, block, ch) {
  const table = state.table
  if (!table) return
  block.raw += ch
  if (ch === "|") {
    if (table.cell) flushInlineText(state, block, INLINE_OPS)
    flushSegment(state)
    table.spaces = ""
    table.leading = true
    block.host = inkTablePipe(state.doc, table, table.phase === "header")
    return
  }
  if (!table.cell) {
    flushSegment(state)
    table.leading = true
    table.spaces = ""
    block.host = inkTablePipe(state.doc, table, table.phase === "header")
  }
  if (ch === " " || ch === "\t") {
    if (!table.leading) table.spaces += ch
    return
  }
  if (table.spaces !== "") {
    queueText(state, block, table.spaces)
    table.spaces = ""
  }
  table.leading = false
  queueText(state, block, ch)
}
function finishTableLine(state, block) {
  if (state.table && state.table.cell) flushInlineText(state, block, INLINE_OPS)
  flushSegment(state)
  if (state.table) {
    state.table.leading = true
    state.table.spaces = ""
    inkTableFinishRow(state.doc, state.table)
  }
  block.raw += "\n"
  block.host = null
  state.lineStart = true
  state.leadRaw = ""
  state.pendingNewline = false
}
function processLineStart(state, atEnd) {
  const raw = state.leadRaw
  const cls = classifyLead(raw, atEnd)
  if (cls.kind === "pending") return false
  state.leadRaw = ""
  state.lineStart = false
  dispatchLineStart(state, cls, raw)
  return true
}
function flushCodeHold(state, block, suffix) {
  const code = state.code
  if (!code) return
  const piece = code.hold + (suffix || "")
  code.hold = ""
  if (piece !== "") {
    block.raw += piece
    queueText(state, block, piece)
  }
  if (suffix === "\n") code.phase = "start"
}
function feedCodeOpen(state, block, ch) {
  const code = state.code
  if (ch === "\n") {
    block.raw += "\n"
    code.opening = false
    code.phase = "start"
    code.hold = ""
    const lang = code.langRaw.trim().split(/\s+/)[0] || ""
    if (lang !== "") {
      const label = state.doc.createElement("div")
      label.className = "fence-lang"
      label.textContent = lang
      attachFenceLabel(block.el, label, code.preEl)
      code.langEl = label
    } else if (block.el) {
      block.el.className = "fence fence-plain"
    }
    return
  }
  block.raw += ch
  code.langRaw += ch
}
function codeClosingVerdict(code) {
  if (code.phase === "spaces-after") return code.markers >= code.len
  if (code.phase === "markers") return code.markers >= code.len
  return false
}
function feedCodeContentChar(state, block, ch) {
  const code = state.code
  if (ch === "\n") {
    block.raw += "\n"
    queueText(state, block, "\n")
    code.phase = "start"
    code.hold = ""
    code.spaces = 0
    code.markers = 0
    return
  }
  block.raw += ch
  queueText(state, block, ch)
}
function codeContentFlush(state, block, ch) {
  const code = state.code
  const held = code.hold + ch
  code.hold = ""
  code.phase = "content"
  if (held === "") return
  block.raw += held
  queueText(state, block, held)
}
function feedCodeStart(state, block, ch) {
  const code = state.code
  if (ch === " ") {
    code.phase = "spaces"
    code.spaces = 1
    code.hold = ch
    return
  }
  if (ch === code.char) {
    code.phase = "markers"
    code.markers = 1
    code.hold = ch
    return
  }
  code.phase = "content"
  feedCodeContentChar(state, block, ch)
}
function feedCodeSpaces(state, block, ch) {
  const code = state.code
  if (ch === " " && code.spaces < 3) {
    code.spaces += 1
    code.hold += ch
    return
  }
  if (ch === code.char) {
    code.phase = "markers"
    code.markers = 1
    code.hold += ch
    return
  }
  codeContentFlush(state, block, ch)
}
function feedCodeMarkers(state, block, ch) {
  const code = state.code
  if (ch === code.char) {
    code.markers += 1
    code.hold += ch
    return
  }
  if (ch === " " && code.markers >= code.len) {
    code.phase = "spaces-after"
    code.hold += ch
    return
  }
  codeContentFlush(state, block, ch)
}
function feedCodeAfter(state, block, ch) {
  const code = state.code
  if (ch === " ") {
    code.hold += ch
    return
  }
  codeContentFlush(state, block, ch)
}
function finishCodeLine(state, block) {
  const code = state.code
  if (code.phase === "start") {
    block.raw += "\n"
    queueText(state, block, "\n")
    return
  }
  if (code.phase === "spaces") {
    flushCodeHold(state, block, "\n")
    return
  }
  if (codeClosingVerdict(code)) {
    block.raw += code.hold + "\n"
    code.hold = ""
    state.code = null
    finishBlock(state, block)
    state.lineStart = true
    state.pendingNewline = false
    return
  }
  flushCodeHold(state, block, "\n")
}
function feedCodeLine(state, block, ch) {
  const code = state.code
  if (ch === "\n") {
    finishCodeLine(state, block)
    return
  }
  if (code.phase === "start") {
    feedCodeStart(state, block, ch)
    return
  }
  if (code.phase === "spaces") {
    feedCodeSpaces(state, block, ch)
    return
  }
  if (code.phase === "markers") {
    feedCodeMarkers(state, block, ch)
    return
  }
  if (code.phase === "spaces-after") {
    feedCodeAfter(state, block, ch)
    return
  }
  feedCodeContentChar(state, block, ch)
}
function feedCodeChar(state, ch) {
  const block = state.active
  if (!block || !state.code) return
  if (state.code.opening === true) {
    feedCodeOpen(state, block, ch)
    return
  }
  feedCodeLine(state, block, ch)
}
function finishNonCodeLine(state) {
  const block = state.active
  if (state.table && block && block.kind === "table" && state.lineStart && state.table.phase === "need-separator") {
    const raw = state.leadRaw
    state.leadRaw = ""
    if (raw.trim() === "") {
      state.lineStart = true
      finishBlock(state, block)
      state.table = null
      state.active = null
      return
    }
    if (inkTableLineIsSeparator(raw)) {
      block.raw += raw + "\n"
      inkTableApplyAlignments(state.table, raw)
      state.table.phase = "rows"
      state.lineStart = true
      return
    }
    inkTableCommitHeader(state.table)
    inkTableStartRow(state.doc, state.table)
    for (const ch of raw) feedTableChar(state, block, ch)
    finishTableLine(state, block)
    return
  }
  if (state.lineStart) {
    const raw = state.leadRaw
    if (raw.trim() === "") {
      state.leadRaw = ""
      state.pendingNewline = false
      if (block) finishBlock(state, block)
      state.active = null
      return
    }
    if (!processLineStart(state, true)) {
      state.leadRaw = ""
      dispatchLineStart(state, { kind: "paragraph", markerLen: 0 }, raw)
    }
  }
  state.lineStart = true
  state.leadRaw = ""
  const active = state.active
  if (!active) return
  if (active.kind === "table") {
    finishTableLine(state, active)
    return
  }
  active.raw += "\n"
  if (active.kind === "heading") {
    state.pendingNewline = false
    finishBlock(state, active)
    return
  }
  state.pendingNewline = true
}
function feedChar(state, ch) {
  if (state.code && state.active && state.active.kind === "code") {
    feedCodeChar(state, ch)
    return
  }
  if (ch === "\n") {
    finishNonCodeLine(state)
    return
  }
  if (state.lineStart && state.table && state.active && state.active.kind === "table" && state.table.phase === "need-separator") {
    state.leadRaw += ch
    return
  }
  if (state.lineStart) {
    state.leadRaw += ch
    processLineStart(state, false)
    return
  }
  const block = state.active
  if (!block) return
  if (block.kind === "table") {
    feedTableChar(state, block, ch)
    return
  }
  block.raw += ch
  queueText(state, block, ch)
}
function appendInkChunk(state, text, animate, flushId) {
  state.animate = animate
  state.flushId = flushId
  for (let index = 0; index < text.length; index += 1) feedChar(state, text[index])
  flushSegment(state)
  state.animate = true
}
function rebuildInk(state, text, animate) {
  clearInkTimers(state)
  const container = state.container
  if (container) {
    if (typeof container.replaceChildren === "function") container.replaceChildren()
    else container.textContent = ""
  }
  state.active = null
  state.mode = "none"
  state.lineStart = true
  state.leadRaw = ""
  state.pendingNewline = false
  state.code = null
  state.table = null
  state.segment = null
  state.pending = ""
  state.source = ""
  state.flushId += 1
  state.lastCommit = inkNow()
  appendInkChunk(state, text, animate === true, state.flushId)
  state.source = text
}
function flushInkPending(state, animate) {
  const chunk = state.pending
  state.pending = ""
  if (chunk === "") return
  state.flushId += 1
  appendInkChunk(state, chunk, animate === true, state.flushId)
}
function paintInkProse(container, source, options) {
  if (!container) return false
  const text = String(source ?? "")
  if (text.includes("[image:") || text.includes("[file:") || text.includes("```openui") || inkUsesRichFence(text)) return false
  let state = inkStates.get(container)
  if (!state) state = createInkState(container)
  if (!state.doc) return false
  const opts = options || {}
  const animate = opts.animate !== false
  const final = opts.final === true
  if (state.initialized !== true) {
    state.initialized = true
    rebuildInk(state, text, animate)
    return true
  }
  if (text.length < state.source.length || !text.startsWith(state.source)) {
    rebuildInk(state, text, false)
    return true
  }
  if (text === state.source && state.pending === "") return true
  state.pending += text.slice(state.source.length)
  state.source = text
  if (state.pending === "") return true
  const now = inkNow()
  const due = !animate || final || now - state.lastCommit >= INK_BATCH_MS || state.pending.length >= INK_BATCH_CHARS
  if (!due) return true
  flushInkPending(state, animate)
  state.lastCommit = now
  return true
}
export { paintInkProse, resetInkProse }
