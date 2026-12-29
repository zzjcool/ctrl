import { t, onLocaleChange } from "./i18n.js"
import { refreshFocus, refreshFocusChoices } from "./focus.js"
import { phonePlacement } from "./layout.js"
import { state } from "./store.js"
import { formatHash } from "./route.js"
import { refreshMemories } from "./polling.js"
import { closePreview, closePreviewNow } from "./preview.js"
import { clearLoading } from "./skeleton.js"
import { clearSkeletonLoading, renderDetailSkeleton, renderPageSkeleton } from "./page-skeleton.js"
import { cancelFocusFlights } from "./focus-flip.js"
import { cancelWorkFlight, hasWorkSkeleton, playWorkEnter } from "./work-motion.js"
import { ensureViewCss } from "./view-css.js"
import { withReadingLayout } from "./reading-layout.js"

let settingsPageOpen = () => {}
let rolesPageOpen = () => {}
let machinesPageOpen = () => {}
let capabilitiesPageOpen = () => {}
let triggersPageOpen = () => {}
let startObserve = () => {}
let stopObserve = () => {}
let renderMemories = () => {}
let refreshMemoryWrites = () => {}
let clearArmedDelete = () => {}
let workVisibility = () => {}

export function setWorkVisibilityHook(fn) {
  workVisibility = typeof fn === "function" ? fn : () => {}
}

export function setWorkViews(hooks) {
  const source = hooks && typeof hooks === "object" ? hooks : {}
  if (typeof source.settingsPageOpen === "function") settingsPageOpen = source.settingsPageOpen
  if (typeof source.rolesPageOpen === "function") rolesPageOpen = source.rolesPageOpen
  if (typeof source.machinesPageOpen === "function") machinesPageOpen = source.machinesPageOpen
  if (typeof source.capabilitiesPageOpen === "function") capabilitiesPageOpen = source.capabilitiesPageOpen
  if (typeof source.triggersPageOpen === "function") triggersPageOpen = source.triggersPageOpen
  if (typeof source.startObserve === "function") startObserve = source.startObserve
  if (typeof source.stopObserve === "function") stopObserve = source.stopObserve
  if (typeof source.renderMemories === "function") renderMemories = source.renderMemories
  if (typeof source.refreshMemoryWrites === "function") refreshMemoryWrites = source.refreshMemoryWrites
  if (typeof source.clearArmedDelete === "function") clearArmedDelete = source.clearArmedDelete
}

const WORK_ID = "work"
const WORK_NAME_ID = "work-name"
const WORK_BACK_ID = "work-back"
const WORK_NOTE_IDS = { focus: "focus-note" }
const ASIDE_ID = "aside"
const ASIDE_SCROLL = ".aside-scroll"
const PAGE_CLASS = "page"
const PAGE_HAS_WORK = "has-work"
const PHONE_QUERY = "(max-width: 919px)"
const SHEET_QUERY = "(max-width: 900px)"
const PREVIEW_SPLIT = ".stage.has-preview"
const ASIDE_VIEW = "work"
const BACK_SETTLE_MS = 500

export const WORK_NAMES = ["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"]

const WORK_VIEW_CSS = {
  focus: ["work", "focus"],
  job: ["work", "focus"],
  memory: ["work"],
  observe: ["work", "observe"],
  roles: ["work", "focus"],
  machines: ["work"],
  capabilities: ["work"],
  triggers: ["work"],
  settings: ["work"],
}

export function ensureWorkCss(name) {
  const views = Object.prototype.hasOwnProperty.call(WORK_VIEW_CSS, name) ? WORK_VIEW_CSS[name] : null
  if (views === null) return Promise.resolve()
  return Promise.all(views.map((view) => ensureViewCss(view))).then(() => undefined)
}

const WORK_TITLES = { focus: "Focus", "focus-agent": "Focus", job: "worker agent", memory: "记忆", observe: "观测", roles: "角色", machines: "机器", capabilities: "能力", triggers: "触发器", settings: "设置" }
onLocaleChange(() => { Object.assign(WORK_TITLES, { focus: t("work.focus"), "focus-agent": t("work.focus"), memory: t("observe.memory-2"), observe: t("work.observe"), roles: t("focus.role"), machines: t("focus.machine"), capabilities: t("capabilities.capability"), triggers: t("triggers.trigger"), settings: t("work.settings") }) })

