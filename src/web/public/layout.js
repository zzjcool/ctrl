export const BREAKPOINTS = { phone: 919, sheet: 900, mid: 1180 }

const LEVELS = [
  { id: "panel", parent: null },
  { id: "work", parent: "panel" },
  { id: "detail", parent: "work" },
]

function depthOf(id) {
  let depth = 0
  let cursor = LEVELS.find((level) => level.id === id)
  while (cursor && cursor.parent !== null) {
    depth += 1
    const parent = cursor.parent
    cursor = LEVELS.find((level) => level.id === parent)
  }
  return depth
}

export const ESCAPE_ORDER = LEVELS.map((level) => level.id).sort((left, right) => depthOf(right) - depthOf(left))

const PAGES = new Map()
const DETAILS = new Map()

export function registerPage(name, spec = {}) {
  const key = typeof name === "string" ? name.trim() : ""
  if (key === "") return null
  const title = typeof spec.title === "string" && spec.title !== "" ? spec.title : key
  const entry = { name: key, title }
  PAGES.set(key, entry)
  return entry
}

export function registerDetail(page, name, spec = {}) {
  const owner = typeof page === "string" ? page.trim() : ""
  const key = typeof name === "string" ? name.trim() : ""
  if (!PAGES.has(owner) || key === "") return null
  const list = typeof spec.list === "string" && spec.list !== "" ? spec.list : null
  const host = typeof spec.host === "string" && spec.host !== "" ? spec.host : null
  const entry = { page: owner, name: key, list, host }
  DETAILS.set(key, entry)
  return entry
}

export function pages() {
  return [...PAGES.keys()]
}

export function pageSpec(name) {
  return PAGES.get(name) ?? null
}

export function detailSpec(name) {
  return DETAILS.get(name) ?? null
}

export function detailsOf(page) {
  const names = []
  for (const entry of DETAILS.values()) {
    if (entry.page === page) names.push(entry.name)
  }
  return names
}

export function railCompact(width) {
  const size = Number(width)
  if (!Number.isFinite(size)) return false
  return size > BREAKPOINTS.phone && size <= BREAKPOINTS.mid
}

export function surfacesFor(width) {
  const size = Number(width)
  const finite = Number.isFinite(size)
  const phone = finite && size <= BREAKPOINTS.phone
  return {
    phone,
    autoOpenSheet: finite && size <= BREAKPOINTS.sheet,
    rail: phone ? "sheet" : "column",
    work: phone ? "in-sheet" : "column",
    sheet: phone,
  }
}

export function createView(seed = {}) {
  return {
    panel: seed.panel === true,
    page: typeof seed.page === "string" && seed.page !== "" ? seed.page : null,
    detail: typeof seed.detail === "string" && seed.detail !== "" ? seed.detail : null,
  }
}

export function pageOpen(view) {
  return Boolean(view) && typeof view.page === "string" && view.page !== ""
}

export function detailOpen(view) {
  return Boolean(view) && typeof view.detail === "string" && view.detail !== ""
}

export function sheetOpen(view) {
  return Boolean(view) && view.panel === true
}

export function layersOf(view) {
  return { detail: detailOpen(view), work: pageOpen(view), panel: sheetOpen(view) }
}

export function nextEscapeTarget(layers) {
  if (!layers) return null
  for (const name of ESCAPE_ORDER) {
    if (layers[name] === true) return name
  }
  return null
}

export function levelOf(view) {
  return nextEscapeTarget(layersOf(view))
}

export function enterPage(view, name) {
  const current = createView(view)
  if (typeof name !== "string" || name === "") return current
  return { panel: current.panel, page: name, detail: current.page === name ? current.detail : null }
}

export function enterDetail(view, name) {
  const current = createView(view)
  if (typeof name !== "string" || name === "") return current
  return { panel: current.panel, page: current.page, detail: name }
}

export function back(view) {
  const current = createView(view)
  if (current.detail !== null) return { panel: current.panel, page: current.page, detail: null }
  if (current.page !== null) return { panel: current.panel, page: null, detail: null }
  return current
}

export function close(view) {
  const current = createView(view)
  const level = levelOf(current)
  if (level === "detail") return { panel: current.panel, page: current.page, detail: null }
  if (level === "work") return { panel: current.panel, page: null, detail: null }
  if (level === "panel") return { panel: false, page: current.page, detail: current.detail }
  return current
}

export function mountPhone(surfaces) {
  return Boolean(surfaces) && (surfaces.phone === true || surfaces.work === "in-sheet")
}

export function ensureSheetOpen(surfaces, view) {
  return Boolean(surfaces) && surfaces.autoOpenSheet === true && !sheetOpen(view)
}

export function phonePlacement(surfaces, view) {
  return { mount: mountPhone(surfaces), openSheet: ensureSheetOpen(surfaces, view) }
}

export function canPreempt(kind) {
  return kind === "auth"
}
