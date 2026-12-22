import { el } from "./web-utils.js"
import { insertQuoteRef } from "./quote-composer.js"
import { quotableMessageInfo, quoteLineText, makeFocusQuoteRef, makeMessageQuoteRef } from "./quote-model.js"

const QUOTE_PRESS_MS = 520

const QUOTE_MOVE_PX = 12

const QUOTE_CLICK_SUPPRESS_MS = 700

const QUOTE_INTERACTIVE = "a, button, input, textarea, select, summary, [contenteditable], [role='button']"

const QUOTE_CARD_EXCLUDE =
  ".focus-answer, .focus-card-answered, .focus-stage, .focus-stage-seg, .focus-jobs, .focus-workers, .focus-unread-ack, .focus-unread-jump, .focus-detail-open, .focus-agent-link, .focus-chain-toggle, .focus-blocked-name, .focus-more"

let quoteMenuNode = null

let quoteMenuItem = null

let quoteMenuOpened = false

let quoteMenuPayload = null

let quoteMenuReturn = null

let quotePress = null

let quoteSuppressUntil = 0

let quoteMenuWired = false

function quoteNow() {
  return typeof Date !== "undefined" && typeof Date.now === "function" ? Date.now() : 0
}

function quoteTimerHost() {
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") return window
  return typeof globalThis !== "undefined" ? globalThis : null
}

function quoteElementTarget(target) {
  if (!target) return null
  return typeof target.closest === "function" ? target : target.parentElement ?? null
}

function quoteFocusIdFromHash() {
  const hash = typeof location !== "undefined" ? String(location.hash || "") : ""
  const match = /^#\/focus\/([^/?#]+)/u.exec(hash)
  if (!match) return ""
  try {
    return decodeURIComponent(match[1] ?? "")
  } catch {
    return match[1] ?? ""
  }
}

function quoteTitleText(node) {
  return node && typeof node.textContent === "string" ? quoteLineText(node.textContent) : ""
}

function quoteMessageFallbackText(row, role) {
  if (!row || typeof row.querySelector !== "function") return ""
  if (role === "user") {
    const line = row.querySelector(".user-text")
    const text = line && typeof line.textContent === "string" ? line.textContent : ""
    return text.startsWith("›") ? text.slice(1).trimStart() : text.trim()
  }
  const body = row.querySelector(".row-body")
  return body && typeof body.textContent === "string" ? body.textContent.trim() : ""
}

function quoteResolveFocusCard(target) {
  const card = target.closest("li.focus-item[data-focus-id], li.focus-orphan-row[data-focus-id]")
  if (!card) return null
  if (card.classList && (card.classList.contains("is-skeleton") || card.classList.contains("notice-card"))) return null
  if (target.closest(QUOTE_INTERACTIVE)) return null
  if (target.closest(QUOTE_CARD_EXCLUDE)) return null
  const id = String(card.dataset.focusId || card.dataset.id || "").trim()
  if (id === "") return null
  const titleNode = card.querySelector(".focus-title") || card.querySelector(".focus-orphan-question")
  const title = quoteTitleText(titleNode) || id
  return makeFocusQuoteRef(id, title)
}

function quoteResolveNotice(target) {
  const open = target.closest(".notice-open[data-focus-id]")
  if (!open) return null
  const id = String(open.dataset.focusId || "").trim()
  if (id === "") return null
  const card = open.closest(".notice-card") || open
  const titleNode = card.querySelector ? card.querySelector(".notice-title") : null
  const title = quoteTitleText(titleNode) || quoteTitleText(open) || id
  return makeFocusQuoteRef(id, title)
}

function quoteResolveRoleLink(target) {
  const link = target.closest("a.role-focus-link")
  if (!link) return null
  const href = typeof link.getAttribute === "function" ? link.getAttribute("href") || "" : ""
  const match = /^#\/focus\/([^/?#]+)/u.exec(href)
  if (!match) return null
  let id = match[1] ?? ""
  try {
    id = decodeURIComponent(id)
  } catch {}
  const titleNode = link.querySelector ? link.querySelector(".role-focus-title") : null
  const title = quoteTitleText(titleNode) || quoteTitleText(link.querySelector ? link.querySelector(".role-focus-id") : null) || id
  return makeFocusQuoteRef(id, title)
}

