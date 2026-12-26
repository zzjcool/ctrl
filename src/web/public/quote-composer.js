import { t } from "./i18n.js"
import { setQuoteFormatter } from "./composer-attach.js"
import {
  appendQuoteContext,
  parseQuoteDisplayTokens,
  quoteFocusLabel,
  quoteLineText,
  quoteMessageLabel,
  quoteRefKey,
} from "./quote-model.js"

let quoteInput = null

let quoteMirror = null

let quoteMounted = false

let quoteComposing = false

let quoteTokens = []

let quoteLastValue = ""

let quoteHooks = { autosize: null, updateComposer: null, focus: null }

const quoteMetaCache = new Map()

function quoteRaf(run) {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(run)
    return
  }
  run()
}

function quoteFocusInput() {
  if (!quoteInput) return
  const doc = typeof document !== "undefined" ? document : null
  if (doc && doc.activeElement === quoteInput) return
  if (quoteHooks.focus) quoteHooks.focus()
  else if (typeof quoteInput.focus === "function") quoteInput.focus()
}

function quoteTokenDisplay(token) {
  return token && typeof token.display === "string" ? token.display : ""
}

function quoteValidTokens(value, tokens) {
  return tokens.filter(
    (token) =>
      token &&
      Number.isFinite(token.start) &&
      Number.isFinite(token.end) &&
      token.start >= 0 &&
      token.end <= value.length &&
      token.end > token.start &&
      value.slice(token.start, token.end) === quoteTokenDisplay(token),
  )
}

function quoteCacheToken(token) {
  const display = quoteTokenDisplay(token)
  if (display === "") return
  quoteMetaCache.set(display, {
    kind: token.kind,
    label: token.label,
    display,
    detail: token.detail === true,
    id: token.id ?? "",
    title: token.title ?? "",
    seq: token.seq ?? null,
    role: token.role ?? "",
    text: token.text ?? "",
  })
}

function quoteFromParsed(value, parsed) {
  const display = value.slice(parsed.start, parsed.end)
  const cached = quoteMetaCache.get(display)
  if (cached && cached.kind === parsed.kind) {
    return { ...cached, start: parsed.start, end: parsed.end, display }
  }
  return { ...parsed, display, detail: false }
}

function quoteSyncMirror() {
  if (!quoteMirror || !quoteInput) return
  const value = quoteInput.value || ""
  const tokens = quoteValidTokens(value, quoteTokens).sort((left, right) => left.start - right.start)
  const nodes = []
  let cursor = 0
  for (const token of tokens) {
    if (token.start > cursor) nodes.push(document.createTextNode(value.slice(cursor, token.start)))
    const mark = document.createElement("span")
    mark.className = "composer-ref-bg"
    mark.setAttribute("aria-hidden", "true")
    mark.textContent = value.slice(token.start, token.end)
    nodes.push(mark)
    cursor = token.end
  }
  if (cursor < value.length) nodes.push(document.createTextNode(value.slice(cursor)))
  const fragment = document.createDocumentFragment()
  for (const node of nodes) fragment.appendChild(node)
  if (typeof quoteMirror.replaceChildren === "function") quoteMirror.replaceChildren(fragment)
  else {
    quoteMirror.textContent = ""
    quoteMirror.appendChild(fragment)
  }
  quoteMirror.scrollTop = quoteInput.scrollTop || 0
  if (typeof quoteInput.clientWidth === "number" && quoteInput.clientWidth > 0 && quoteMirror.style) {
    quoteMirror.style.width = `${quoteInput.clientWidth}px`
  }
}

