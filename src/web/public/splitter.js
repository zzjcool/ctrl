const PHONE_QUERY = "(max-width: 919px)"
const SHEET_QUERY = "(max-width: 900px)"
const WIDE_QUERY = "(min-width: 1720px)"
const HANDLE_SELECTOR = ".splitter"
const HANDLE_ATTR = "data-splitter"
const KINDS = ["rail", "work", "pane"]
const VARS = { rail: ["--rail", "--rail-full"], work: ["--work"], pane: ["--pane"] }
const STEP_PX = 16
const FAST_STEP_PX = 64

export const SPLITTER_BOUNDS = { rail: [240, 420], work: [320, 640], pane: [360, 720] }

export const SPLITTER_KEYS = { rail: "ctrl-rail-w", work: "ctrl-work-w", pane: "ctrl-pane-w" }

export function clampWidth(kind, width) {
  const bounds = SPLITTER_BOUNDS[kind]
  if (bounds === undefined) return 0
  const value = Number(width)
  if (!Number.isFinite(value)) return bounds[0]
  return Math.min(bounds[1], Math.max(bounds[0], Math.round(value)))
}

function storageOf(win) {
  try {
    const store = win.localStorage
    return store === undefined ? null : store
  } catch {
    return null
  }
}

function readWidth(win, kind) {
  const store = storageOf(win)
  if (store === null || typeof store.getItem !== "function") return null
  let raw = null
  try {
    raw = store.getItem(SPLITTER_KEYS[kind])
  } catch {
    return null
  }
  if (raw === null || raw === "") return null
  const value = Number(raw)
  return Number.isFinite(value) ? clampWidth(kind, value) : null
}

function remember(ctx, kind) {
  const store = storageOf(ctx.win)
  if (ctx.widths[kind] === null) {
    if (store === null || typeof store.removeItem !== "function") return false
    try {
      store.removeItem(SPLITTER_KEYS[kind])
      return true
    } catch {
      return false
    }
  }
  if (store === null || typeof store.setItem !== "function") return false
  try {
    store.setItem(SPLITTER_KEYS[kind], String(ctx.widths[kind]))
    return true
  } catch {
    return false
  }
}

function mediaMatches(ctx, query) {
  if (typeof ctx.win.matchMedia !== "function") return null
  const list = ctx.win.matchMedia(query)
  return list === null || list === undefined ? null : list.matches === true
}

function wide(ctx) {
  return mediaMatches(ctx, PHONE_QUERY) !== true
}

function hasClass(element, name) {
  if (element === null || element === undefined) return false
  const list = element.classList
  if (list === undefined || list === null || typeof list.contains !== "function") return false
  return list.contains(name)
}

function railFree(ctx) {
  const root = ctx.doc.documentElement
  if (root && typeof root.getAttribute === "function" && root.getAttribute("data-rail") === "hidden") return false
  return mediaMatches(ctx, SHEET_QUERY) !== true
}

function workFree(ctx) {
  if (!hasClass(ctx.page, "has-preview")) return true
  return mediaMatches(ctx, WIDE_QUERY) === true
}

function applies(ctx, kind) {
  if (kind === "rail") return wide(ctx) && railFree(ctx)
  if (kind === "work") return wide(ctx) && hasClass(ctx.page, "has-work") && workFree(ctx)
  return true
}

function shows(ctx, kind) {
  if (kind === "rail" || kind === "work") return applies(ctx, kind)
  if (kind === "pane") return hasClass(ctx.stage, "has-preview") && !hasClass(ctx.stage, "has-preview-max")
  return false
}

function targetOf(ctx, kind) {
  if (kind === "work") return ctx.page
  return ctx.doc.documentElement === undefined ? null : ctx.doc.documentElement
}

function currentWidth(ctx, kind) {
  const element = targetOf(ctx, kind)
  if (!element || typeof ctx.win.getComputedStyle !== "function") return null
  const style = ctx.win.getComputedStyle(element)
  if (!style || typeof style.getPropertyValue !== "function") return null
  const value = Number.parseFloat(style.getPropertyValue(VARS[kind][0]))
  return Number.isFinite(value) && value > 0 ? value : null
}

function writeVar(ctx, kind) {
  const element = targetOf(ctx, kind)
  if (!element || !element.style) return
  const style = element.style
  const width = ctx.widths[kind]
  const using = applies(ctx, kind) && width !== null
  const next = using ? `${width}px` : ""
  for (const name of VARS[kind]) {
    const settled = typeof style.getPropertyValue === "function" ? style.getPropertyValue(name) : ""
    if (next !== "" && settled === next) continue
    if (typeof style.removeProperty === "function") style.removeProperty(name)
    if (next !== "" && typeof style.setProperty === "function") style.setProperty(name, next)
  }
}

