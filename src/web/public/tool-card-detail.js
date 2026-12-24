import { iconMarkup } from "./icons.js"

const RESTORE_MS = 1200
let current = null

function documentOf() {
  return typeof document === "undefined" ? null : document
}

function str(value) {
  return value === null || value === undefined ? "" : String(value)
}

function trimmed(value) {
  return str(value).trim()
}

function makeNode(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function appendInto(parent, ...nodes) {
  if (!parent) return
  if (typeof parent.append === "function") {
    parent.append(...nodes)
    return
  }
  if (typeof parent.appendChild !== "function") return
  for (const node of nodes) parent.appendChild(node)
}

function readCard(card) {
  const data = card && typeof card === "object" ? card : {}
  const name = trimmed(data.nameEl && data.nameEl.textContent) || trimmed(data.name) || "tool"
  const stateWord = trimmed(data.stateEl && data.stateEl.textContent)
  const durationAttr =
    data.durEl && typeof data.durEl.getAttribute === "function" ? data.durEl.getAttribute("data-text") : ""
  const duration = trimmed(durationAttr) || trimmed(data.durEl && data.durEl.textContent)
  const meta = trimmed(data.metaEl && data.metaEl.textContent)
  const args = str(data.argsFullText)
  const output = str(data.outputFullText)
  const failed = Boolean(data.root && data.root.dataset && data.root.dataset.state === "fail")
  const previewName = trimmed(data.previewName) || trimmed(data.imageFile) || trimmed(data.previewFile)
  const previewPath = previewName
    ? trimmed(data.previewPath) || trimmed(data.previewSource) || trimmed(data.imageSource) || previewName
    : ""
  return { name, stateWord, duration, meta, args, output, failed, previewName, previewPath }
}

function buildHead(doc, name) {
  const head = makeNode(doc, "div", "tool-detail-head")
  const title = makeNode(doc, "span", "tool-detail-title", `${name} · 详情`)
  title.id = "tool-detail-title"
  if (typeof title.setAttribute === "function") title.setAttribute("id", "tool-detail-title")
  const close = makeNode(doc, "button", "tool-detail-close")
  close.type = "button"
  if (typeof close.setAttribute === "function") {
    close.setAttribute("type", "button")
    close.setAttribute("aria-label", "关闭详情")
  }
  close.innerHTML = iconMarkup("x")
  appendInto(head, title, close)
  return { head, close }
}

function appendBlock(doc, body, label, text) {
  const block = makeNode(doc, "div", "tool-detail-block")
  const labelEl = makeNode(doc, "span", "tool-detail-label", label)
  const pre = makeNode(doc, "pre", "tool-detail-pre", text)
  appendInto(block, labelEl, pre)
  appendInto(body, block)
  return block
}

function buildBody(doc, info) {
  const body = makeNode(doc, "div", "tool-detail-body")
  const meta = makeNode(doc, "div", "tool-detail-meta")
  for (const item of [info.name, info.stateWord, info.duration, info.meta]) {
    if (item !== "") appendInto(meta, makeNode(doc, "span", "", item))
  }
  appendInto(body, meta)
  appendBlock(doc, body, "参数", info.args.trim() === "" ? "（无参数）" : info.args)
  const outputLabel = info.failed ? "错误" : "输出"
  appendBlock(doc, body, outputLabel, info.output.trim() === "" ? "（无输出）" : info.output)
  if (info.previewName !== "") appendBlock(doc, body, "预览文件", info.previewPath)
  return body
}

function buildContent(doc, card) {
  const info = readCard(card)
  const overlay = makeNode(doc, "div", "tool-detail-overlay")
  const dialog = makeNode(doc, "div", "tool-detail-dialog")
  if (typeof dialog.setAttribute === "function") {
    dialog.setAttribute("role", "dialog")
    dialog.setAttribute("aria-modal", "true")
    dialog.setAttribute("aria-labelledby", "tool-detail-title")
    dialog.setAttribute("tabindex", "-1")
  }
  const head = buildHead(doc, info.name)
  const body = buildBody(doc, info)
  const actions = makeNode(doc, "div", "tool-detail-actions")
  const copyArgs = makeNode(doc, "button", "tool-detail-action", "复制参数")
  const copyOutput = makeNode(doc, "button", "tool-detail-action tool-detail-action-primary", "复制输出")
  for (const button of [copyArgs, copyOutput]) {
    button.type = "button"
    if (typeof button.setAttribute === "function") button.setAttribute("type", "button")
  }
  appendInto(actions, copyArgs, copyOutput)
  appendInto(dialog, head.head, body, actions)
  appendInto(overlay, dialog)
  return {
    overlay,
    dialog,
    close: head.close,
    copyArgs,
    copyOutput,
    argsCopy: info.args,
    outputCopy: info.output,
  }
}

function clipboardOf() {
  if (typeof navigator !== "undefined" && navigator && navigator.clipboard) return navigator.clipboard
  if (typeof window !== "undefined" && window && window.navigator && window.navigator.clipboard) {
    return window.navigator.clipboard
  }
  return null
}

function clearTimerEntry(entry) {
  if (!entry || entry.id === null || entry.id === undefined) return
  if (entry.win && typeof entry.win.clearTimeout === "function") entry.win.clearTimeout(entry.id)
}

function scheduleRestore(session, button, label) {
  const previous = session.timers.get(button)
  if (previous) clearTimerEntry(previous)
  const win = typeof window === "undefined" ? null : window
  if (!win || typeof win.setTimeout !== "function") {
    session.timers.delete(button)
    return
  }
  const entry = { id: null, win }
  session.timers.set(button, entry)
  entry.id = win.setTimeout(() => {
    if (session.timers.get(button) !== entry) return
    session.timers.delete(button)
    button.textContent = label
  }, RESTORE_MS)
}

function markCopied(session, button, label) {
  if (!session.open) return
  button.textContent = "已复制"
  scheduleRestore(session, button, label)
}

function copyValue(session, button, label, value) {
  const clipboard = clipboardOf()
  if (!clipboard || typeof clipboard.writeText !== "function") return
  let result
  try {
    result = clipboard.writeText(String(value))
  } catch {
    return
  }
  const done = () => markCopied(session, button, label)
  if (result && typeof result.then === "function") result.then(done, () => {})
  else done()
}

function attrOf(node, name) {
  return node && typeof node.getAttribute === "function" ? node.getAttribute(name) : null
}

function isHidden(node) {
  if (!node) return true
  if (node.hidden === true) return true
  if (attrOf(node, "hidden") !== null) return true
  if (attrOf(node, "aria-hidden") === "true") return true
  const inline = node.style
  return Boolean(inline && (inline.display === "none" || inline.visibility === "hidden"))
}

function isFocusable(node) {
  if (!node || typeof node.focus !== "function") return false
  if (node.disabled === true || attrOf(node, "disabled") !== null) return false
  if (isHidden(node)) return false
  const tag = String(node.tagName || "").toUpperCase()
  const tabAttr = attrOf(node, "tabindex")
  if (tabAttr !== null && Number(tabAttr) < 0) return false
  if (tag === "INPUT" && String(node.type || "").toLowerCase() === "hidden") return false
  if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true
  if (attrOf(node, "href") !== null) return true
  return tabAttr !== null
}

function childrenOf(node) {
  if (!node) return []
  if (node.children) return Array.from(node.children)
  if (node.childNodes) return Array.from(node.childNodes)
  return []
}

function collectFocusable(root) {
  const found = []
  const visit = (node) => {
    if (!node || isHidden(node)) return
    if (isFocusable(node)) found.push(node)
    for (const child of childrenOf(node)) visit(child)
  }
  visit(root)
  return found
}

function handleKeydown(session, event) {
  if (!event || typeof event.key !== "string") return
  if (event.key === "Escape") {
    if (typeof event.preventDefault === "function") event.preventDefault()
    closeToolDetail()
    return
  }
  if (event.key !== "Tab") return
  const items = collectFocusable(session.dialog)
  if (items.length === 0) {
    if (typeof event.preventDefault === "function") event.preventDefault()
    if (session.dialog && typeof session.dialog.focus === "function") session.dialog.focus()
    return
  }
  const activeEl = session.doc ? session.doc.activeElement : null
  const index = items.indexOf(activeEl)
  if (event.shiftKey) {
    if (index <= 0) {
      if (typeof event.preventDefault === "function") event.preventDefault()
      items[items.length - 1].focus()
    }
    return
  }
  if (index === -1 || index === items.length - 1) {
    if (typeof event.preventDefault === "function") event.preventDefault()
    items[0].focus()
  }
}

function detach(node) {
  if (!node) return
  if (typeof node.remove === "function") {
    node.remove()
    return
  }
  const parent = node.parentNode || node.parentElement
  if (parent && typeof parent.removeChild === "function") parent.removeChild(node)
}

export function openToolDetail(card, trigger) {
  const doc = documentOf()
  if (!doc || !doc.body || typeof doc.createElement !== "function") return null
  if (current) closeToolDetail()
  const built = buildContent(doc, card)
  const session = {
    doc,
    overlay: built.overlay,
    dialog: built.dialog,
    trigger: trigger || doc.activeElement || null,
    timers: new Map(),
    open: true,
    onKeydown: null,
  }
  const onOverlayClick = (event) => {
    if (!event || event.target === built.overlay) closeToolDetail()
  }
  const onCloseClick = () => closeToolDetail()
  if (typeof built.overlay.addEventListener === "function") {
    built.overlay.addEventListener("click", onOverlayClick)
  }
  if (typeof built.close.addEventListener === "function") {
    built.close.addEventListener("click", onCloseClick)
  }
  if (typeof built.copyArgs.addEventListener === "function") {
    const argsLabel = "复制参数"
    built.copyArgs.addEventListener("click", () => copyValue(session, built.copyArgs, argsLabel, built.argsCopy))
  }
  if (typeof built.copyOutput.addEventListener === "function") {
    const outputLabel = "复制输出"
    built.copyOutput.addEventListener("click", () => copyValue(session, built.copyOutput, outputLabel, built.outputCopy))
  }
  session.onKeydown = (event) => handleKeydown(session, event)
  if (typeof doc.addEventListener === "function") doc.addEventListener("keydown", session.onKeydown, true)
  appendInto(doc.body, built.overlay)
  current = session
  if (typeof built.close.focus === "function") built.close.focus()
  else if (typeof built.dialog.focus === "function") built.dialog.focus()
  return built.dialog
}

export function closeToolDetail() {
  const session = current
  if (!session) return
  current = null
  session.open = false
  for (const entry of session.timers.values()) clearTimerEntry(entry)
  session.timers.clear()
  if (session.doc && typeof session.doc.removeEventListener === "function") {
    session.doc.removeEventListener("keydown", session.onKeydown, true)
  }
  detach(session.overlay)
  const target = session.trigger
  if (target && typeof target.focus === "function" && target.isConnected !== false) {
    try {
      target.focus({ preventScroll: true })
    } catch {
      target.focus()
    }
  }
}

export function isToolDetailOpen() {
  return current !== null
}