function quoteSyncTokensFromInput() {
  if (!quoteInput) return
  const next = quoteInput.value
  const prev = quoteLastValue
  if (next === prev) {
    quoteSyncMirror()
    return
  }
  let prefix = 0
  while (prefix < prev.length && prefix < next.length && prev[prefix] === next[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const oldEnd = prev.length - suffix
  const delta = next.length - prev.length
  const mapped = []
  for (const token of quoteTokens) {
    if (token.end <= prefix) mapped.push(token)
    else if (token.start >= oldEnd) mapped.push({ ...token, start: token.start + delta, end: token.end + delta })
  }
  const valid = quoteValidTokens(next, mapped)
  for (const parsed of parseQuoteDisplayTokens(next)) {
    const overlap = valid.some((token) => parsed.start < token.end && parsed.end > token.start)
    if (!overlap) valid.push(quoteFromParsed(next, parsed))
  }
  quoteTokens = valid.sort((left, right) => left.start - right.start)
  quoteLastValue = next
  quoteSyncMirror()
}

function quoteAfterEdit(caret) {
  quoteSyncTokensFromInput()
  if (quoteInput && typeof caret === "number") {
    const at = Math.max(0, Math.min(Number(quoteInput.value.length) || 0, caret))
    if (typeof quoteInput.setSelectionRange === "function") quoteInput.setSelectionRange(at, at)
  }
  if (quoteHooks.autosize) quoteHooks.autosize()
  if (quoteHooks.updateComposer) quoteHooks.updateComposer()
  quoteRaf(quoteSyncMirror)
}

function quoteInsertRange(from, to, text) {
  if (!quoteInput) return
  if (typeof quoteInput.setRangeText === "function") {
    quoteInput.setRangeText(String(text ?? ""), from, to, "end")
  } else {
    const value = quoteInput.value || ""
    quoteInput.value = `${value.slice(0, from)}${String(text ?? "")}${value.slice(to)}`
    if (typeof quoteInput.setSelectionRange === "function") quoteInput.setSelectionRange(from + String(text ?? "").length, from + String(text ?? "").length)
  }
  quoteAfterEdit()
}

function quoteExpandRange(start, end) {
  let from = start
  let to = end
  for (const token of quoteTokens) {
    if (token.end <= start || token.start >= end) continue
    from = Math.min(from, token.start)
    to = Math.max(to, token.end)
  }
  return { start: from, end: to }
}

function quoteTokenForCollapsed(pos, direction) {
  for (const token of quoteTokens) {
    if (pos > token.start && pos < token.end) return token
    if (direction === "backward" && token.end === pos) return token
    if (direction === "forward" && token.start === pos) return token
  }
  return null
}

function quoteHandleDelete(event, direction) {
  if (!quoteInput) return false
  const start = quoteInput.selectionStart
  const end = quoteInput.selectionEnd
  if (typeof start !== "number" || typeof end !== "number") return false
  if (start !== end) {
    const overlaps = quoteTokens.some((token) => token.start < end && token.end > start)
    if (!overlaps) return false
    const span = quoteExpandRange(start, end)
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    quoteInsertRange(span.start, span.end, "")
    return true
  }
  const token = quoteTokenForCollapsed(start, direction)
  if (token === null) return false
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  quoteInput.setSelectionRange(token.start, token.end)
  quoteInsertRange(token.start, token.end, "")
  return true
}

function quoteStepOverToken(event, direction) {
  if (!quoteInput) return false
  const start = quoteInput.selectionStart
  const end = quoteInput.selectionEnd
  if (start === null || end === null || start !== end) return false
  let target = null
  for (const token of quoteTokens) {
    if (direction === "backward" && start > token.start && start <= token.end) target = token.start
    if (direction === "forward" && start >= token.start && start < token.end) target = token.end
  }
  if (target === null) return false
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  quoteInput.setSelectionRange(target, target)
  return true
}

function quoteOnKeyDown(event) {
  if (!quoteInput || !event) return
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === "Backspace" || event.key === "Delete") {
    quoteHandleDelete(event, event.key === "Backspace" ? "backward" : "forward")
    return
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return
    quoteStepOverToken(event, event.key === "ArrowLeft" ? "backward" : "forward")
  }
}

function quoteOnBeforeInput(event) {
  if (!quoteInput || !event || quoteComposing) return
  const type = String(event.inputType || "")
  if (type === "" || type === "insertCompositionText" || type === "insertFromPaste") return
  if (type.startsWith("delete")) {
    const forward = type === "deleteContentForward" || type === "deleteContentForwardByCut"
    quoteHandleDelete(event, forward ? "forward" : "backward")
    return
  }
  if (!type.startsWith("insert")) return
  const start = quoteInput.selectionStart
  const end = quoteInput.selectionEnd
  if (start === null || end === null) return
  if (start === end) {
    const inside = quoteTokens.find((token) => start > token.start && start < token.end)
    if (!inside) return
    if (typeof event.preventDefault === "function") event.preventDefault()
    const caret = inside.end
    const data = typeof event.data === "string" ? event.data : type === "insertLineBreak" ? "\n" : ""
    quoteInsertRange(caret, caret, data)
    return
  }
  const overlap = quoteTokens.some((token) => token.start < end && token.end > start)
  if (!overlap) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  const span = quoteExpandRange(start, end)
  const data = typeof event.data === "string" ? event.data : type === "insertLineBreak" ? "\n" : ""
  quoteInsertRange(span.start, span.end, data)
}

function quoteOnPaste(event) {
  if (!quoteInput || !event) return
  const data = event.clipboardData
  if (!data) return
  const files = data.files
  if (files && files.length > 0) return
  const text = typeof data.getData === "function" ? data.getData("text/plain") : ""
  if (typeof event.preventDefault === "function") event.preventDefault()
  const start = quoteInput.selectionStart ?? quoteInput.value.length
  const end = quoteInput.selectionEnd ?? start
  const span = quoteExpandRange(start, end)
  quoteInput.setSelectionRange(span.start, span.end)
  quoteInsertRange(span.start, span.end, text)
}

function quoteOnCompositionStart() {
  if (!quoteInput) return
  quoteComposing = true
  const start = quoteInput.selectionStart
  const end = quoteInput.selectionEnd
  if (start === null || end === null || start !== end) return
  const inside = quoteTokens.find((token) => start > token.start && start < token.end)
  if (inside) quoteInput.setSelectionRange(inside.end, inside.end)
}

function quoteOnCompositionEnd() {
  quoteComposing = false
  quoteSyncTokensFromInput()
  quoteRaf(quoteSyncMirror)
}

function quoteOnInput() {
  if (!quoteInput) return
  quoteSyncTokensFromInput()
  quoteRaf(quoteSyncMirror)
}

function quoteOnSelectionChange() {
  if (!quoteInput || quoteComposing) return
  if (typeof document === "undefined" || document.activeElement !== quoteInput) return
  const start = quoteInput.selectionStart
  const end = quoteInput.selectionEnd
  if (start === null || end === null || start !== end) return
  const inside = quoteTokens.find((token) => start > token.start && start < token.end)
  if (inside) quoteInput.setSelectionRange(inside.end, inside.end)
}

function quoteOnScroll() {
  if (quoteMirror && quoteInput) quoteMirror.scrollTop = quoteInput.scrollTop || 0
}

function quoteOnResize() {
  quoteSyncMirror()
}

export function mountQuoteComposer(options) {
  const opts = options && typeof options === "object" ? options : {}
  quoteInput = opts.input ?? null
  quoteMirror = opts.mirror ?? null
  quoteHooks = {
    autosize: typeof opts.autosize === "function" ? opts.autosize : null,
    updateComposer: typeof opts.updateComposer === "function" ? opts.updateComposer : null,
    focus: typeof opts.focus === "function" ? opts.focus : null,
  }
  setQuoteFormatter((text) => appendQuoteContext(text, quoteTokens))
  if (!quoteInput || quoteMounted) {
    quoteSyncMirror()
    return
  }
  quoteMounted = true
  quoteLastValue = quoteInput.value || ""
  quoteTokens = []
  quoteInput.addEventListener("input", quoteOnInput)
  quoteInput.addEventListener("keydown", quoteOnKeyDown)
  quoteInput.addEventListener("beforeinput", quoteOnBeforeInput)
  quoteInput.addEventListener("paste", quoteOnPaste)
  quoteInput.addEventListener("compositionstart", quoteOnCompositionStart)
  quoteInput.addEventListener("compositionend", quoteOnCompositionEnd)
  quoteInput.addEventListener("scroll", quoteOnScroll, { passive: true })
  quoteInput.addEventListener("keyup", quoteOnSelectionChange)
  quoteInput.addEventListener("click", quoteOnSelectionChange)
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("selectionchange", quoteOnSelectionChange)
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", quoteOnResize)
  }
  quoteSyncMirror()
}

