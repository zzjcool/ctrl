import { BREAKPOINTS } from "./layout.js"
import { railRowLabel } from "./rail-marks.js"
import { onLocaleChange } from "./i18n.js"

export const RAIL_OPEN_ATTR = "data-rail-open"
export const RAIL_KEY = "ctrl-rail"
export const RAIL_OPEN_VALUE = "open"
export const RAIL_MODE_QUERY = `(min-width: ${BREAKPOINTS.phone + 1}px)`
export const RAIL_OVERLAY_QUERY = "(min-width: 1024px) and (max-width: 1599px)"

export function railOpenOf(element) {
  return Boolean(element) && typeof element.getAttribute === "function" && element.getAttribute(RAIL_OPEN_ATTR) === "true"
}

function focusOf(element) {
  if (element && typeof element.focus === "function") element.focus()
}

function storeOf(win) {
  try {
    const store = win && win.localStorage
    if (!store) return null
    if (typeof store.getItem !== "function" || typeof store.setItem !== "function" || typeof store.removeItem !== "function") return null
    return store
  } catch {
    return null
  }
}

function readOpen(store) {
  if (store === null) return null
  try {
    return store.getItem(RAIL_KEY) === RAIL_OPEN_VALUE
  } catch {
    return null
  }
}

function wireRailOverlay(doc, win, page, aside, isOpen, setOpen) {
  const overlayMedia = win && typeof win.matchMedia === "function" ? win.matchMedia(RAIL_OVERLAY_QUERY) : null

  function layout() {
    if (overlayMedia === null || overlayMedia.matches !== true) return false
    const list = page ? page.classList : null
    if (!list || typeof list.contains !== "function") return false
    return list.contains("has-work") && list.contains("has-preview")
  }

  function active() {
    return isOpen() && layout()
  }

  function onOverlayKeydown(event) {
    if (!active()) return
    if (!event || event.key !== "Escape") return
    if (event.defaultPrevented === true) return
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
    setOpen(false, true)
    if (typeof event.preventDefault === "function") event.preventDefault()
  }

  function onClick(event) {
    if (!active()) return
    const target = event ? event.target : null
    const inside = aside !== null && target !== null && typeof aside.contains === "function" && aside.contains(target)
    if (inside) {
      const row = target && typeof target.closest === "function" ? target.closest("[data-work-open]") : null
      if (row !== null) setOpen(false, true)
      return
    }
    const interactive = target && typeof target.closest === "function" && target.closest("button, a, input, textarea, select, [tabindex='0'], [contenteditable]") !== null
    setOpen(false, !interactive)
  }

  function onWindowBlur() {
    if (!active()) return
    const current = doc.activeElement
    if (current && typeof current.tagName === "string" && current.tagName.toLowerCase() === "iframe") setOpen(false, false)
  }

  function onFocusIn(event) {
    if (!active()) return
    const target = event ? event.target : null
    if (!target || typeof target.tagName !== "string" || target.tagName.toLowerCase() !== "iframe") return
    if (aside !== null && typeof aside.contains === "function" && aside.contains(target)) return
    setOpen(false, false)
  }

  if (typeof doc.addEventListener === "function") {
    doc.addEventListener("keydown", onOverlayKeydown, true)
    doc.addEventListener("click", onClick, true)
    doc.addEventListener("focusin", onFocusIn)
  }
  if (win && typeof win.addEventListener === "function") win.addEventListener("blur", onWindowBlur)
}

export function mountSideRail(doc, win) {
  if (!doc || typeof doc.getElementById !== "function") return null
  const page = doc.getElementById("page")
  const expand = doc.getElementById("rail-expand")
  const collapse = doc.getElementById("rail-collapse")
  if (!page || !expand || !collapse) return null
  const root = doc.documentElement && typeof doc.documentElement.setAttribute === "function" ? doc.documentElement : page
  const rows = typeof doc.querySelectorAll === "function" ? Array.from(doc.querySelectorAll("[data-work-open]")) : []
  const aside = typeof doc.getElementById === "function" ? doc.getElementById("aside") : null
  const media = win && typeof win.matchMedia === "function" ? win.matchMedia(RAIL_MODE_QUERY) : null
  const store = storeOf(win)
  const stored = readOpen(store)
  let open = stored !== null ? stored : railOpenOf(root) || railOpenOf(page)
  function inRail() { return media === null || media.matches === true }

  function syncRows(labels) {
    for (const row of rows) {
      if (labels) {
        const label = railRowLabel(row)
        if (label) row.setAttribute("aria-label", label)
        continue
      }
      row.removeAttribute("aria-label")
    }
  }

  function paint(next) {
    const value = next ? "true" : "false"
    open = next === true
    if (typeof root.setAttribute === "function") root.setAttribute(RAIL_OPEN_ATTR, value)
    if (page !== root) page.setAttribute(RAIL_OPEN_ATTR, value)
    expand.setAttribute("aria-expanded", open ? "true" : "false")
    syncRows(!open && inRail())
    return open
  }

  function remember(next) {
    if (store === null) return
    try {
      if (next) store.setItem(RAIL_KEY, RAIL_OPEN_VALUE)
      else store.removeItem(RAIL_KEY)
    } catch {}
  }

  function setOpen(next, moveFocus, persist) {
    const applied = paint(next === true)
    if (persist !== false) remember(applied)
    if (moveFocus) focusOf(applied ? collapse : expand)
    return applied
  }

  function render() {
    return paint(open)
  }

  function onKeydown(event) {
    if (!event || event.key !== "Escape") return
    if (event.defaultPrevented === true) return
    if (!inRail() || !open) return
    setOpen(false, true)
    if (typeof event.preventDefault === "function") event.preventDefault()
  }

  expand.addEventListener("click", () => {
    setOpen(true, true)
  })
  collapse.addEventListener("click", () => {
    setOpen(false, true)
  })
  if (media && typeof media.addEventListener === "function") media.addEventListener("change", () => render())
  else if (media && typeof media.addListener === "function") media.addListener(() => render())
  wireRailOverlay(doc, win, page, aside, () => open, setOpen)
  if (typeof doc.addEventListener === "function") doc.addEventListener("keydown", onKeydown)
  paint(open)
  onLocaleChange(() => paint(open)); return {
    open: () => open,
    setOpen,
    render,
  }
}