function quoteResolveDetail(target) {
  const detail = target.closest("#focus-detail:not([hidden])")
  if (!detail) return null
  if (target.closest(QUOTE_INTERACTIVE)) return null
  if (target.closest(QUOTE_CARD_EXCLUDE)) return null
  const id = quoteFocusIdFromHash()
  if (id === "") return null
  const titleNode = detail.querySelector ? detail.querySelector("#focus-detail-title") : null
  const fallback = typeof document !== "undefined" ? document.getElementById("work-name") : null
  const title = quoteTitleText(titleNode) || quoteTitleText(fallback) || id
  return makeFocusQuoteRef(id, title)
}

function quoteResolveMessage(target) {
  const row = target.closest(".row[data-type='user_message'], .row[data-type='assistant_message']")
  if (!row) return null
  const imageLink = Boolean(target.closest(".user-image"))
  if (!imageLink && target.closest(QUOTE_INTERACTIVE)) return null
  if (target.closest(".user-file, .thinking, .tool")) return null
  const seq = Number(row.dataset.seq)
  if (!row.dataset.seq || !Number.isFinite(seq)) return null
  const role = row.dataset.type === "assistant_message" ? "assistant" : "user"
  const info = quotableMessageInfo(row)
  const text = info && info.seq !== null && Number(info.seq) === Math.trunc(seq) ? info.text : quoteMessageFallbackText(row, role)
  return makeMessageQuoteRef(seq, role, text)
}

export function resolveQuoteTarget(rawTarget) {
  const target = quoteElementTarget(rawTarget)
  if (!target) return null
  if (target.closest && target.closest(".quote-menu")) return null
  return (
    quoteResolveNotice(target) ||
    quoteResolveRoleLink(target) ||
    quoteResolveFocusCard(target) ||
    quoteResolveDetail(target) ||
    quoteResolveMessage(target)
  )
}

function quoteEnsureMenu() {
  if (quoteMenuNode) return quoteMenuNode
  if (typeof document === "undefined" || !document || typeof document.createElement !== "function") return null
  const host = document.body || document.documentElement
  if (!host || typeof host.appendChild !== "function") return null
  const menu = el("div", "quote-menu")
  menu.id = "quote-menu"
  menu.setAttribute("role", "menu")
  menu.setAttribute("aria-label", "引用")
  menu.hidden = true
  const item = el("button", "quote-menu-item")
  item.type = "button"
  item.setAttribute("role", "menuitem")
  item.tabIndex = -1
  item.dataset.action = "quote"
  item.addEventListener("click", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    quoteActivateMenu()
  })
  menu.appendChild(item)
  host.appendChild(menu)
  quoteMenuNode = menu
  quoteMenuItem = item
  return menu
}