function quoteNormalizeRef(ref) {
  if (!ref || typeof ref !== "object") return null
  if (ref.kind === "focus") {
    const id = String(ref.id ?? "").trim()
    const title = quoteLineText(ref.title ?? ref.name ?? ref.label ?? "")
    const label = quoteFocusLabel(title)
    return { kind: "focus", id, title, label, display: t("quote.focusToken", [label]) }
  }
  if (ref.kind === "message") {
    const seqValue = ref.seq === null || ref.seq === undefined || ref.seq === "" ? Number.NaN : Number(ref.seq)
    const seq = Number.isFinite(seqValue) ? Math.trunc(seqValue) : null
    const rawRole = String(ref.role ?? "user").trim().toLowerCase()
    const role = /^[a-z][a-z-]{0,15}$/.test(rawRole) ? rawRole : "user"
    const text = String(ref.text ?? ref.label ?? "")
    const label = quoteMessageLabel(text)
    return { kind: "message", seq, role, text, label, display: t("quote.messageToken", [label]) }
  }
  return null
}

function quoteSameRef(token, ref) {
  if (!token || token.kind !== ref.kind) return false
  if (ref.kind === "focus") {
    if (ref.id !== "" && token.id) return token.id === ref.id
    return quoteTokenDisplay(token) === ref.display
  }
  if (ref.seq !== null && token.seq !== null && token.seq !== undefined) return Number(token.seq) === Number(ref.seq)
  return quoteTokenDisplay(token) === ref.display
}