const DETAIL_HOSTS = {
  focus: ["focus-panel", "focus-detail"],
  "focus-agent": ["focus-panel", "focus-agent"],
  job: ["job-panel", "job-detail"],
  roles: ["roles-panel", "roles-detail"],
  machines: ["machines-panel", "machines-detail"],
  capabilities: ["capabilities-panel", "capabilities-detail"],
  triggers: ["triggers-panel", "triggers-detail"],
}

const DETAIL_PAGES = { focus: "focus", "focus-agent": "focus", job: "job", roles: "roles", machines: "machines", capabilities: "capabilities", triggers: "triggers" }

const DETAIL_FALLBACK = { job: "focus" }

const DETAIL_SUBS = { "focus-agent": "agent" }

const DETAIL_LOADING = {
  "focus-detail": "focus",
  "focus-agent": "focus-agent",
  job: "job",
  "roles-detail": "roles",
  "machines-detail": "machines",
  "capabilities-detail": "capabilities",
  "triggers-detail": "triggers",
}

let wired = false
let home = null
let shownWork = ""
let detailName = ""
let detailKey = ""
let detailTitle = ""
let detailExit = null
let addressHolds = 0
let addressReplace = false
let historyDepth = 0
let depthKnown = false
let backPending = false
let focusListScroll = null
let pageEnter = ""
let loadingView = ""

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

function titleOf(name) {
  return WORK_TITLES[name] || name
}

function focusDetailName(name) {
  return name === "focus" || name === "focus-agent"
}

function focusScrollBoxes(list, box) {
  if (media(PHONE_QUERY)) {
    const aside = byId(ASIDE_ID)
    const sheet = aside && typeof aside.querySelector === "function" ? aside.querySelector(ASIDE_SCROLL) : null
    if (sheet !== null) return { list: sheet, detail: sheet }
  }
  return { list, detail: box }
}

function paintName(text) {
  const node = byId(WORK_NAME_ID)
  if (node !== null) node.textContent = text
}

export function holdAddress() {
  addressHolds += 1
  let released = false
  return function release() {
    if (released) return
    released = true
    addressHolds -= 1
  }
}

function addressBase() {
  if (typeof location === "undefined") return "/"
  return String(location.pathname || "/") + String(location.search || "")
}

function addressHash() {
  const sub = DETAIL_SUBS[detailName] || ""
  return formatHash(shownWork, detailName === "" ? "" : detailKey, sub)
}

export function addressState() {
  return {
    page: shownWork,
    id: detailName === "" ? null : detailKey,
    sub: DETAIL_SUBS[detailName] || null,
  }
}

function depthOf(raw) {
  const value = raw !== null && typeof raw === "object" ? Number(raw.depth) : NaN
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
}

function stamped(raw, depth) {
  const base = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  return { ...base, depth }
}

function resetStack() {
  historyDepth = 0
  depthKnown = true
  backPending = false
  if (typeof history === "undefined" || typeof history.replaceState !== "function") return
  const href = typeof location === "undefined" ? "" : String(location.href || "")
  history.replaceState(stamped(history.state, 0), "", href)
}

export function adoptHistory() {
  if (typeof history === "undefined" || typeof history.replaceState !== "function") return historyDepth
  backPending = false
  const own = depthOf(history.state)
  if (own !== null) {
    historyDepth = own
    depthKnown = true
    return historyDepth
  }
  historyDepth = depthKnown ? historyDepth + 1 : 0
  depthKnown = true
  const href = typeof location === "undefined" ? "" : String(location.href || "")
  history.replaceState(stamped(history.state, historyDepth), "", href)
  return historyDepth
}

