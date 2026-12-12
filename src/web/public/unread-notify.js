import { state } from "./store.js"
import { numberOf } from "./time-format.js"
import { oneLine } from "./web-utils.js"

export const TITLE_BADGE = /^\(\d+\) /

export const NOTIFY_BODY_CHARS = 140

export const NOTIFY_FALLBACK_TAG = "ctrl-focus-notice"

let baseTitle = ""

let badgeCount = 0

let noticeHigh = 0

let openFocus = () => {}

function currentTitle() {
  return typeof document === "undefined" ? "" : String(document.title ?? "")
}

function baseOf() {
  if (baseTitle !== "") return baseTitle
  return currentTitle().replace(TITLE_BADGE, "")
}

function applyTitle() {
  if (typeof document === "undefined") return
  const base = baseOf()
  const next = badgeCount > 0 && base !== "" ? `(${badgeCount}) ${base}` : base
  if (currentTitle() !== next) document.title = next
}

function countsTotal(counts) {
  const source = counts && typeof counts === "object" ? counts : {}
  const waiting = Math.max(0, Math.trunc(numberOf(source.waiting) ?? 0))
  const unread = Math.max(0, Math.trunc(numberOf(source.unread) ?? 0))
  return waiting + unread
}

export function syncDocumentTitle(counts) {
  const source = counts && typeof counts === "object" ? counts : {}
  const title = oneLine(source.base)
  if (title !== "") baseTitle = title
  badgeCount = countsTotal(source)
  applyTitle()
  return badgeCount
}

function notificationApi() {
  if (typeof window === "undefined") return null
  const api = window.Notification
  return typeof api === "function" ? api : null
}

export function requestNotificationPermission() {
  const api = notificationApi()
  if (api === null || api.permission !== "default" || typeof api.requestPermission !== "function") return Promise.resolve("")
  try {
    const asked = api.requestPermission()
    return asked !== null && typeof asked === "object" && typeof asked.then === "function" ? asked : Promise.resolve("")
  } catch {
    return Promise.resolve("")
  }
}

function closeNotification(created) {
  try {
    if (created !== null && typeof created.close === "function") created.close()
  } catch {}
}

function openFromNotification(focusId) {
  try {
    if (typeof window.focus === "function") window.focus()
  } catch {}
  if (focusId !== "") openFocus(focusId)
}

function notificationOptions(fields, seq) {
  const focusId = typeof fields.focusId === "string" ? fields.focusId.trim() : ""
  const summary = oneLine(fields.summary)
  const tag = focusId === "" ? `${NOTIFY_FALLBACK_TAG}-${seq}` : focusId
  return summary === "" ? { tag } : { tag, body: summary.slice(0, NOTIFY_BODY_CHARS) }
}

export function noteFocusNotice(notice) {
  const fields = notice && typeof notice === "object" ? notice : {}
  const seq = numberOf(fields.seq)
  if (seq === null) return false
  const stamp = Math.trunc(seq)
  if (state.loaded !== true) {
    noticeHigh = Math.max(noticeHigh, stamp)
    return false
  }
  if (stamp <= noticeHigh) return false
  noticeHigh = stamp
  if (typeof document === "undefined" || document.hidden !== true) return false
  const api = notificationApi()
  if (api === null || api.permission !== "granted") return false
  const heading = oneLine(fields.title) || "ctrl"
  const focusId = typeof fields.focusId === "string" ? fields.focusId.trim() : ""
  let created = null
  try {
    created = new api(heading, notificationOptions(fields, seq))
  } catch {
    return false
  }
  created.onclick = () => {
    openFromNotification(focusId)
    closeNotification(created)
  }
  return true
}

export function wireUnreadNotify(deps) {
  openFocus = deps && typeof deps.openFocus === "function" ? deps.openFocus : () => {}
}
