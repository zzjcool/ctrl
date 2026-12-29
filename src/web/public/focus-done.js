import { t } from "./i18n.js"
import { FOCUS_API } from "./constants.js"
import { state, els } from "./store.js"
import { request } from "./api.js"
import { numberOf } from "./time-format.js"
import { readFocus } from "./focus-read.js"
import { syncFocusList } from "./focus-sync.js"
import { focusMachineFilterActive } from "./focus-machine-filter.js"

const FOCUS_DONE_LIMIT = 20
const FOCUS_DONE_FILTER_LIMIT = 999
const FOCUS_DONE_MARGIN = 160
const FOCUS_DONE_FINISHED = new Set(["done", "dropped", "failed"])

let renderDoneHook = () => {}
let observer = null
let bound = false
let headBusy = false
let doneGeneration = 0

function renderDone() {
  if (typeof renderDoneHook === "function") renderDoneHook()
}

function doneItems() {
  return Array.isArray(state.focusDoneItems) ? state.focusDoneItems : []
}

function itemId(item) {
  if (!item || typeof item !== "object" || item.id === undefined || item.id === null) return ""
  return String(item.id).trim()
}

function uniqueItems(items) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(items) ? items : []) {
    const id = itemId(item)
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    out.push(item)
  }
  return out
}

