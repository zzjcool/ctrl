const OPEN_CLASS = "is-open"
const CLOSING_CLASS = "is-closing"
const LEAVE_CLASS = "is-leaving"
const ENTER_CLASS = "is-entering"
const CLOSING_PAGE_CLASS = "is-preview-closing"
const REDUCED_QUERY = "(prefers-reduced-motion: reduce)"
const FAST_TOKEN = "--motion-fast"
const FAST_FALLBACK_MS = 120

function winOf(doc) {
  return (doc && doc.defaultView) || (typeof window === "undefined" ? null : window)
}

function hasClass(node, name) {
  const list = node && node.classList
  return Boolean(list && typeof list.contains === "function" && list.contains(name))
}

const closingPages = new WeakSet()

function markPageClosing(doc) {
  const page = doc && typeof doc.getElementById === "function" ? doc.getElementById("page") : null
  if (!page || !page.classList || typeof page.classList.add !== "function") return
  if (typeof page.classList.remove !== "function") return
  page.classList.add(CLOSING_PAGE_CLASS)
  if (!doc || typeof doc.addEventListener !== "function" || closingPages.has(page)) return
  closingPages.add(page)
  const clear = (event) => {
    if (event && event.target && event.target !== page) return
    if (event && event.propertyName && event.propertyName !== "grid-template-columns") return
    page.classList.remove(CLOSING_PAGE_CLASS)
    closingPages.delete(page)
    if (typeof doc.removeEventListener === "function") doc.removeEventListener("transitionend", clear, true)
  }
  doc.addEventListener("transitionend", clear, true)
}

function childList(body) {
  const kids = body && body.children
  if (!kids || typeof kids.length !== "number") return []
  return Array.from(kids)
}

function tokenMs(doc, name, fallback) {
  const win = winOf(doc)
  if (!win || typeof win.getComputedStyle !== "function" || !doc || !doc.documentElement) return fallback
  try {
    const style = win.getComputedStyle(doc.documentElement)
    const value = style && typeof style.getPropertyValue === "function" ? style.getPropertyValue(name) : ""
    const parsed = Number.parseFloat(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  } catch {
    return fallback
  }
}

export function previewReduced(doc) {
  const win = winOf(doc)
  if (!win || typeof win.matchMedia !== "function") return false
  try {
    const query = win.matchMedia(REDUCED_QUERY)
    return Boolean(query && query.matches === true)
  } catch {
    return false
  }
}

export function previewAnimated(doc) {
  const win = winOf(doc)
  if (!win || typeof win.getComputedStyle !== "function") return false
  return !previewReduced(doc)
}

export function previewCloseMs(doc) {
  if (previewReduced(doc)) return 0
  return tokenMs(doc, FAST_TOKEN, FAST_FALLBACK_MS)
}


export function previewReveal(panel, doc) {
  if (!panel || !panel.classList) return
  const list = panel.classList
  if (typeof list.remove === "function") list.remove(CLOSING_CLASS)
  const page = doc && typeof doc.getElementById === "function" ? doc.getElementById("page") : null
  if (page && page.classList && typeof page.classList.remove === "function") page.classList.remove(CLOSING_PAGE_CLASS)
  if (hasClass(panel, OPEN_CLASS)) return
  if (!previewReduced(doc)) {
    if (typeof panel.getBoundingClientRect === "function") panel.getBoundingClientRect()
    else void panel.offsetWidth
  }
  if (typeof list.add === "function") list.add(OPEN_CLASS)
}

export function previewConceal(panel, doc) {
  if (!panel || !panel.classList) return
  const list = panel.classList
  if (typeof list.add === "function") list.add(CLOSING_CLASS)
  if (typeof list.remove === "function") list.remove(OPEN_CLASS)
  markPageClosing(doc)
}

export function previewHideDone(panel, doc) {
  if (panel) {
    panel.hidden = true
    const list = panel.classList
    if (list && typeof list.remove === "function") {
      list.remove(CLOSING_CLASS)
      list.remove(OPEN_CLASS)
    }
  }
  const page = doc && typeof doc.getElementById === "function" ? doc.getElementById("page") : null
  if (page && page.classList && previewReduced(doc) && typeof page.classList.remove === "function") page.classList.remove(CLOSING_PAGE_CLASS)
  const body = doc && typeof doc.getElementById === "function" ? doc.getElementById("preview-panel-body") : null
  if (body && typeof body.replaceChildren === "function") body.replaceChildren()
}

export function previewContentBusy(body) {
  return childList(body).length > 0
}

export function previewLeaveContent(body, doc) {
  if (!previewAnimated(doc)) return 0
  const kids = childList(body)
  if (kids.length === 0) return 0
  if (body && typeof body.getBoundingClientRect === "function") body.getBoundingClientRect()
  for (const child of kids) {
    if (!child || !child.classList) continue
    if (typeof child.classList.remove === "function") child.classList.remove(ENTER_CLASS)
    if (typeof child.classList.add === "function") child.classList.add(LEAVE_CLASS)
  }
  return previewCloseMs(doc)
}

export function previewEnterContent(body, doc) {
  if (!previewAnimated(doc) || !body) return false
  const kids = childList(body)
  if (kids.length === 0 || typeof body.getBoundingClientRect !== "function") return false
  let marked = false
  for (const child of kids) {
    if (!child || !child.classList) continue
    if (typeof child.classList.remove === "function") child.classList.remove(LEAVE_CLASS)
    if (typeof child.classList.add === "function") child.classList.add(ENTER_CLASS)
    marked = true
  }
  if (!marked) return false
  body.getBoundingClientRect()
  for (const child of kids) {
    if (child && child.classList && typeof child.classList.remove === "function") child.classList.remove(ENTER_CLASS)
  }
  return true
}

export function previewDeadline(view, controller, timeoutMs) {
  let timer = null
  const deadline = new Promise((_resolve, reject) => {
    if (view && typeof view.setTimeout === "function") {
      timer = view.setTimeout(() => {
        if (controller && typeof controller.abort === "function") controller.abort()
        reject(new Error("preview deadline"))
      }, timeoutMs)
    }
  })
  const disarm = () => {
    if (timer !== null && view && typeof view.clearTimeout === "function") view.clearTimeout(timer)
  }
  return { deadline, disarm }
}

export function previewSleep(doc, ms) {
  const wait = Number(ms)
  if (!Number.isFinite(wait) || wait <= 0) return Promise.resolve()
  const win = winOf(doc)
  if (!win || typeof win.setTimeout !== "function") return Promise.resolve()
  return new Promise((resolve) => win.setTimeout(resolve, wait))
}