function quoteClampSpan(range) {
  const value = quoteInput.value || ""
  const startRaw = range && typeof range === "object" && range.start !== undefined ? Number(range.start) : quoteInput.selectionStart ?? value.length
  const endRaw = range && typeof range === "object" && range.end !== undefined ? Number(range.end) : quoteInput.selectionEnd ?? startRaw
  const start = Number.isFinite(startRaw) ? Math.max(0, Math.min(value.length, Math.trunc(startRaw))) : 0
  const end = Number.isFinite(endRaw) ? Math.max(start, Math.min(value.length, Math.trunc(endRaw))) : start
  return quoteExpandRange(start, end)
}

function quoteClearQuery(span) {
  const value = quoteInput.value || ""
  if (span.end > span.start) {
    if (typeof quoteInput.setRangeText === "function") quoteInput.setRangeText("", span.start, span.end, "end")
    else quoteInput.value = `${value.slice(0, span.start)}${value.slice(span.end)}`
  }
  quoteSyncTokensFromInput()
  if (typeof quoteInput.setSelectionRange === "function") quoteInput.setSelectionRange(span.start, span.start)
  if (quoteHooks.autosize) quoteHooks.autosize()
  if (quoteHooks.updateComposer) quoteHooks.updateComposer()
  quoteSyncMirror()
}

function quoteDedupeExisting(normalized, span, explicit) {
  const existing = quoteTokens.find((token) => quoteSameRef(token, normalized))
  if (!existing) return false
  if (explicit) {
    quoteClearQuery(span)
    const kept = quoteTokens.find((token) => quoteSameRef(token, normalized)) ?? existing
    quoteFocusInput()
    if (typeof quoteInput.setSelectionRange === "function") quoteInput.setSelectionRange(kept.end, kept.end)
    quoteRaf(quoteSyncMirror)
    return true
  }
  quoteFocusInput()
  if (typeof quoteInput.setSelectionRange === "function") quoteInput.setSelectionRange(existing.end, existing.end)
  return true
}

export function insertQuoteRef(ref, range) {
  if (!quoteInput) return false
  const normalized = quoteNormalizeRef(ref)
  if (normalized === null) return false
  const explicit = Boolean(range && typeof range === "object")
  const span = quoteClampSpan(explicit ? range : null)
  if (quoteDedupeExisting(normalized, span, explicit)) return false
  const value = quoteInput.value || ""
  const before = value.slice(0, span.start)
  const after = value.slice(span.end)
  let insert = normalized.display
  if (before !== "" && !/\s$/u.test(before)) insert = ` ${insert}`
  if (after === "" || !/^\s/u.test(after)) insert = `${insert} `
  const tokenStart = span.start + insert.indexOf(normalized.display)
  const tokenEnd = tokenStart + normalized.display.length
  const delta = insert.length - (span.end - span.start)
  const mapped = []
  for (const token of quoteTokens) {
    if (token.end <= span.start) mapped.push(token)
    else if (token.start >= span.end) mapped.push({ ...token, start: token.start + delta, end: token.end + delta })
  }
  const token = { ...normalized, detail: true, start: tokenStart, end: tokenEnd }
  quoteCacheToken(token)
  quoteTokens = mapped.concat(token).sort((left, right) => left.start - right.start)
  if (typeof quoteInput.setRangeText === "function") quoteInput.setRangeText(insert, span.start, span.end, "end")
  else quoteInput.value = `${before}${insert}${after}`
  const caret = span.start + insert.length
  quoteLastValue = quoteInput.value
  quoteSyncMirror()
  if (quoteHooks.autosize) quoteHooks.autosize()
  if (quoteHooks.updateComposer) quoteHooks.updateComposer()
  quoteFocusInput()
  if (typeof quoteInput.setSelectionRange === "function") quoteInput.setSelectionRange(caret, caret)
  quoteRaf(quoteSyncMirror)
  return true
}

export function captureQuoteComposer() {
  return quoteTokens.map((token) => ({ ...token }))
}

export function restoreQuoteComposer(snapshot) {
  if (!quoteInput) return
  const value = quoteInput.value || ""
  const list = Array.isArray(snapshot) ? snapshot : []
  quoteTokens = quoteValidTokens(value, list.map((token) => ({ ...token })))
  for (const token of quoteTokens) quoteCacheToken(token)
  quoteLastValue = value
  quoteSyncMirror()
}

export function clearQuoteComposer() {
  quoteTokens = []
  quoteLastValue = quoteInput ? quoteInput.value || "" : ""
  quoteSyncMirror()
}

export function syncQuoteComposerFromValue() {
  if (!quoteInput) return
  const value = quoteInput.value || ""
  quoteTokens = parseQuoteDisplayTokens(value).map((parsed) => quoteFromParsed(value, parsed))
  quoteLastValue = value
  quoteSyncMirror()
}

export function quoteComposerTokens() {
  return quoteTokens.map((token) => ({ ...token }))
}

export function quoteComposerKey(ref) {
  return quoteRefKey(ref)
}