export function settleAddress(options) {
  if (addressHolds > 0) return ""
  if (typeof history === "undefined" || typeof history.pushState !== "function") return ""
  const hash = addressHash()
  const current = typeof location === "undefined" ? "" : String(location.hash || "")
  if (hash === current) return ""
  const url = hash === "" ? addressBase() : hash
  const own = depthOf(history.state)
  if (own !== null) historyDepth = own
  depthKnown = true
  const replace = addressReplace || (options !== null && typeof options === "object" && options.replace === true)
  if (replace) {
    history.replaceState(stamped(history.state, historyDepth), "", url)
    return url
  }
  if (own === null) history.replaceState(stamped(history.state, historyDepth), "", typeof location === "undefined" ? "" : String(location.href || ""))
  historyDepth += 1
  history.pushState(stamped(null, historyDepth), "", url)
  return url
}

export function routeNote(text) {
  const line = typeof text === "string" ? text.trim() : ""
  for (const [name, id] of Object.entries(WORK_NOTE_IDS)) {
    const node = byId(id)
    if (node === null) continue
    const mine = name === shownWork && line !== ""
    node.hidden = !mine
    if (mine) node.textContent = line
  }
  return line
}

function whileHeld(fn) {
  const release = holdAddress()
  try {
    return fn()
  } finally {
    release()
  }
}

function markRows(name) {
  for (const row of queryAll("[data-work-open]")) {
    row.setAttribute("aria-current", row.dataset.workOpen === name ? "page" : "false")
  }
}

function showPage(name) {
  withReadingLayout(() => {
    for (const node of queryAll("[data-work-page]")) node.hidden = node.dataset.workPage !== name
    shownWork = name
    paintName(titleOf(name))
  })
  workVisibility(name)
}

function pageNodeOf(name) {
  return queryAll("[data-work-page]").find((node) => node.dataset && node.dataset.workPage === name) ?? null
}

function playPageEnter(name, view) {
  if (pageEnter === "" || pageEnter !== name) return false
  if (detailName !== "") return false
  if (typeof view === "string" && view !== "" && view !== name) return false
  const page = pageNodeOf(name)
  if (page === null || page.hidden === true) return false
  pageEnter = ""
  playWorkEnter(page, "page")
  return true
}

function attachWorkToSheet(page) {
  const aside = byId(ASIDE_ID)
  const scroll = aside && typeof aside.querySelector === "function" ? aside.querySelector(ASIDE_SCROLL) : null
  const work = byId(WORK_ID)
  if (!aside || !scroll || !work) return
  const plan = phonePlacement(
    { phone: media(PHONE_QUERY), autoOpenSheet: media(SHEET_QUERY) },
    { panel: document.body.classList.contains("panel-open") },
  )
  if (!plan.mount) return
  aside.dataset.view = ASIDE_VIEW
  if (work.parentElement !== scroll) {
    if (work.parentElement) home = work.parentElement
    scroll.appendChild(work)
  }
  work.hidden = false
  if (page) page.classList.remove(PAGE_HAS_WORK)
  if (!plan.openSheet) return
  const toggle = byId("panel-toggle")
  if (toggle && typeof toggle.click === "function") toggle.click()
}

function detachWorkFromSheet() {
  const work = byId(WORK_ID)
  const aside = byId(ASIDE_ID)
  if (work && home && work.parentElement !== home) home.appendChild(work)
  if (aside && aside.dataset.view === ASIDE_VIEW) delete aside.dataset.view
}

export function detailPage() {
  return detailName
}

export function detailOpen() {
  return detailName !== ""
}

export function setDetailTitle(title) {
  if (detailName === "") return false
  const text = typeof title === "string" ? title.trim() : ""
  detailTitle = text === "" ? titleOf(detailName) : text
  paintName(detailTitle)
  return true
}

