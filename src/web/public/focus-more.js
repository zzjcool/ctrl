import { t } from "./i18n.js"
import { createDisclosure } from "./disclosure.js"
import { el } from "./web-utils.js"

const FOCUS_MORE_LIST_ID = "focus-more-list"
const FOCUS_MORE_LIST_CLASS = "focus-list"
const FOCUS_MORE_KEYS = new Set(["Enter", " ", "Spacebar", "Space"])
const FOCUS_MORE_CODE_ENTER = 13
const FOCUS_MORE_CODE_SPACE = 32

function focusMoreLabel(rest) {
  return t("focus.0-more", [rest])
}

function focusMoreRows(rows, limit) {
  const all = Array.isArray(rows) ? rows : []
  const at = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 0
  return all.slice(at)
}

function focusMoreJobId(entry) {
  const item = entry && typeof entry === "object" ? entry.item : null
  const jobs = item && Array.isArray(item.jobs) ? item.jobs : []
  for (const job of jobs) {
    if (!job || job.id === undefined || job.id === null) continue
    const id = String(job.id).trim()
    if (id !== "") return id
  }
  return ""
}

function focusMoreToggleKey(event) {
  if (!event) return false
  const key = typeof event.key === "string" ? event.key : ""
  return FOCUS_MORE_KEYS.has(key) || event.keyCode === FOCUS_MORE_CODE_ENTER || event.keyCode === FOCUS_MORE_CODE_SPACE
}

function focusMoreRowOf(entry, rowOf, jobId) {
  if (typeof rowOf !== "function") return null
  const row = rowOf(entry)
  if (row && row.dataset && jobId !== "") row.dataset.jobId = jobId
  return row === undefined ? null : row
}

export function installFocusMore(node, rowOf, createVirtual) {
  if (!node || typeof node.setAttribute !== "function") return null
  if (typeof node.syncMore === "function") return node.syncMore
  const list = el("ul", FOCUS_MORE_LIST_CLASS)
  list.setAttribute("id", FOCUS_MORE_LIST_ID)
  list.hidden = true
  const parent = node.parentNode
  if (parent && typeof parent.insertBefore === "function") parent.insertBefore(list, node.nextSibling)
  node.setAttribute("role", "button")
  node.tabIndex = 0
  const fold = createDisclosure({ mode: "hidden", nodes: { root: list, head: node, content: list } })
  let virtual = null
  const keyOf = (entry, index) => (entry && entry.item && entry.item.id !== undefined && entry.item.id !== null ? String(entry.item.id) : `more:${entry && entry.depth !== undefined ? entry.depth : 0}:${index}`)
  const renderItem = (entry) => focusMoreRowOf(entry, rowOf, focusMoreJobId(entry))
  const syncVirtual = (extra) => {
    if (!virtual) {
      virtual = createVirtual({
        host: list,
        threshold: 40,
        overscan: 6,
        estimateHeight: 72,
        keyOf,
        renderItem,
      })
    }
    if (extra.length === 0) virtual.sync([], { reset: true, immediate: true })
    else virtual.sync(extra, { immediate: true })
  }
  const sync = (rows, limit) => {
    const extra = focusMoreRows(rows, limit)
    node.textContent = extra.length === 0 ? "" : focusMoreLabel(extra.length)
    node.hidden = extra.length === 0
    if (typeof createVirtual === "function") {
      syncVirtual(extra)
    } else {
      list.textContent = ""
      for (const entry of extra) {
        const row = renderItem(entry)
        if (row) list.appendChild(row)
      }
    }
    if (extra.length === 0) fold.setOpen(false)
    else fold.sync()
    return extra.length
  }
  node.addEventListener("keydown", (event) => {
    if (!focusMoreToggleKey(event)) return
    if (typeof event.preventDefault === "function") event.preventDefault()
    fold.toggle()
  })
  node.syncMore = sync
  return sync
}
