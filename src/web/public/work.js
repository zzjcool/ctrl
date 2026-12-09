import { refreshFocus } from "./focus.js"
import { refreshMemoryProposals, renderMemories } from "./memory-drawer.js"
import { startObserve, stopObserve } from "./observe.js"
import { refreshMemories } from "./polling.js"
import { closePreview } from "./preview.js"
import { settingsRailBind, settingsRailSelect, settingsRailToggle } from "./settings.js"
import { wireWorkers } from "./workers.js"

const WORK_ID = "work"
const WORK_NAME_ID = "work-name"
const ASIDE_ID = "aside"
const ASIDE_SCROLL = ".aside-scroll"
const PAGE_CLASS = "page"
const PAGE_HAS_WORK = "has-work"
const PHONE_QUERY = "(max-width: 919px)"
const SHEET_QUERY = "(max-width: 900px)"
const WIDTH_QUERY = "(max-width: 1719px)"
const PREVIEW_SPLIT = ".stage.has-preview"
const ASIDE_VIEW = "work"

export const WORK_NAMES = ["focus", "worker", "changes", "memory", "observe", "settings"]

const WORK_TITLES = { focus: "focus", worker: "worker", changes: "变更", memory: "记忆", observe: "观测", settings: "设置" }

let wired = false
let home = null
let panelCloser = () => {}

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function pageRoot() {
  return typeof document === "undefined" ? null : document.querySelector(`.${PAGE_CLASS}`)
}

function media(query) {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches
}

function queryAll(selector) {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return []
  return Array.from(document.querySelectorAll(selector))
}

function markRows(name) {
  for (const row of queryAll("[data-work-open]")) {
    row.setAttribute("aria-current", row.dataset.workOpen === name ? "page" : "false")
  }
}

function showPage(name) {
  for (const node of queryAll("[data-work-page]")) node.hidden = node.dataset.workPage !== name
  const title = byId(WORK_NAME_ID)
  if (title) title.textContent = WORK_TITLES[name] || name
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
  const work = byId(WORK_ID)
  if (!aside || !scroll || !work) return
  aside.dataset.view = ASIDE_VIEW
  if (work.parentElement !== scroll) {
    if (work.parentElement) home = work.parentElement
    scroll.appendChild(work)
  }
  work.hidden = false
  if (page) page.classList.remove(PAGE_HAS_WORK)
  ensureSheetOpen()
}

function unmountPhone() {
  const work = byId(WORK_ID)
  const aside = byId(ASIDE_ID)
  if (work && home && work.parentElement !== home) home.appendChild(work)
  if (aside && aside.dataset.view === ASIDE_VIEW) delete aside.dataset.view
}

function ensureWired() {
  if (wired || typeof document === "undefined") return
  wired = true
  const back = byId("work-back")
  if (back && typeof back.addEventListener === "function") back.addEventListener("click", () => closeWork())
  const close = byId("work-close")
  if (close && typeof close.addEventListener === "function") {
    close.addEventListener("click", () => {
      closeWork()
      panelCloser()
    })
  }
}

export function wireWork(deps) {
  panelCloser = (deps && deps.closePanel) || panelCloser
}

export function workOpen() {
  const aside = byId(ASIDE_ID)
  if (aside && aside.dataset.view === ASIDE_VIEW) return true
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
  showPage(name)
  if (media(PHONE_QUERY)) {
    mountPhone(page)
  } else {
    unmountPhone()
    work.hidden = false
    page.classList.add(PAGE_HAS_WORK)
  }
  markRows(name)
  if (name === "observe") startObserve()
  else stopObserve()
  if (name === "focus") void refreshFocus()
  if (name === "memory") {
    renderMemories()
    void refreshMemories()
    void refreshMemoryProposals()
  }
  if (name === "settings") {
    settingsRailBind()
    settingsRailSelect("")
    settingsRailToggle(false)
  }
  return true
}

export function closeWork() {
  const work = byId(WORK_ID)
  const page = pageRoot()
  stopObserve()
  unmountPhone()
  if (work) work.hidden = true
  if (page) page.classList.remove(PAGE_HAS_WORK)
  markRows(null)
  return true
}

export function openFocusRow(id) {
  const focusId = String(id ?? "").trim()
  if (focusId === "" || !openWork("focus")) return
  const selector = `li.focus-item[data-id="${focusId}"]`
  const reveal = () => {
    const lists = [byId("focus-list"), byId("focus-wait")]
    const row = lists.map((list) => (list === null ? null : list.querySelector(selector))).find((found) => found !== null) ?? null
    if (row === null) return
    row.scrollIntoView({ block: "nearest" })
    row.focus()
  }
  reveal()
  void refreshFocus().then(reveal)
}

export function releaseRailWork() {
  const aside = byId(ASIDE_ID)
  const parked = Boolean(aside && aside.dataset.view === ASIDE_VIEW)
  if (parked) closeWork()
  return parked
}

wireWorkers({ openFocus: openFocusRow })