export function openDetail(name, title, onExit, label) {
  const host = DETAIL_HOSTS[name]
  if (host === undefined) return false
  const list = byId(host[0])
  const box = byId(host[1])
  if (list === null || box === null) return false
  if (detailName !== "" && detailName !== name) whileHeld(() => closeDetail())
  const hostPage = DETAIL_PAGES[name]
  if (hostPage !== undefined && hostPage !== shownWork) whileHeld(() => openWork(hostPage))
  const scrolls = focusDetailName(name) ? focusScrollBoxes(list, box) : null
  const entering = scrolls !== null && list.hidden !== true
  if (entering) focusListScroll = { element: scrolls.list, top: scrolls.list.scrollTop }
  detailName = name
  detailKey = title === undefined || title === null ? "" : String(title).trim()
  detailExit = typeof onExit === "function" ? onExit : null
  pageEnter = ""
  list.hidden = true
  box.hidden = false
  if (entering) scrolls.detail.scrollTop = 0
  if (typeof box.focus === "function") {
    box.tabIndex = -1
    box.focus({ preventScroll: true })
  }
  setDetailTitle(label === undefined ? title : label)
  cancelFocusFlights()
  cancelWorkFlight(box)
  if (!hasWorkSkeleton(box)) playWorkEnter(box, "detail")
  routeNote("")
  settleAddress()
  return true
}

export function closeDetail() {
  if (detailName === "") return false
  const name = detailName
  const host = DETAIL_HOSTS[name]
  const exit = detailExit
  detailName = ""
  detailKey = ""
  detailTitle = ""
  detailExit = null
  let list = null
  if (host !== undefined) {
    list = byId(host[0])
    const box = byId(host[1])
    if (list !== null) list.hidden = false
    if (box !== null) {
      box.hidden = true
      clearLoading(box)
    }
  }
  if (focusDetailName(name) && focusListScroll !== null) {
    focusListScroll.element.scrollTop = focusListScroll.top
    focusListScroll = null
  }
  if (exit !== null) exit()
  hideWorkLoading()
  const fallback = DETAIL_FALLBACK[name]
  if (fallback !== undefined && shownWork === name) {
    openWork(fallback)
    return true
  }
  cancelFocusFlights()
  if (list !== null && !hasWorkSkeleton(list)) playWorkEnter(list, "back")
  paintName(titleOf(name))
  settleAddress()
  return true
}

function canStepBack() {
  return historyDepth > 0 && typeof history !== "undefined" && typeof history.back === "function"
}

function releaseBack() {
  backPending = false
}

function armBack() {
  backPending = true
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") window.setTimeout(releaseBack, BACK_SETTLE_MS)
}

function backUp() {
  addressReplace = true
  try {
    if (closeDetail()) return
    closeWork()
  } finally {
    addressReplace = false
  }
}

function backOut() {
  if (backPending) return
  if (!canStepBack()) {
    backUp()
    return
  }
  armBack()
  history.back()
}

function ensureWired() {
  if (wired || typeof document === "undefined") return
  wired = true
  const back = byId(WORK_BACK_ID)
  if (back && typeof back.addEventListener === "function") back.addEventListener("click", backOut)
}

export function workOpen() {
  const aside = byId(ASIDE_ID)
  if (aside && aside.dataset.view === ASIDE_VIEW) return true
  const page = pageRoot()
  if (page && page.classList.contains(PAGE_HAS_WORK)) return true
  const work = byId(WORK_ID)
  return Boolean(work && !work.hidden)
}

export function workPage() {
  return workOpen() ? shownWork : ""
}

export function isWorkLoading(view) {
  if (loadingView === "") return false
  if (typeof view === "string" && view !== "") return loadingView === view
  return true
}

export function showWorkLoading(view) {
  if (loadingView !== "" && loadingView !== view) {
    clearSkeletonLoading(loadingView)
    loadingView = ""
  }
  const detail = DETAIL_LOADING[view]
  if (detail !== undefined) {
    let opened = false
    whileHeld(() => {
      opened = openDetail(detail, "", undefined, "")
    })
    if (!opened) return false
    loadingView = view
    return renderDetailSkeleton(view)
  }
  if (!WORK_NAMES.includes(view)) return false
  loadingView = view
  return renderPageSkeleton(view)
}

export function hideWorkLoading(view) {
  if (loadingView === "") return false
  if (typeof view === "string" && view !== "" && loadingView !== view) return false
  const target = loadingView
  loadingView = ""
  clearSkeletonLoading(target)
  if (pageEnter !== "" && (typeof view !== "string" || view === "" || view === pageEnter)) playPageEnter(pageEnter, view)
  return true
}

