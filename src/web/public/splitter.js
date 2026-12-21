import "./splitter-track.js"

const PHONE_QUERY = "(max-width: 919px)"
const SHEET_QUERY = "(max-width: 900px)"
const MID_QUERY = "(max-width: 1180px)"
const PANE_QUERY = "(max-width: 1023px)"
const PANE_MIDDLE_MIN = 560
const RAIL_ICON_PX = 64
const HANDLE_SELECTOR = ".splitter"
const HANDLE_ATTR = "data-splitter"
const STEP_PX = 16
const FAST_STEP_PX = 64

const TRACKS = new Map()

function finite(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

export function registerTrack({ id, cssVar, min, max, defaultPx, storageKey, handle, host, moving, sign, prePaint }) {
  const vars = Array.isArray(cssVar) ? cssVar.map(String) : [String(cssVar)]
  const low = finite(min, 0)
  const track = {
    id,
    vars,
    bounds: [low, Math.max(low, finite(max, low))],
    defaultPx: finite(defaultPx, low),
    storageKey,
    handle: handle ?? id,
    host: host ?? "root",
    moving: moving ?? "page",
    sign: finite(sign, 1),
    prePaint: prePaint === true,
  }
  TRACKS.set(id, track)
  return track
}

export function trackOf(id) {
  return TRACKS.get(id) ?? null
}

export function trackIds() {
  return [...TRACKS.keys()]
}

export function forgetTrack(id) {
  return TRACKS.delete(id)
}

function seed() {
  const table = globalThis.CTRL_SPLIT_TRACKS
  for (const row of Array.isArray(table) ? table : []) {
    registerTrack({
      id: row.id,
      cssVar: row.vars,
      min: row.min,
      max: row.max,
      defaultPx: row.defaultPx,
      storageKey: row.storageKey,
      host: row.host,
      moving: row.moving,
      sign: row.sign,
      prePaint: row.prePaint,
    })
  }
}

seed()

export const SPLITTER_BOUNDS = Object.fromEntries(trackIds().map((id) => [id, trackOf(id).bounds]))

export const SPLITTER_KEYS = Object.fromEntries(trackIds().map((id) => [id, trackOf(id).storageKey]))

export function clampWidth(kind, width) {
  const track = trackOf(kind)
  if (track === null) return 0
  const [low, high] = track.bounds
  const value = Number(width)
  if (!Number.isFinite(value)) return low
  return Math.min(high, Math.max(low, Math.round(value)))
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
    raw = store.getItem(trackOf(kind).storageKey)
  } catch {
    return null
  }
  if (raw === null || raw === "") return null
  const value = Number(raw)
  return Number.isFinite(value) ? clampWidth(kind, value) : null
}