function quotePositionMenu(menu, x, y) {
  const view = typeof window !== "undefined" ? window : null
  const doc = typeof document !== "undefined" ? document.documentElement : null
  const width = view && Number.isFinite(view.innerWidth) ? view.innerWidth : doc ? doc.clientWidth : 0
  const height = view && Number.isFinite(view.innerHeight) ? view.innerHeight : doc ? doc.clientHeight : 0
  const margin = 8
  if (menu.style) {
    menu.style.left = "0px"
    menu.style.top = "0px"
  }
  const rect = typeof menu.getBoundingClientRect === "function" ? menu.getBoundingClientRect() : { width: 0, height: 0 }
  let left = x
  let top = y
  if (rect.width > 0 && left + rect.width > width - margin) left = x - rect.width
  if (rect.height > 0 && top + rect.height > height - margin) top = y - rect.height
  if (left < margin) left = margin
  if (top < margin) top = margin
  if (rect.width > 0 && width > 0 && left + rect.width > width - margin) left = Math.max(margin, width - margin - rect.width)
  if (rect.height > 0 && height > 0 && top + rect.height > height - margin) top = Math.max(margin, height - margin - rect.height)
  if (menu.style) {
    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`
  }
}

function quoteOpenMenu(payload, x, y) {
  if (!payload) return
  const menu = quoteEnsureMenu()
  if (!menu || !quoteMenuItem) return
  quoteMenuPayload = payload
  quoteMenuReturn = typeof document !== "undefined" ? document.activeElement : null
  const label = payload.kind === "focus" ? "引用 Focus" : "引用消息"
  quoteMenuItem.textContent = label
  quoteMenuItem.setAttribute("aria-label", label)
  quoteMenuItem.dataset.kind = payload.kind
  menu.dataset.kind = payload.kind
  menu.hidden = false
  quoteMenuOpened = true
  quotePositionMenu(menu, x, y)
  if (typeof quoteMenuItem.focus === "function") {
    try {
      quoteMenuItem.focus({ preventScroll: true })
    } catch {
      quoteMenuItem.focus()
    }
  }
}

function quoteCloseMenu(options) {
  if (!quoteMenuOpened) return
  quoteMenuOpened = false
  quoteMenuPayload = null
  if (quoteMenuNode) quoteMenuNode.hidden = true
  const restore = Boolean(options && options.restore)
  const back = quoteMenuReturn
  quoteMenuReturn = null
  if (restore && back && typeof back.focus === "function" && back.isConnected !== false) {
    try {
      back.focus({ preventScroll: true })
    } catch {}
  }
}

function quoteCloseDrawerIfOpen() {
  if (typeof document === "undefined" || !document.body) return
  if (!document.body.classList || !document.body.classList.contains("panel-open")) return
  const close = document.getElementById("side-close")
  if (close && typeof close.click === "function") close.click()
}

function quoteActivateMenu() {
  const payload = quoteMenuPayload
  quoteCloseMenu({ restore: false })
  if (!payload) return
  insertQuoteRef(payload)
  quoteCloseDrawerIfOpen()
}

function quoteRectPoint(target) {
  const node = quoteElementTarget(target)
  if (node && typeof node.getBoundingClientRect === "function") {
    const rect = node.getBoundingClientRect()
    return { x: Math.round(rect.left + Math.min(24, rect.width / 2)), y: Math.round(rect.top + Math.min(24, rect.height / 2)) }
  }
  return { x: 16, y: 16 }
}

function quoteOpenFromTarget(payload, target, x, y) {
  const point = Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0) ? { x, y } : quoteRectPoint(target)
  quoteOpenMenu(payload, point.x, point.y)
}

function quoteOnContextMenu(event) {
  if (!event) return
  const target = quoteElementTarget(event.target)
  if (!target) return
  if (quoteMenuOpened && target.closest && target.closest(".quote-menu")) {
    if (typeof event.preventDefault === "function") event.preventDefault()
    return
  }
  if (quoteMenuOpened) quoteCloseMenu({ restore: false })
  const payload = resolveQuoteTarget(target)
  if (!payload) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (quotePress && quotePress.timer) {
    quoteCancelPress()
    quoteSuppressUntil = quoteNow() + QUOTE_CLICK_SUPPRESS_MS
  }
  quoteOpenFromTarget(payload, target, event.clientX, event.clientY)
}

function quoteOnGlobalKeyDown(event) {
  if (!event) return
  if (quoteMenuOpened) {
    if (event.key === "Escape") {
      if (typeof event.preventDefault === "function") event.preventDefault()
      if (typeof event.stopPropagation === "function") event.stopPropagation()
      quoteCloseMenu({ restore: true })
      return
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      if (typeof event.preventDefault === "function") event.preventDefault()
      if (quoteMenuItem && typeof quoteMenuItem.focus === "function") quoteMenuItem.focus()
      return
    }
    if (event.key === "Enter" || event.key === " ") {
      if (typeof event.preventDefault === "function") event.preventDefault()
      if (typeof event.stopPropagation === "function") event.stopPropagation()
      quoteActivateMenu()
      return
    }
    if (event.key === "Tab") quoteCloseMenu({ restore: false })
    return
  }
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
  const target = quoteElementTarget(event.target)
  if (!target) return
  const payload = resolveQuoteTarget(target)
  if (!payload) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  const point = quoteRectPoint(target)
  quoteOpenMenu(payload, point.x, point.y)
}

function quoteCancelPress() {
  if (!quotePress) return
  if (quotePress.timer) {
    const host = quoteTimerHost()
    if (host && typeof host.clearTimeout === "function") host.clearTimeout(quotePress.timer)
  }
  quotePress = null
}

function quoteOnPointerDown(event) {
  if (!event) return
  const target = quoteElementTarget(event.target)
  if (quoteMenuOpened) {
    if (target && target.closest && target.closest(".quote-menu")) {
      quoteSuppressUntil = 0
      return
    }
    quoteCloseMenu({ restore: false })
    return
  }
  if (event.pointerType === "mouse") return
  if (event.isPrimary === false) return
  if (typeof event.button === "number" && event.button !== 0) return
  if (!target) return
  const payload = resolveQuoteTarget(target)
  if (!payload) return
  quoteCancelPress()
  const host = quoteTimerHost()
  if (!host || typeof host.setTimeout !== "function") return
  const press = {
    pointerId: event.pointerId,
    x: Number.isFinite(event.clientX) ? event.clientX : 0,
    y: Number.isFinite(event.clientY) ? event.clientY : 0,
    payload,
    timer: 0,
    fired: false,
  }
  press.timer = host.setTimeout(() => {
    if (quotePress !== press) return
    press.timer = 0
    press.fired = true
    quoteSuppressUntil = quoteNow() + QUOTE_CLICK_SUPPRESS_MS
    if (typeof window !== "undefined" && typeof window.getSelection === "function") {
      const selection = window.getSelection()
      if (selection && typeof selection.removeAllRanges === "function") selection.removeAllRanges()
    }
    quoteOpenMenu(press.payload, press.x, press.y)
  }, QUOTE_PRESS_MS)
  quotePress = press
}

function quoteOnPointerMove(event) {
  if (!quotePress || !event) return
  if (quotePress.pointerId !== undefined && event.pointerId !== undefined && quotePress.pointerId !== event.pointerId) return
  const dx = Number(event.clientX) - quotePress.x
  const dy = Number(event.clientY) - quotePress.y
  if (Math.hypot(dx, dy) > QUOTE_MOVE_PX) quoteCancelPress()
}

function quoteOnPointerUp(event) {
  if (!quotePress) return
  if (quotePress.pointerId !== undefined && event && event.pointerId !== undefined && quotePress.pointerId !== event.pointerId) return
  const fired = quotePress.fired
  quoteCancelPress()
  if (fired) quoteSuppressUntil = quoteNow() + QUOTE_CLICK_SUPPRESS_MS
}

function quoteOnClickCapture(event) {
  if (quoteNow() > quoteSuppressUntil) return
  if (!event) return
  quoteSuppressUntil = 0
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
}

function quoteOnScrollAny() {
  if (quoteMenuOpened) quoteCloseMenu({ restore: false })
  if (quotePress) quoteCancelPress()
}

function quoteOnBlur() {
  quoteCancelPress()
  if (quoteMenuOpened) quoteCloseMenu({ restore: false })
}

export function wireQuoteMenu() {
  if (quoteMenuWired) return
  if (typeof document === "undefined" || !document || typeof document.addEventListener !== "function") return
  quoteMenuWired = true
  document.addEventListener("contextmenu", quoteOnContextMenu)
  document.addEventListener("keydown", quoteOnGlobalKeyDown, true)
  document.addEventListener("pointerdown", quoteOnPointerDown, true)
  document.addEventListener("pointermove", quoteOnPointerMove, true)
  document.addEventListener("pointerup", quoteOnPointerUp, true)
  document.addEventListener("pointercancel", quoteOnPointerUp, true)
  document.addEventListener("scroll", quoteOnScrollAny, true)
  document.addEventListener("click", quoteOnClickCapture, true)
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("blur", quoteOnBlur)
    window.addEventListener("resize", () => {
      if (quoteMenuOpened) quoteCloseMenu({ restore: false })
    })
  }
}

export function closeQuoteMenu() {
  quoteCloseMenu({ restore: false })
}

export function quoteMenuIsOpen() {
  return quoteMenuOpened
}
