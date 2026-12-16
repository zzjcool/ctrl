import { BREAKPOINTS } from "./layout.js"

export const RAIL_OPEN_ATTR = "data-rail-open"
export const RAIL_MODE_QUERY = `(min-width: ${BREAKPOINTS.phone + 1}px) and (max-width: ${BREAKPOINTS.mid}px)`

export function railOpenOf(element) {
  return Boolean(element) && typeof element.getAttribute === "function" && element.getAttribute(RAIL_OPEN_ATTR) === "true"
}

function focusOf(element) {
  if (element && typeof element.focus === "function") element.focus()
}

export function mountSideRail(doc, win) {
  if (!doc || typeof doc.getElementById !== "function") return null
  const page = doc.getElementById("page")
  const expand = doc.getElementById("rail-expand")
  const collapse = doc.getElementById("rail-collapse")
  if (!page || !expand || !collapse) return null
  const rows = typeof doc.querySelectorAll === "function" ? Array.from(doc.querySelectorAll("[data-work-open]")) : []
  const media = win && typeof win.matchMedia === "function" ? win.matchMedia(RAIL_MODE_QUERY) : null

  function compact() {
    return media !== null && media.matches === true
  }

  function syncRows(labels) {
    for (const row of rows) {
      if (labels) {
        const label = row.getAttribute("title")
        if (label) row.setAttribute("aria-label", label)
        continue
      }
      row.removeAttribute("aria-label")
    }
  }

  function paint(open) {
    page.setAttribute(RAIL_OPEN_ATTR, open ? "true" : "false")
    expand.setAttribute("aria-expanded", open ? "true" : "false")
    syncRows(compact() && !open)
    return open
  }

  function render() {
    return paint(compact() && railOpenOf(page))
  }

  function setOpen(open, moveFocus) {
    const next = paint(open === true && compact())
    if (moveFocus) focusOf(next ? collapse : expand)
    return next
  }

  function onKeydown(event) {
    if (!event || event.key !== "Escape") return
    if (event.defaultPrevented === true) return
    if (!compact() || !railOpenOf(page)) return
    setOpen(false, true)
    if (typeof event.preventDefault === "function") event.preventDefault()
  }

  expand.addEventListener("click", () => {
    setOpen(true, true)
  })
  collapse.addEventListener("click", () => {
    setOpen(false, true)
  })
  if (media && typeof media.addEventListener === "function") media.addEventListener("change", () => setOpen(false, false))
  else if (media && typeof media.addListener === "function") media.addListener(() => setOpen(false, false))
  if (typeof doc.addEventListener === "function") doc.addEventListener("keydown", onKeydown)
  render()
  return {
    open: () => railOpenOf(page),
    setOpen,
    render,
  }
}