function remember(ctx, kind) {
  const store = storageOf(ctx.win)
  const key = trackOf(kind).storageKey
  if (ctx.widths[kind] === null) {
    if (store === null || typeof store.removeItem !== "function") return false
    try {
      store.removeItem(key)
      return true
    } catch {
      return false
    }
  }
  if (store === null || typeof store.setItem !== "function") return false
  try {
    store.setItem(key, String(ctx.widths[kind]))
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

function paneWide(ctx) {
  return mediaMatches(ctx, PANE_QUERY) !== true
}

function hasClass(element, name) {
  if (element === null || element === undefined) return false
  const list = element.classList
  if (list === undefined || list === null || typeof list.contains !== "function") return false
  return list.contains(name)
}

function railFree(ctx) {
  const root = ctx.doc.documentElement
  if (!root || typeof root.getAttribute !== "function" || root.getAttribute("data-rail-open") !== "true") return false
  return mediaMatches(ctx, SHEET_QUERY) !== true
}

function applies(ctx, kind) {
  if (kind === "rail") return wide(ctx) && railFree(ctx) && mediaMatches(ctx, MID_QUERY) !== true
  if (kind === "work") return wide(ctx) && hasClass(ctx.page, "has-work") && !hasClass(ctx.page, "has-preview")
  if (kind === "pane") return wide(ctx) && paneWide(ctx)
  if (trackOf(kind) === null) return false
  return true
}

function shows(ctx, kind) {
  if (kind === "pane") return hasClass(ctx.stage, "has-preview") && !hasClass(ctx.stage, "has-preview-max")
  return applies(ctx, kind)
}

function hostOf(ctx, host) {
  if (host === "page") return ctx.page
  if (host === "stage") return ctx.stage
  return ctx.doc.documentElement === undefined ? null : ctx.doc.documentElement
}

function targetOf(ctx, kind) {
  return hostOf(ctx, trackOf(kind).host)
}

function currentWidth(ctx, kind) {
  const element = targetOf(ctx, kind)
  if (!element || typeof ctx.win.getComputedStyle !== "function") return null
  const style = ctx.win.getComputedStyle(element)
  if (!style || typeof style.getPropertyValue !== "function") return null
  const value = Number.parseFloat(style.getPropertyValue(trackOf(kind).vars[0]))
  return Number.isFinite(value) && value > 0 ? value : null
}

function liveWidth(ctx, kind) {
  const current = currentWidth(ctx, kind)
  if (current === null) return null
  const [low, high] = boundsFor(ctx, kind)
  return clampTo(kind, low, high, current)
}

function writeVar(ctx, kind) {
  const element = targetOf(ctx, kind)
  if (!element || !element.style) return
  const style = element.style
  const width = ctx.widths[kind]
  const using = applies(ctx, kind) && width !== null
  const next = using ? `${width}px` : ""
  for (const name of trackOf(kind).vars) {
    const settled = typeof style.getPropertyValue === "function" ? style.getPropertyValue(name) : ""
    if (next !== "" && settled === next) continue
    if (typeof style.removeProperty === "function") style.removeProperty(name)
    if (next !== "" && typeof style.setProperty === "function") style.setProperty(name, next)
  }
}

function clampTo(kind, low, high, width) {
  const value = Number(width)
  if (!Number.isFinite(value)) return low
  return Math.min(high, Math.max(low, Math.round(value)))
}

function paneRail(ctx) {
  const root = ctx.doc.documentElement
  const open = Boolean(root && typeof root.getAttribute === "function" && root.getAttribute("data-rail-open") === "true")
  if (root && typeof ctx.win.getComputedStyle === "function") {
    const style = ctx.win.getComputedStyle(root)
    if (style && typeof style.getPropertyValue === "function") {
      const raw = style.getPropertyValue(open ? "--rail-full" : "--rail-icon")
      const parsed = Number.parseFloat(raw)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  const rail = trackOf("rail")
  if (open) return rail === null ? 260 : rail.defaultPx
  return RAIL_ICON_PX
}

function boundsFor(ctx, kind) {
  const track = trackOf(kind)
  if (track === null) return [0, 0]
  if (kind !== "pane") return track.bounds
  const [low, high] = track.bounds
  const viewport = Number(ctx.win.innerWidth)
  if (!Number.isFinite(viewport) || viewport <= 0) return [low, high]
  const ceiling = Math.max(low, Math.min(high, viewport - paneRail(ctx) - PANE_MIDDLE_MIN))
  return [low, ceiling]
}

function syncHandle(ctx, handle) {
  const kind = handle.getAttribute(HANDLE_ATTR)
  const enabled = kind === "pane" ? wide(ctx) && paneWide(ctx) : wide(ctx)
  handle.hidden = !enabled || !shows(ctx, kind)
  if (typeof handle.setAttribute !== "function" || trackOf(kind) === null) return
  const [low, high] = boundsFor(ctx, kind)
  const width = ctx.widths[kind] ?? currentWidth(ctx, kind) ?? trackOf(kind).defaultPx
  handle.setAttribute("aria-valuemin", String(low))
  handle.setAttribute("aria-valuemax", String(high))
  handle.setAttribute("aria-valuenow", String(clampTo(kind, low, high, width)))
}

function sync(ctx) {
  for (const kind of trackIds()) writeVar(ctx, kind)
  for (const handle of ctx.handles) syncHandle(ctx, handle)
}

function apply(ctx, kind, width) {
  if (trackOf(kind) === null) return 0
  const [low, high] = boundsFor(ctx, kind)
  const next = clampTo(kind, low, high, width)
  if (next === 0) return 0
  ctx.widths[kind] = next
  sync(ctx)
  return next
}

function movingTarget(ctx, kind) {
  return hostOf(ctx, trackOf(kind).moving)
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
  const start = liveWidth(ctx, kind)
  if (start === null) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  const from = Number(event.clientX)
  const sign = trackOf(kind).sign
  const pinned = pinTransition(ctx, kind)
  const body = ctx.doc.body
  if (body && body.classList && typeof body.classList.add === "function") body.classList.add("is-splitting")
  let finished = false
  let frame = 0
  let latest = from
  const applyAt = (clientX) => apply(ctx, kind, start + sign * (clientX - from))
  const animate = () => {
    frame = 0
    if (finished) return
    applyAt(latest)
  }
  const move = (next) => {
    const clientX = Number(next.clientX)
    if (!Number.isFinite(clientX)) return
    latest = clientX
    const raf = ctx.win.requestAnimationFrame
    if (typeof raf !== "function" || typeof ctx.win.cancelAnimationFrame !== "function") {
      applyAt(latest)
      return
    }
    if (frame !== 0) return
    frame = raf(animate)
  }
  const finish = () => {
    if (finished) return
    finished = true
    if (frame !== 0 && typeof ctx.win.cancelAnimationFrame === "function") ctx.win.cancelAnimationFrame(frame)
    if (Number.isFinite(latest)) applyAt(latest)
    handle.removeEventListener("pointermove", move)
    handle.removeEventListener("pointerup", finish)
    handle.removeEventListener("pointercancel", finish)
    handle.removeEventListener("lostpointercapture", finish)
    if (typeof ctx.win.removeEventListener === "function") ctx.win.removeEventListener("blur", finish)
    releaseTransition(pinned)
    if (body && body.classList && typeof body.classList.remove === "function") body.classList.remove("is-splitting")
    remember(ctx, kind)
  }
  if (typeof handle.setPointerCapture === "function" && event.pointerId !== undefined) handle.setPointerCapture(event.pointerId)
  handle.addEventListener("pointermove", move)
  handle.addEventListener("pointerup", finish)
  handle.addEventListener("pointercancel", finish)
  handle.addEventListener("lostpointercapture", finish)
  if (typeof ctx.win.addEventListener === "function") ctx.win.addEventListener("blur", finish)
}

function stepWidth(ctx, kind, event) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
  if (!applies(ctx, kind)) return
  const start = liveWidth(ctx, kind)
  if (start === null) return
  const step = event.shiftKey === true ? FAST_STEP_PX : STEP_PX
  const way = event.key === "ArrowRight" ? 1 : -1
  apply(ctx, kind, start + trackOf(kind).sign * way * step)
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
    if (root) observer.observe(root, { attributes: true, attributeFilter: ["data-rail-open"] })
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
  if (trackOf(kind) === null) return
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
  const widths = Object.fromEntries(trackIds().map((kind) => [kind, readWidth(win, kind)]))
  const ctx = {
    doc,
    win,
    page,
    handles,
    stage: typeof page.querySelector === "function" ? page.querySelector(".stage") : null,
    widths,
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
