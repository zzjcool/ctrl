import { refreshFocus } from "./focus.js"
import { closePreview } from "./preview.js"

const WORK_ID = "work"
const WORK_PAGE_ID = "work-focus"
const WORK_ROW_ID = "focus-menu-trigger"
const ASIDE_ID = "aside"
const ASIDE_SCROLL = ".aside-scroll"
const PAGE_CLASS = "page"
const PAGE_HAS_WORK = "has-work"
const PHONE_QUERY = "(max-width: 919px)"
const SHEET_QUERY = "(max-width: 900px)"
const WIDTH_QUERY = "(max-width: 1719px)"
const PREVIEW_SPLIT = ".stage.has-preview"
const WORK_VIEW = "focus"
const WORK_CLOSE_IDS = ["work-close", "work-back", "side-close", "panel-backdrop"]

export const WORK_NAMES = ["focus"]

let wired = false

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function pageRoot() {
  return typeof document === "undefined" ? null : document.querySelector(`.${PAGE_CLASS}`)
}

function media(query) {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches
}

function markRow(open) {
  const row = byId(WORK_ROW_ID)
  if (!row) return
  row.setAttribute("aria-current", open ? "page" : "false")
  row.setAttribute("aria-expanded", open ? "true" : "false")
}

function ensureSheetOpen() {
  if (!media(SHEET_QUERY)) return
  if (document.body.classList.contains("panel-open")) return
  const toggle = byId("panel-toggle")
  if (toggle && typeof toggle.click === "function") toggle.click()
}

function mountPhone(page) {
  const aside = byId(ASIDE_ID)
  const scroll = aside && typeof aside.querySelector === "function" ? aside.querySelector(ASIDE_SCROLL) : null
  const node = byId(WORK_PAGE_ID)
  if (!aside || !scroll || !node) return
  aside.dataset.view = WORK_VIEW
  if (node.parentElement !== scroll) scroll.appendChild(node)
  const work = byId(WORK_ID)
  if (work) work.hidden = true
  if (page) page.classList.remove(PAGE_HAS_WORK)
  ensureSheetOpen()
}

function unmountPhone() {
  const work = byId(WORK_ID)
  const aside = byId(ASIDE_ID)
  const node = byId(WORK_PAGE_ID)
  if (work && node && node.parentElement !== work) work.appendChild(node)
  if (aside && aside.dataset.view === WORK_VIEW) delete aside.dataset.view
}

function ensureWired() {
  if (wired || typeof document === "undefined") return
  wired = true
  for (const id of WORK_CLOSE_IDS) {
    const node = byId(id)
    if (node && typeof node.addEventListener === "function") node.addEventListener("click", () => closeWork())
  }
}

export function workOpen() {
  const aside = byId(ASIDE_ID)
  if (aside && aside.dataset.view === WORK_VIEW) return true
  const page = pageRoot()
  if (page && page.classList.contains(PAGE_HAS_WORK)) return true
  const work = byId(WORK_ID)
  return Boolean(work && !work.hidden)
}

export function openWork(name) {
  if (!WORK_NAMES.includes(name)) return false
  const work = byId(WORK_ID)
  const page = pageRoot()
  if (!work || !page) return false
  ensureWired()
  if (media(WIDTH_QUERY) && typeof document.querySelector === "function" && document.querySelector(PREVIEW_SPLIT)) {
    closePreview()
  }
  if (media(PHONE_QUERY)) {
    mountPhone(page)
  } else {
    unmountPhone()
    work.hidden = false
    page.classList.add(PAGE_HAS_WORK)
  }
  markRow(true)
  if (name === "focus") void refreshFocus()
  return true
}

export function closeWork() {
  const work = byId(WORK_ID)
  const page = pageRoot()
  unmountPhone()
  if (work) work.hidden = true
  if (page) page.classList.remove(PAGE_HAS_WORK)
  markRow(false)
  return true
}