function appendUnique(base, incoming) {
  const seen = new Set()
  const out = []
  for (const item of [...(Array.isArray(base) ? base : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const id = itemId(item)
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    out.push(item)
  }
  return out
}

function nextCursorOf(data) {
  if (!data || typeof data !== "object") return null
  const raw = data.nextCursor
  if (typeof raw !== "string" || raw === "") return null
  return raw
}

function readPage(data) {
  const items = readFocus(data)
  if (items === null) return null
  return { items, total: numberOf(data && data.total), nextCursor: nextCursorOf(data) }
}

function staleFinishedIds() {
  const stale = new Set()
  const pool = Array.isArray(state.focus) ? state.focus : []
  for (const entry of pool) {
    if (!entry || typeof entry !== "object") continue
    const id = itemId(entry)
    if (id === "") continue
    if (!FOCUS_DONE_FINISHED.has(entry.state) || (entry.unread === true && (entry.state === "done" || entry.state === "dropped" || entry.state === "failed"))) stale.add(id)
  }
  return stale
}

function observeSentinel() {
  if (observer === null || !els.focusDoneSentinel) return
  try {
    observer.unobserve(els.focusDoneSentinel)
    observer.observe(els.focusDoneSentinel)
  } catch {
    return
  }
}

function onIntersect(entries) {
  const list = Array.isArray(entries) ? entries : []
  if (!list.some((entry) => entry && entry.isIntersecting === true)) return
  maybeLoadMore(true)
}

function maybeLoadMore(fromIntersect) {
  if (state.focusDoneOpen !== true || state.focusDoneLoading === true) return
  const atBottom = fromIntersect === true || focusDoneNearBottom()
  if (atBottom !== true) return
  if (state.focusDoneLoaded !== true) {
    if (state.focusDoneError === true) void loadFocusDonePage(null)
    return
  }
  if (nextCursorOf({ nextCursor: state.focusDoneCursor }) === null) return
  void loadFocusDonePage(state.focusDoneCursor)
}

export function focusDonePageUrl(cursor) {
  const limit = focusMachineFilterActive() ? FOCUS_DONE_FILTER_LIMIT : FOCUS_DONE_LIMIT
  const base = `${FOCUS_API}?view=finished&limit=${limit}`
  if (typeof cursor !== "string" || cursor === "") return base
  return `${base}&cursor=${encodeURIComponent(cursor)}`
}

function focusDoneScrollable(node) {
  if (!node) return false
  const height = Number(node.scrollHeight)
  const client = Number(node.clientHeight)
  if (!Number.isFinite(height) || !Number.isFinite(client) || height <= client + 4) return false
  if (typeof getComputedStyle !== "function") return true
  const style = getComputedStyle(node)
  const overflowY = style && typeof style.overflowY === "string" ? style.overflowY : ""
  if (overflowY === "") return true
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay"
}

function focusDoneScroller() {
  let node = els.focusPanel || (typeof document === "undefined" ? null : document.getElementById("focus-panel"))
  while (node) {
    if (focusDoneScrollable(node)) return node
    node = node.parentElement || null
  }
  return null
}

export function focusDoneNearBottom() {
  const scroller = focusDoneScroller()
  if (scroller) {
    const gap = Number(scroller.scrollHeight) - Number(scroller.scrollTop || 0) - Number(scroller.clientHeight)
    return Number.isFinite(gap) && gap <= FOCUS_DONE_MARGIN
  }
  if (typeof document === "undefined" || typeof window === "undefined") return false
  const root = document.scrollingElement || document.documentElement
  const scrollHeight = Number(root && root.scrollHeight) || 0
  const innerHeight = Number(window.innerHeight) || 0
  if (scrollHeight <= innerHeight + 4) return false
  const top = Number(window.scrollY || (root && root.scrollTop) || 0)
  return scrollHeight - top - innerHeight <= FOCUS_DONE_MARGIN
}

export async function loadFocusDonePage(cursor) {
  if (state.focusDoneLoading === true) return false
  const first = state.focusDoneLoaded !== true
  const fallback = first ? null : state.focusDoneCursor
  const target = cursor === undefined ? fallback : cursor
  const token = typeof target === "string" && target !== "" ? target : null
  if (!first && token === null) return false
  const generation = (doneGeneration += 1)
  state.focusDoneLoading = true
  state.focusDoneError = false
  renderDone()
  let ok = false
  try {
    const data = await request(focusDonePageUrl(token))
    if (generation !== doneGeneration) return false
    const page = readPage(data)
    if (page === null) throw new Error("bad focus finished page")
    if (first) {
      state.focusDoneItems = uniqueItems(page.items)
      state.focusDoneLoaded = true
    } else {
      state.focusDoneItems = appendUnique(doneItems(), page.items)
    }
    state.focusDoneCursor = page.nextCursor
    if (page.total !== null) state.focusDoneTotal = Math.max(0, Math.trunc(page.total))
    state.focusDoneError = false
    ok = true
  } catch {
    if (generation !== doneGeneration) return false
    state.focusDoneError = true
  }
  state.focusDoneLoading = false
  renderDone()
  if (ok) observeSentinel()
  return ok
}

export async function toggleFocusDone() {
  const opening = state.focusDoneOpen !== true
  state.focusDoneOpen = opening
  if (opening && state.focusDoneLoaded !== true && state.focusDoneLoading !== true) {
    renderDone()
    return loadFocusDonePage(null)
  }
  renderDone()
  return true
}

export async function refreshFocusDoneHead() {
  if (headBusy || state.focusDoneOpen !== true || state.focusDoneLoaded !== true) return false
  headBusy = true
  const generation = doneGeneration
  try {
    const data = await request(focusDonePageUrl(null))
    if (generation !== doneGeneration) return false
    const page = readPage(data)
    if (page === null || state.focusDoneOpen !== true) return false
    const stale = staleFinishedIds()
    const first = uniqueItems(page.items).filter((item) => !stale.has(itemId(item)))
    const old = doneItems().filter((item) => !stale.has(itemId(item)))
    const seen = new Set(first.map(itemId))
    state.focusDoneItems = [...first, ...old.filter((item) => !seen.has(itemId(item)))]
    if (page.total !== null) state.focusDoneTotal = Math.max(0, Math.trunc(page.total))
    renderDone()
    observeSentinel()
    return true
  } catch {
    return false
  } finally {
    headBusy = false
  }
}

export function ensureFocusDoneForFilter() {
  if (!focusMachineFilterActive()) return Promise.resolve(false)
  if (state.focusDoneLoaded === true || state.focusDoneLoading === true) return Promise.resolve(false)
  return loadFocusDonePage(null)
}

export function resetFocusDoneForFilter() {
  doneGeneration += 1
  state.focusDoneLoaded = false
  state.focusDoneItems = []
  state.focusDoneCursor = null
  state.focusDoneError = false
  state.focusDoneLoading = false
  if (focusMachineFilterActive() || state.focusDoneOpen === true) return loadFocusDonePage(null)
  renderDone()
  return Promise.resolve(true)
}

export function installFocusDone(deps) {
  const source = deps && typeof deps === "object" ? deps : {}
  if (typeof source.renderFocus === "function") renderDoneHook = source.renderFocus
  if (bound) return
  bound = true
  if (els.focusDoneToggle && typeof els.focusDoneToggle.addEventListener === "function") {
    els.focusDoneToggle.addEventListener("click", (event) => {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
      void toggleFocusDone()
    })
  }
  if (els.focusPanel && typeof els.focusPanel.addEventListener === "function") {
    els.focusPanel.addEventListener("scroll", () => maybeLoadMore(false), { passive: true })
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("scroll", () => maybeLoadMore(false), true)
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("scroll", () => maybeLoadMore(false), true)
  }
  if (typeof IntersectionObserver === "function" && els.focusDoneSentinel) {
    observer = new IntersectionObserver(onIntersect, { root: null, rootMargin: "0px 0px 160px 0px", threshold: 0 })
    observer.observe(els.focusDoneSentinel)
  }
}

export function renderFocusDoneControls(doneLoaded, doneCount, renderCard) {
  const doneOpen = state.focusDoneOpen === true
  if (els.focusDoneTitle) els.focusDoneTitle.textContent = t("focus.done-0", [doneCount])
  if (els.focusDoneHead) els.focusDoneHead.hidden = doneCount === 0
  if (els.focusDoneToggle) {
    els.focusDoneToggle.hidden = doneCount === 0
    els.focusDoneToggle.setAttribute("aria-expanded", doneOpen ? "true" : "false")
    els.focusDoneToggle.setAttribute("aria-controls", "focus-done-list")
  }
  if (els.focusDoneMark) els.focusDoneMark.textContent = doneOpen ? t("focus.collapse") : t("focus.expand")
  if (els.focusDoneList) {
    syncFocusList(els.focusDoneList, doneOpen ? doneLoaded.map((item) => renderCard(item)) : [], { hidden: !doneOpen || doneLoaded.length === 0 })
  }
  if (els.focusDoneStatus) {
    const loading = doneOpen && state.focusDoneLoading === true
    const failed = doneOpen && state.focusDoneLoading !== true && state.focusDoneError === true
    els.focusDoneStatus.hidden = !loading && !failed
    els.focusDoneStatus.textContent = loading ? t("focus.loading") : failed ? t("focus.failed-to-load-done-list-scroll-down-to-retr") : ""
  }
  if (els.focusDoneEnd) {
    const allDone = doneOpen && state.focusDoneLoaded === true && state.focusDoneCursor === null && state.focusDoneLoading !== true && state.focusDoneError !== true && doneLoaded.length > 0
    els.focusDoneEnd.hidden = !allDone
    els.focusDoneEnd.textContent = t("focus.all-loaded")
  }
  if (els.focusDoneSentinel) {
    const hasMore = state.focusDoneCursor !== null && state.focusDoneCursor !== undefined && state.focusDoneCursor !== ""
    const show = doneOpen && state.focusDoneLoaded === true && hasMore && state.focusDoneLoading !== true && state.focusDoneError !== true && doneCount > 0
    els.focusDoneSentinel.hidden = !show
  }
}
