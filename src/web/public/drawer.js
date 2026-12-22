import { createOverlay } from "./overlay.js"

export const SHEET_OPEN_CLASS = "sheet-open"
export const SHEET_HEAD_CLASS = "sheet-head"
export const SHEET_CLOSE_CLASS = "sheet-close"
export const SHEET_GRIP_CLASS = "sheet-grip"

const openSheets = new WeakMap()

function docOf(options) {
  if (options && options.doc) return options.doc
  return typeof document === "undefined" ? null : document
}

function openSet(doc) {
  if (!doc) return null
  let set = openSheets.get(doc)
  if (!set) {
    set = new Set()
    openSheets.set(doc, set)
  }
  return set
}

export function sheetOpen(doc) {
  const set = openSet(doc)
  return Boolean(set && set.size > 0)
}

export function setSheetOpen(doc, id, open) {
  const set = openSet(doc)
  if (!set) return false
  const key = String(id || "sheet")
  if (open) set.add(key)
  else set.delete(key)
  const body = doc.body
  const classes = body && body.classList
  if (classes && typeof classes.toggle === "function") classes.toggle(SHEET_OPEN_CLASS, set.size > 0)
  return set.size > 0
}

function addClass(node, name) {
  const list = node && node.classList
  if (!list || typeof list.add !== "function" || typeof list.contains !== "function") return false
  if (list.contains(name)) return false
  list.add(name)
  return true
}

export function prepareSheet(doc, surface, options = {}) {
  if (!surface) return null
  const owner = doc || surface.ownerDocument || docOf(options)
  addClass(surface, "sheet")
  const headSelector = options.head || ".sheet-head, .side-head, .preview-panel-head"
  const head = typeof surface.querySelector === "function" ? surface.querySelector(headSelector) : null
  if (head) addClass(head, SHEET_HEAD_CLASS)
  const closeSelector = options.close || ".sheet-close, .side-close, .preview-back"
  const close = typeof surface.querySelector === "function" ? surface.querySelector(closeSelector) : null
  if (close) addClass(close, SHEET_CLOSE_CLASS)
  let grip = typeof surface.querySelector === "function" ? surface.querySelector(`.${SHEET_GRIP_CLASS}`) : null
  if (!grip && owner && typeof owner.createElement === "function") {
    grip = owner.createElement("div")
    if (grip) {
      grip.className = SHEET_GRIP_CLASS
      if (typeof grip.setAttribute === "function") grip.setAttribute("aria-hidden", "true")
      const first = surface.firstElementChild || (surface.children && surface.children[0]) || null
      if (typeof surface.insertBefore === "function" && first) surface.insertBefore(grip, first)
      else if (typeof surface.appendChild === "function") surface.appendChild(grip)
    }
  }
  return { head, close, grip }
}

function scrimProxy(node) {
  if (!node || typeof node.addEventListener !== "function") return node
  return {
    node,
    get hidden() {
      return Boolean(node.hidden)
    },
    set hidden(_value) {},
    addEventListener: (...args) => node.addEventListener(...args),
    removeEventListener: (...args) => node.removeEventListener(...args),
  }
}

export function createSheetDrawer(options = {}) {
  const doc = docOf(options)
  const id = String(options.id || "sheet")
  let scrimCache
  const scrim = () => {
    if (scrimCache !== undefined) return scrimCache
    if (options.scrim === false) scrimCache = null
    else if (options.scrim === undefined) {
      scrimCache = scrimProxy(doc && typeof doc.getElementById === "function" ? doc.getElementById("panel-backdrop") : null)
    } else {
      const node = typeof options.scrim === "function" ? options.scrim(doc) : options.scrim
      scrimCache = scrimProxy(node)
    }
    return scrimCache
  }
  const overlay = createOverlay({
    ...options,
    scrim: options.scrim === false ? undefined : scrim,
    onClose: () => {
      setSheetOpen(doc, id, false)
      if (typeof options.onClose === "function") options.onClose()
    },
  })
  const handle = {
    open() {
      const wasOpen = overlay.isOpen()
      overlay.open()
      if (!wasOpen && overlay.isOpen()) setSheetOpen(doc, id, true)
      return handle
    },
    close() {
      return overlay.close()
    },
    isOpen() {
      return overlay.isOpen()
    },
    destroy() {
      const wasOpen = overlay.destroy()
      setSheetOpen(doc, id, false)
      return wasOpen
    },
  }
  return handle
}