function sync(ctx) {
  for (const kind of KINDS) writeVar(ctx, kind)
  for (const handle of ctx.handles) {
    const kind = handle.getAttribute(HANDLE_ATTR)
    handle.hidden = !wide(ctx) || !shows(ctx, kind)
  }
}

function apply(ctx, kind, width) {
  const next = clampWidth(kind, width)
  if (next === 0) return 0
  ctx.widths[kind] = next
  sync(ctx)
  return next
}

function movingTarget(ctx, kind) {
  return kind === "pane" ? ctx.stage : ctx.page
}

function pinTransition(ctx, kind) {
  const element = movingTarget(ctx, kind)
  if (!element || !element.style || typeof element.style.setProperty !== "function") return null
  element.style.setProperty("transition", "none")
  return element
}

function releaseTransition(element) {
  if (!element || !element.style || typeof element.style.removeProperty !== "function") return
  element.style.removeProperty("transition")
}

function startDrag(ctx, kind, handle, event) {
  if (handle.hidden || !applies(ctx, kind)) return
  const start = currentWidth(ctx, kind)
  if (start === null) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  const from = Number(event.clientX)
  const sign = kind === "pane" ? -1 : 1
  const pinned = pinTransition(ctx, kind)
  const move = (next) => apply(ctx, kind, start + sign * (Number(next.clientX) - from))
  const finish = () => {
    handle.removeEventListener("pointermove", move)
    handle.removeEventListener("pointerup", finish)
    handle.removeEventListener("pointercancel", finish)
    releaseTransition(pinned)
    remember(ctx, kind)
  }
  if (typeof handle.setPointerCapture === "function" && event.pointerId !== undefined) handle.setPointerCapture(event.pointerId)
  handle.addEventListener("pointermove", move)
  handle.addEventListener("pointerup", finish)
  handle.addEventListener("pointercancel", finish)
}

function stepWidth(ctx, kind, event) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
  if (!applies(ctx, kind)) return
  const start = currentWidth(ctx, kind)
  if (start === null) return
  const step = event.shiftKey === true ? FAST_STEP_PX : STEP_PX
  const way = event.key === "ArrowRight" ? 1 : -1
  apply(ctx, kind, start + (kind === "pane" ? -way : way) * step)
  remember(ctx, kind)
  if (typeof event.preventDefault === "function") event.preventDefault()
}

function resetKind(ctx, kind) {
  ctx.widths[kind] = null
  remember(ctx, kind)
  sync(ctx)
}

function observe(ctx) {
  const watch = ctx.win.MutationObserver
  if (typeof watch === "function") {
    const observer = new watch(() => sync(ctx))
    observer.observe(ctx.page, { attributes: true, attributeFilter: ["class"] })
    const root = ctx.doc.documentElement
    if (root) observer.observe(root, { attributes: true, attributeFilter: ["data-rail"] })
    if (ctx.stage) observer.observe(ctx.stage, { attributes: true, attributeFilter: ["class"] })
  }
  for (const query of [PHONE_QUERY, SHEET_QUERY]) {
    if (typeof ctx.win.matchMedia !== "function") continue
    const list = ctx.win.matchMedia(query)
    if (list && typeof list.addEventListener === "function") list.addEventListener("change", () => sync(ctx))
  }
  if (typeof ctx.win.addEventListener === "function") ctx.win.addEventListener("resize", () => sync(ctx))
}

function wire(ctx, handle) {
  const kind = handle.getAttribute(HANDLE_ATTR)
  if (SPLITTER_BOUNDS[kind] === undefined) return
  if (typeof handle.addEventListener !== "function") return
  handle.addEventListener("pointerdown", (event) => startDrag(ctx, kind, handle, event))
  handle.addEventListener("keydown", (event) => stepWidth(ctx, kind, event))
  handle.addEventListener("dblclick", () => resetKind(ctx, kind))
}

export function mountSplitters(doc, win) {
  if (!doc || !win) return null
  const page = typeof doc.querySelector === "function" ? doc.querySelector(".page") : null
  if (!page) return null
  const found = typeof doc.querySelectorAll === "function" ? doc.querySelectorAll(HANDLE_SELECTOR) : []
  const handles = Array.from(found === null || found === undefined ? [] : found)
  if (handles.length === 0) return null
  const ctx = {
    doc,
    win,
    page,
    handles,
    stage: typeof page.querySelector === "function" ? page.querySelector(".stage") : null,
    widths: { rail: readWidth(win, "rail"), work: readWidth(win, "work"), pane: readWidth(win, "pane") },
  }
  for (const handle of handles) wire(ctx, handle)
  sync(ctx)
  observe(ctx)
  return {
    sync: () => sync(ctx),
    apply: (kind, width) => apply(ctx, kind, width),
    reset: (kind) => resetKind(ctx, kind),
    widths: ctx.widths,
    handles,
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") mountSplitters(document, window)
