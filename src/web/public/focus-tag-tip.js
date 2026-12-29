import { focusTagTipCopy } from "./focus-tag.js"

const TAG_TIP_ID = "focus-card-tag-tip"
const TAG_HOVER_DELAY_MS = 120
const TAG_LONGPRESS_MS = 480
const TAG_CLICK_SUPPRESS_MS = 900
const FOCUS_CLICK_GUARD_MS = 400
const VIEW_MARGIN_PX = 8
const TIP_GAP_PX = 8

let wired = false
let tagTip = null
let tagTitleNode = null
let tagDescNode = null
let tagActive = null
let tagPending = null
let tagShowTimer = null
let tagLongPress = null
let tagSuppressClickUntil = 0
let lastPointerDownAt = -Infinity

function doc() { return typeof document === "undefined" ? null : document }
function view() { return typeof window === "undefined" ? null : window }
function timerHost() { const win = view(); return win && typeof win.setTimeout === "function" ? win : typeof globalThis !== "undefined" ? globalThis : null }
function armTimeout(fn, ms) {
  const host = timerHost()
  return host && typeof host.setTimeout === "function" ? host.setTimeout(fn, ms) : null
}
function disarmTimeout(id) {
  if (id === null || id === undefined) return
  const host = timerHost()
  if (host && typeof host.clearTimeout === "function") host.clearTimeout(id)
  else if (typeof clearTimeout === "function") clearTimeout(id)
}
function monotonicNow() { return typeof performance !== "undefined" && performance && typeof performance.now === "function" ? performance.now() : Date.now() }
function isHoverDevice() {
  const win = view()
  if (!win || typeof win.matchMedia !== "function") return true
  try {
    const hoverNone = win.matchMedia("(hover: none)")
    if (!hoverNone || hoverNone.matches !== true) return true
    const coarse = win.matchMedia("(pointer: coarse)")
    if (coarse && coarse.matches === true) return false
    const nav = typeof navigator !== "undefined" ? navigator : null
    if (nav && typeof nav.maxTouchPoints === "number" && nav.maxTouchPoints > 0) return false
    const ua = nav && typeof nav.userAgent === "string" ? nav.userAgent : ""
    if (ua.includes("HeadlessChrome")) return true
  } catch {}
  return false
}
function quoteMenuOpen() {
  const d = doc()
  if (!d || typeof d.getElementById !== "function") return false
  const menu = d.getElementById("quote-menu")
  if (!menu) return false
  if (menu.hidden === true) return false
  if (typeof menu.hasAttribute === "function" && menu.hasAttribute("hidden")) return false
  if (menu.parentElement === null || menu.parentElement === undefined) return false
  if (typeof menu.isConnected === "boolean" && menu.isConnected === false) return false
  return true
}
function elementOf(target) {
  if (!target) return null
  if (typeof target.closest === "function" || (target.classList && typeof target.classList.contains === "function")) return target
  return target.parentElement ?? null
}
function closestTag(target) {
  let node = elementOf(target)
  while (node) {
    if (node.dataset && typeof node.dataset.tagKind === "string" && node.dataset.tagKind !== "") return node
    node = node.parentElement || null
  }
  return null
}
function containsNode(root, node) {
  let current = node
  while (current) { if (current === root) return true; current = current.parentElement || null }
  return false
}
function setDescribedOn(node, id, on) {
  if (!node) return
  if (on) { if (typeof node.setAttribute === "function") node.setAttribute("aria-describedby", id); return }
  if (typeof node.getAttribute === "function" && node.getAttribute("aria-describedby") === id && typeof node.removeAttribute === "function") node.removeAttribute("aria-describedby")
}
function addDescribed(list, node, id) {
  if (!node) return
  setDescribedOn(node, id, true)
  list.push({ node, id })
}
function clearDescribed(list) {
  if (!Array.isArray(list)) return
  for (const entry of list) setDescribedOn(entry.node, entry.id, false)
}
function ensureTagTip(d) {
  if (!d || typeof d.createElement !== "function") return null
  if (tagTip === null) {
    const existing = typeof d.getElementById === "function" ? d.getElementById(TAG_TIP_ID) : null
    tagTip = existing || d.createElement("div")
    tagTip.id = TAG_TIP_ID
    tagTip.className = "focus-tag-tip"
    if (typeof tagTip.setAttribute === "function") {
      tagTip.setAttribute("role", "tooltip")
      tagTip.setAttribute("id", TAG_TIP_ID)
    }
    tagTip.hidden = true
    const title = d.createElement("span")
    title.className = "focus-tag-tip-title"
    const desc = d.createElement("span")
    desc.className = "focus-tag-tip-desc"
    if (typeof tagTip.replaceChildren === "function") tagTip.replaceChildren(title, desc)
    else {
      if (typeof tagTip.appendChild === "function") tagTip.appendChild(title)
      if (typeof tagTip.appendChild === "function") tagTip.appendChild(desc)
    }
    tagTitleNode = title
    tagDescNode = desc
  }
  const host = d.body || d.documentElement || null
  if (host && typeof host.appendChild === "function" && !containsNode(host, tagTip)) host.appendChild(tagTip)
  return tagTip
}
function positionTipAt(node, anchor) {
  if (!node || !anchor || typeof anchor.getBoundingClientRect !== "function" || typeof node.getBoundingClientRect !== "function") return
  const rect = anchor.getBoundingClientRect()
  const tipRect = node.getBoundingClientRect()
  const tipWidth = node.offsetWidth > 0 ? node.offsetWidth : tipRect.width
  const tipHeight = node.offsetHeight > 0 ? node.offsetHeight : tipRect.height
  const win = view()
  const root = doc() && doc().documentElement ? doc().documentElement : null
  const viewWidth = win && Number.isFinite(win.innerWidth) && win.innerWidth > 0 ? win.innerWidth : root ? root.clientWidth : 0
  const viewHeight = win && Number.isFinite(win.innerHeight) && win.innerHeight > 0 ? win.innerHeight : root ? root.clientHeight : 0
  let top = rect.top - tipHeight - TIP_GAP_PX
  if (top < VIEW_MARGIN_PX) top = rect.bottom + TIP_GAP_PX
  const maxTop = Math.max(VIEW_MARGIN_PX, viewHeight - VIEW_MARGIN_PX - tipHeight)
  if (top > maxTop) top = maxTop
  let left = rect.left + (rect.width - tipWidth) / 2
  const maxLeft = Math.max(VIEW_MARGIN_PX, viewWidth - VIEW_MARGIN_PX - tipWidth)
  if (left > maxLeft) left = maxLeft
  if (left < VIEW_MARGIN_PX) left = VIEW_MARGIN_PX
  if (node.style) {
    node.style.left = `${Math.round(left)}px`
    node.style.top = `${Math.round(top)}px`
  }
}
function cancelTagShowTimer() {
  if (tagShowTimer === null) return
  disarmTimeout(tagShowTimer)
  tagShowTimer = null
}
function clearTagLongPress() {
  if (tagLongPress === null) return
  if (tagLongPress.timer !== null) disarmTimeout(tagLongPress.timer)
  tagLongPress = null
}
function hideTagTipDom() {
  if (tagTip === null) return
  tagTip.hidden = true
  if (tagTitleNode !== null) tagTitleNode.textContent = ""
  if (tagDescNode !== null) tagDescNode.textContent = ""
}
function closeFocusTagTip() {
  cancelTagShowTimer()
  tagPending = null
  clearTagLongPress()
  if (tagActive !== null) {
    clearDescribed(tagActive.described)
    tagActive = null
  }
  hideTagTipDom()
}
function setTagTipText(node, title, desc) {
  if (!node) return
  if (tagTitleNode === null && node.children && node.children.length > 0) tagTitleNode = node.children[0]
  if (tagDescNode === null && node.children && node.children.length > 1) tagDescNode = node.children[1]
  if (tagTitleNode !== null) tagTitleNode.textContent = title
  if (tagDescNode !== null) tagDescNode.textContent = desc
}
function notifyPeers() {
  const d = doc()
  const win = view()
  const EventCtor = win && win.CustomEvent
  if (d && EventCtor && typeof d.dispatchEvent === "function") d.dispatchEvent(new EventCtor("focus-tag-tip-open"))
}
function showTagTip(anchor, mode) {
  if (!anchor || anchor.isConnected === false || quoteMenuOpen()) {
    closeFocusTagTip()
    return
  }
  const copy = focusTagTipCopy(anchor)
  if (copy === null || (copy.title === "" && copy.desc === "")) {
    closeFocusTagTip()
    return
  }
  const d = doc()
  const node = ensureTagTip(d)
  if (!d || !node) return
  notifyPeers()
  cancelTagShowTimer()
  tagPending = null
  clearTagLongPress()
  if (tagActive !== null && tagActive.anchor !== anchor) clearDescribed(tagActive.described)
  setTagTipText(node, copy.title, copy.desc)
  node.hidden = false
  const described = []
  addDescribed(described, anchor, TAG_TIP_ID)
  tagActive = { anchor, mode, tip: node, described }
  positionTipAt(node, anchor)
}
function scheduleTagTip(anchor) {
  cancelTagShowTimer()
  tagPending = { anchor }
  tagShowTimer = armTimeout(() => {
    tagShowTimer = null
    const pending = tagPending
    tagPending = null
    if (pending === null || !isHoverDevice() || quoteMenuOpen()) return
    if (pending.anchor.isConnected === false) return
    showTagTip(pending.anchor, "hover")
  }, TAG_HOVER_DELAY_MS)
}
function toggleTagTip(anchor) {
  if (tagActive !== null && tagActive.anchor === anchor && tagActive.mode === "pin") {
    closeFocusTagTip()
    return
  }
  showTagTip(anchor, "pin")
}
function startTagLongPress(anchor, event) {
  clearTagLongPress()
  const hold = {
    anchor,
    pointerId: event && event.pointerId !== undefined ? event.pointerId : null,
    x: Number(event && event.clientX) || 0,
    y: Number(event && event.clientY) || 0,
    timer: null,
  }
  hold.timer = armTimeout(() => {
    hold.timer = null
    if (tagLongPress !== hold) return
    if (anchor.isConnected === false) return
    tagSuppressClickUntil = monotonicNow() + TAG_CLICK_SUPPRESS_MS
    showTagTip(anchor, "pin")
  }, TAG_LONGPRESS_MS)
  tagLongPress = hold
}
function onTagPointerMove(event) {
  if (tagLongPress === null) return
  if (event && tagLongPress.pointerId !== null && event.pointerId !== undefined && event.pointerId !== tagLongPress.pointerId) return
  const dx = (Number(event && event.clientX) || 0) - tagLongPress.x
  const dy = (Number(event && event.clientY) || 0) - tagLongPress.y
  if (Math.abs(dx) > 8 || Math.abs(dy) > 8) clearTagLongPress()
}
function onTagPointerUp(event) {
  if (tagLongPress === null) return
  if (event && tagLongPress.pointerId !== null && event.pointerId !== undefined && event.pointerId !== tagLongPress.pointerId) return
  clearTagLongPress()
}
function onPointerOver(event) {
  const target = elementOf(event ? event.target : null)
  if (!target) return
  const tag = closestTag(target)
  if (!event || event.pointerType === "touch" || !isHoverDevice()) {
    if (tag !== null && tagPending !== null) {
      cancelTagShowTimer()
      tagPending = null
    }
    return
  }
  if (quoteMenuOpen()) {
    closeFocusTagTip()
    return
  }
  if (tag !== null) {
    if (tagActive !== null && tagActive.anchor === tag) return
    if (tagPending !== null && tagPending.anchor === tag && tagShowTimer !== null) return
    scheduleTagTip(tag)
    return
  }
  if (tagPending !== null) {
    cancelTagShowTimer()
    tagPending = null
  }
  if (tagActive !== null && tagActive.mode === "hover") closeFocusTagTip()
  const trigger = typeof target.closest === "function" ? target.closest(".focus-title, .focus-text") : null
  if (trigger !== null && tagActive !== null) closeFocusTagTip()
}
function onPointerMove(event) {
  if (!event || event.pointerType === "touch" || !isHoverDevice()) return
  const target = elementOf(event.target)
  if (!target) return
  if (quoteMenuOpen()) {
    closeFocusTagTip()
    return
  }
  const tag = closestTag(target)
  if (tag !== null) {
    if (tagActive !== null && tagActive.anchor === tag) return
    if (tagPending !== null && tagPending.anchor === tag && tagShowTimer !== null) return
    scheduleTagTip(tag)
    return
  }
  if (tagPending !== null) {
    cancelTagShowTimer()
    tagPending = null
  }
  if (tagActive !== null && tagActive.mode === "hover") closeFocusTagTip()
  const trigger = typeof target.closest === "function" ? target.closest(".focus-title, .focus-text") : null
  if (trigger !== null && tagActive !== null) closeFocusTagTip()
}
function onPointerOut(event) {
  if (!event) return
  const target = elementOf(event.target)
  if (!target) return
  const tag = closestTag(target)
  if (tag === null) return
  const related = elementOf(event.relatedTarget)
  if (related && (related === tag || containsNode(tag, related))) return
  if (tagPending !== null && tagPending.anchor === tag) {
    cancelTagShowTimer()
    tagPending = null
  }
  if (tagActive !== null && tagActive.anchor === tag && tagActive.mode === "hover") closeFocusTagTip()
}
function onPointerDown(event) {
  lastPointerDownAt = monotonicNow()
  const target = elementOf(event ? event.target : null)
  const tag = target ? closestTag(target) : null
  clearTagLongPress()
  if (tag !== null) {
    if (event && event.pointerType === "touch") startTagLongPress(tag, event)
    return
  }
  tagSuppressClickUntil = 0
  if (tagActive !== null || tagPending !== null) closeFocusTagTip()
}
function onDocumentClick(event) {
  const target = elementOf(event ? event.target : null)
  const tag = target ? closestTag(target) : null
  if (tag === null) {
    clearTagLongPress()
    if (tagActive !== null || tagPending !== null) closeFocusTagTip()
    return
  }
  clearTagLongPress()
  if (monotonicNow() < tagSuppressClickUntil) {
    tagSuppressClickUntil = 0
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    if (event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
    return
  }
  const isStateChip = tag.classList && typeof tag.classList.contains === "function" && tag.classList.contains("focus-state") && !tag.classList.contains("focus-detail-badge")
  if (isStateChip) {
    closeFocusTagTip()
    return
  }
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  if (event && typeof event.stopPropagation === "function") event.stopPropagation()
  if (event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
  toggleTagTip(tag)
}
function onContextMenu(event) {
  const target = elementOf(event ? event.target : null)
  const tag = target ? closestTag(target) : null
  if (tag !== null) {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    if (event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
    return
  }
  if (tagActive !== null || tagPending !== null) closeFocusTagTip()
}
function onKeyDown(event) {
  if (!event) return
  if (event.key === "Escape" || event.keyCode === 27) {
    if (tagActive !== null || tagPending !== null || tagLongPress !== null) {
      if (typeof event.preventDefault === "function") event.preventDefault()
      if (typeof event.stopPropagation === "function") event.stopPropagation()
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
      closeFocusTagTip()
    }
    return
  }
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
    closeFocusTagTip()
    return
  }
  if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return
  const target = elementOf(event.target)
  if (!target) return
  const tag = closestTag(target)
  if (tag === null) return
  const isStateChip = tag.classList && typeof tag.classList.contains === "function" && tag.classList.contains("focus-state") && !tag.classList.contains("focus-detail-badge")
  if (isStateChip) {
    closeFocusTagTip()
    return
  }
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
  toggleTagTip(tag)
}
function onFocusIn(event) {
  const target = event ? event.target : null
  if (!target) return
  const tag = closestTag(target)
  if (tag !== null) {
    if (monotonicNow() - lastPointerDownAt < FOCUS_CLICK_GUARD_MS) return
    if (quoteMenuOpen()) {
      closeFocusTagTip()
      return
    }
    if (tagActive !== null && tagActive.anchor === tag && tagActive.mode === "focus") return
    showTagTip(tag, "focus")
    return
  }
  const trigger = typeof target.closest === "function" ? target.closest(".focus-title, .focus-text") : null
  if (trigger !== null && tagActive !== null) closeFocusTagTip()
}
function onFocusOut(event) {
  if (tagActive === null) return
  const target = event ? elementOf(event.target) : null
  const related = elementOf(event ? event.relatedTarget : null)
  const anchor = tagActive.anchor
  const inside = target === anchor || (target !== null && containsNode(anchor, target))
  if (!inside) return
  const relatedInAnchor = related !== null && (related === anchor || containsNode(anchor, related))
  if (!relatedInAnchor) closeFocusTagTip()
}
function installFocusTagTips() {
  const d = doc()
  if (!d || typeof d.addEventListener !== "function") return false
  if (wired) return true
  wired = true
  d.addEventListener("pointerover", onPointerOver)
  d.addEventListener("pointermove", onPointerMove)
  d.addEventListener("pointermove", onTagPointerMove, true)
  d.addEventListener("pointerup", onTagPointerUp, true)
  d.addEventListener("pointercancel", onTagPointerUp, true)
  d.addEventListener("pointerout", onPointerOut)
  d.addEventListener("pointerdown", onPointerDown, true)
  d.addEventListener("click", onDocumentClick, true)
  d.addEventListener("contextmenu", onContextMenu, true)
  const win = view()
  if (win && typeof win.addEventListener === "function") win.addEventListener("keydown", onKeyDown, true)
  else d.addEventListener("keydown", onKeyDown, true)
  d.addEventListener("focusin", onFocusIn)
  d.addEventListener("focusout", onFocusOut)
  d.addEventListener("scroll", closeFocusTagTip, true)
  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("scroll", closeFocusTagTip, true)
    win.addEventListener("resize", closeFocusTagTip, true)
    win.addEventListener("blur", closeFocusTagTip)
    win.addEventListener("popstate", closeFocusTagTip)
    win.addEventListener("hashchange", closeFocusTagTip)
  }
  return true
}

export { installFocusTagTips, closeFocusTagTip }
