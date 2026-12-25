import { renderProse } from "./prose.js"
import { createInkTable, inkTableFinishRow, inkTableLineIsSeparator, inkTablePipe, inkTableStartRow } from "./ink-table.js"
const INK_CLASS = "ink-batch"
const INK_BATCH_MS = 30
const INK_BATCH_CHARS = 28
const INK_CLEANUP_MS = 640
const INK_RICH_LANGS = ["intelligent-ui", "card", "html", "preview", "mermaid"]
const inkStates = new WeakMap()
function inkUsesRichFence(text) {
  const re = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})([^\n]*)/g
  let match = re.exec(text)
  while (match) {
    const lang = match[1].trim().toLowerCase()
    if (lang !== "" && INK_RICH_LANGS.some((name) => name.startsWith(lang) || lang.startsWith(name))) return true
    match = re.exec(text)
  }
  return false
}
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
  if (live && !selected) {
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
function flushSegment(state) {
  const seg = state.segment
  state.segment = null
  if (!seg || seg.text === "" || !seg.block || seg.block.closed === true) return
  const host = seg.host
  if (!host) return
  if (!seg.animate) {
    appendTextNode(host, seg.text)
    return
  }
  const block = seg.block
  const doc = block.doc
  let batch = block.batch
  if (!batch || batch.id !== seg.flushId || batch.el.parentNode !== host) {
    const span = doc.createElement("span")
    span.className = INK_CLASS
    span.__inkBlock = block
    span.__inkState = state
    span.__inkDone = false
    block.batch = { id: seg.flushId, el: span }
    block.active += 1
    host.appendChild(span)
    scheduleSpanFallback(state, span)
    batch = block.batch
  }
  const span = batch.el
  if (typeof doc.createTextNode === "function") span.appendChild(doc.createTextNode(seg.text))
  else span.textContent = String(span.textContent ?? "") + seg.text
}
function queueText(state, block, text) {
  if (!text || !block) return
  const seg = state.segment
  if (seg && seg.block === block && seg.host === block.host && seg.animate === state.animate && seg.flushId === state.flushId) {
    seg.text += text
    return
  }
  flushSegment(state)
  state.segment = { block, host: block.host, text, animate: state.animate, flushId: state.flushId }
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
  state.container.appendChild(el)
  const block = newBlock(state, "list", el, null, rawLine)
  block.ordered = cls.ordered === true
  const li = state.doc.createElement("li")
  el.appendChild(li)
  block.host = li
  queueText(state, block, rawLine.slice(cls.markerLen))
  return block
}
function quoteContentStart(rawLine) {
  const at = rawLine.indexOf(">")
  if (at < 0) return 0
  return rawLine[at + 1] === " " ? at + 2 : at + 1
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
function classifyLead(raw, atEnd) {
  if (raw === "") return { kind: "pending" }
  let index = 0
  let spaces = 0
  while (index < raw.length && raw[index] === " " && spaces < 4) {
    spaces += 1
    index += 1
  }
  if (index === raw.length) {
    if (spaces > 3 || atEnd === true) return { kind: "paragraph", markerLen: 0 }
    return { kind: "pending" }
  }
  if (spaces > 3) return { kind: "paragraph", markerLen: 0 }
  const rest = raw.slice(index)
  const first = rest[0]
  if (first === "|") return { kind: "table", markerLen: index }
  if (first === "#") {
    let count = 0
    while (count < rest.length && rest[count] === "#" && count < 7) count += 1
    if (count > 6) return { kind: "paragraph", markerLen: 0 }
    if (count === rest.length) {
      if (atEnd !== true) return { kind: "pending" }
      return { kind: "heading", level: count, markerLen: index + count }
    }
    if (rest[count] === " ") return { kind: "heading", level: count, markerLen: index + count + 1 }
    return { kind: "paragraph", markerLen: 0 }
  }
  if (first === "`" || first === "~") {
    let count = 0
    while (count < rest.length && rest[count] === first) count += 1
    if (count >= 3 && count === rest.length && atEnd !== true) return { kind: "pending" }
    if (count >= 3) return { kind: "fence", fenceChar: first, fenceLen: count, markerLen: index + count }
    if (count === rest.length && atEnd !== true) return { kind: "pending" }
    return { kind: "paragraph", markerLen: 0 }
  }
  if (first === "-" || first === "*" || first === "+") {
    if (rest.length === 1 && atEnd !== true) return { kind: "pending" }
    if (rest[1] === " " || rest[1] === "\t") return { kind: "list", ordered: false, markerLen: index + 2 }
    if (rest.length === 1) return { kind: "list", ordered: false, markerLen: index + 1 }
    return { kind: "paragraph", markerLen: 0 }
  }
  if (first >= "0" && first <= "9") {
    let count = 0
    while (count < rest.length && rest[count] >= "0" && rest[count] <= "9" && count < 10) count += 1
    if (count === rest.length && atEnd !== true) return { kind: "pending" }
    const punct = rest[count]
    if (punct !== "." && punct !== ")") return { kind: "paragraph", markerLen: 0 }
    if (count + 1 === rest.length && atEnd !== true) return { kind: "pending" }
    if (count + 1 === rest.length) return { kind: "list", ordered: true, markerLen: index + count + 1 }
    if (rest[count + 1] === " " || rest[count + 1] === "\t") return { kind: "list", ordered: true, markerLen: index + count + 2 }
    return { kind: "paragraph", markerLen: 0 }
  }
  if (first === ">") {
    const take = rest[1] === " " ? 2 : 1
    return { kind: "quote", markerLen: index + take }
  }
  return { kind: "paragraph", markerLen: 0 }
}
function dispatchLineStart(state, cls, rawLine) {
  const active = state.active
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
    flushSegment(state)
    block.host = inkTablePipe(state.doc, table, table.phase === "header")
    return
  }
  if (!table.cell) {
    flushSegment(state)
    block.host = inkTablePipe(state.doc, table, table.phase === "header")
  }
  queueText(state, block, ch)
}
function finishTableLine(state, block) {
  flushSegment(state)
  if (state.table) inkTableFinishRow(state.doc, state.table)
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
      if (code.preEl && code.preEl.parentNode === block.el) block.el.insertBefore(label, code.preEl)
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
      state.table.phase = "rows"
      state.lineStart = true
      return
    }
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