export function openWork(name, options) {
  if (!WORK_NAMES.includes(name)) return false
  const work = byId(WORK_ID)
  const page = pageRoot()
  if (!work) return false
  const root = options !== null && typeof options === "object" && options.root === true
  ensureWired()
  const stayed = shownWork === name && workOpen()
  if (media(PHONE_QUERY) && typeof document.querySelector === "function" && document.querySelector(PREVIEW_SPLIT)) {
    closePreview()
    closePreviewNow()
  }
  if (detailName !== name) whileHeld(() => closeDetail())
  if (!stayed) {
    pageEnter = ""
    cancelFocusFlights()
    if (name === "focus" || name === "job") hideWorkLoading()
    else showWorkLoading(name)
  }
  withReadingLayout(() => {
    showPage(name)
    if (!stayed) pageEnter = name
    if (media(PHONE_QUERY)) {
      attachWorkToSheet(page)
    } else {
      detachWorkFromSheet()
      work.hidden = false
      if (page) page.classList.add(PAGE_HAS_WORK)
    }
  })
  if (!stayed && name === "focus") playPageEnter("focus", "focus")
  markRows(name)
  if (name === "observe") startObserve()
  else stopObserve()
  if (name === "roles" || name === "machines") state.focusChoicesDirty = true
  if (name === "focus" && !stayed && (state.focusChoicesDirty || !state.focusLoaded || state.focusError)) {
    state.focusChoicesDirty = false
    void refreshFocusChoices()
  }
  if (name === "focus" && !stayed && (!state.focusLoaded || state.focusError)) void refreshFocus()
  if (name === "memory") {
    renderMemories()
    if (!stayed) void refreshMemories()
    if (!stayed) void refreshMemoryWrites()
  }
  if (name === "settings") {
    settingsPageOpen()
  }
  if (name === "roles" && !stayed) {
    rolesPageOpen()
  }
  if (name === "machines" && !stayed) machinesPageOpen()
  if (name === "capabilities" && !stayed) capabilitiesPageOpen()
  if (name === "triggers" && !stayed) triggersPageOpen()
  if (!stayed) routeNote("")
  if (root) resetStack()
  if (root) settleAddress({ replace: true })
  else settleAddress()
  return true
}

export function closeWork(options) {
  const root = options !== null && typeof options === "object" && options.root === true
  const work = byId(WORK_ID)
  const page = pageRoot()
  whileHeld(() => closeDetail())
  pageEnter = ""
  cancelFocusFlights()
  hideWorkLoading()
  shownWork = ""
  clearArmedDelete()
  stopObserve()
  withReadingLayout(() => {
    detachWorkFromSheet()
    if (work) work.hidden = true
    if (page) page.classList.remove(PAGE_HAS_WORK)
    markRows(null)
  })
  workVisibility("")
  if (root) resetStack()
  if (root) settleAddress({ replace: true })
  else settleAddress()
  return true
}

export function openFocusRow(id) {
  const focusId = String(id ?? "").trim()
  if (focusId === "" || !openWork("focus")) return
  const selector = `li[data-id="${focusId}"]`
  const reveal = () => {
    const lists = [byId("focus-list"), byId("focus-wait"), byId("focus-run"), byId("focus-unread"), byId("focus-done-list")]
    const row = lists.map((list) => (list === null ? null : list.querySelector(selector))).find((found) => found !== null) ?? null
    if (row === null) return
    row.scrollIntoView({ block: "nearest" })
    row.focus()
  }
  reveal()
  void refreshFocus().then(reveal)
}

onLocaleChange(() => {
  if (shownWork === "") return
  if (detailName === "") {
    paintName(titleOf(shownWork))
    return
  }
  if (detailName === "focus-agent" || detailName === "job") paintName(titleOf(detailName))
})

export function releaseRailWork() {
  const aside = byId(ASIDE_ID)
  const parked = Boolean(aside && aside.dataset.view === ASIDE_VIEW)
  if (parked) closeWork()
  return parked
}
