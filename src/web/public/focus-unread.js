import { t } from "./i18n.js"
import { FOCUS_API } from "./constants.js"
import { request, toast, messageOf } from "./api.js"
import { setBusy } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { state } from "./store.js"
import { unreadFocusRows } from "./focus-read.js"
import { requestNotificationPermission } from "./unread-notify.js"

const focusHooks = { refreshCounts: () => {}, syncTitle: () => {}, openTimeline: () => {}, openFocus: () => {} }

let renderFocusHook = () => {}

let refreshFocusHook = () => Promise.resolve(false)

export function wireFocusDelivery(hooks) {
  const source = hooks && typeof hooks === "object" ? hooks : {}
  if (typeof source.refreshCounts === "function") focusHooks.refreshCounts = source.refreshCounts
  if (typeof source.syncTitle === "function") focusHooks.syncTitle = source.syncTitle
  if (typeof source.openTimeline === "function") focusHooks.openTimeline = source.openTimeline
  if (typeof source.openFocus === "function") focusHooks.openFocus = source.openFocus
}

export function installFocusUnread(deps) {
  const source = deps && typeof deps === "object" ? deps : {}
  if (typeof source.renderFocus === "function") renderFocusHook = source.renderFocus
  if (typeof source.refreshFocus === "function") refreshFocusHook = source.refreshFocus
}

function focusUnreadTally() {
  return unreadFocusRows(Array.isArray(state.focus) ? state.focus : []).length
}

export function openTimelineAt(seq) {
  const value = numberOf(seq)
  if (value === null) return false
  focusHooks.openTimeline(Math.trunc(value))
  return true
}

function focusById(id) {
  const key = String(id ?? "").trim()
  if (key === "") return null
  const pool = Array.isArray(state.focus) ? state.focus : []
  return pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === key) || null
}

function markFocusAcked(item, at) {
  if (item === null || typeof item !== "object") return
  item.unread = false
  item.ackedAt = typeof at === "string" && at !== "" ? at : new Date().toISOString()
}

function ackStampOf(reply, id) {
  const item = reply && typeof reply === "object" && reply.item && typeof reply.item === "object" ? reply.item : null
  if (item === null || String(item.id ?? "") !== id) return ""
  return typeof item.ackedAt === "string" ? item.ackedAt : ""
}

function syncUnreadTally() {
  state.focusUnread = focusUnreadTally()
  focusHooks.syncTitle()
}

const ackBusy = new Set()

const localAcks = new Map()

let ackAllBusy = false

function ackStampFor(item) {
  const now = new Date().toISOString()
  if (item === null || typeof item !== "object" || typeof item.deliveredAt !== "string") return now
  const delivered = Date.parse(item.deliveredAt)
  const current = Date.parse(now)
  if (Number.isFinite(delivered) && Number.isFinite(current) && delivered > current) return item.deliveredAt
  return now
}

export function beginFocusAck(id) {
  const key = String(id ?? "").trim()
  if (key === "") return false
  const item = focusById(key)
  if (item === null) return false
  if (item.unread !== true) return true
  if (localAcks.has(key)) return true
  const at = ackStampFor(item)
  localAcks.set(key, { at, confirmedAt: null, wasUnread: true, prevAckedAt: item.ackedAt })
  item.unread = false
  item.ackedAt = at
  return true
}

function confirmFocusAckAt(key, stamp) {
  const entry = localAcks.get(key)
  const current = focusById(key)
  const at = typeof stamp === "string" && stamp !== "" ? stamp : entry !== undefined ? entry.at : new Date().toISOString()
  if (current !== null) markFocusAcked(current, at)
  if (entry !== undefined) {
    entry.at = at
    entry.confirmedAt = Date.now()
  } else if (current !== null) {
    localAcks.set(key, { at, confirmedAt: Date.now(), wasUnread: true, prevAckedAt: current.ackedAt })
  }
}

function rollbackFocusAck(key) {
  const entry = localAcks.get(key)
  if (entry === undefined) return
  localAcks.delete(key)
  const current = focusById(key)
  if (current === null) return
  current.unread = entry.wasUnread === true
  if (entry.prevAckedAt === undefined || entry.prevAckedAt === null) delete current.ackedAt
  else current.ackedAt = entry.prevAckedAt
}

export function reconcileFocusAcks(items, requestedAt) {
  const list = Array.isArray(items) ? items : []
  const requested = Number.isFinite(requestedAt) ? requestedAt : Date.now()
  const present = new Set()
  for (const item of list) {
    if (item === null || typeof item !== "object") continue
    const key = String(item.id ?? "").trim()
    if (key === "") continue
    present.add(key)
    const entry = localAcks.get(key)
    if (entry === undefined) continue
    if (entry.confirmedAt !== null && requested >= entry.confirmedAt) {
      localAcks.delete(key)
      continue
    }
    if (item.unread !== true) continue
    const delivered = typeof item.deliveredAt === "string" ? Date.parse(item.deliveredAt) : Number.NaN
    const acked = Date.parse(entry.at)
    if (Number.isFinite(delivered) && Number.isFinite(acked) && delivered > acked) {
      localAcks.delete(key)
      continue
    }
    item.unread = false
    item.ackedAt = entry.at
  }
  for (const key of [...localAcks.keys()]) {
    if (!present.has(key)) localAcks.delete(key)
  }
  return list
}

export async function ackFocusItem(id) {
  const key = String(id ?? "").trim()
  if (key === "") return false
  const item = focusById(key)
  if (item !== null && item.unread !== true && !localAcks.has(key)) return true
  if (ackBusy.has(key)) return false
  ackBusy.add(key)
  if (!localAcks.has(key)) beginFocusAck(key)
  renderFocusHook()
  syncUnreadTally()
  try {
    const reply = await request(`${FOCUS_API}/${encodeURIComponent(key)}/ack`, { method: "POST" })
    confirmFocusAckAt(key, ackStampOf(reply, key))
    renderFocusHook()
    syncUnreadTally()
    focusHooks.refreshCounts()
    return true
  } catch {
    rollbackFocusAck(key)
    renderFocusHook()
    syncUnreadTally()
    return false
  } finally {
    ackBusy.delete(key)
  }
}

export async function ackAllUnread(button) {
  const unread = unreadFocusRows(Array.isArray(state.focus) ? state.focus : [])
  if (unread.length === 0) return true
  if (ackAllBusy) return false
  void requestNotificationPermission()
  ackAllBusy = true
  setBusy(button, true)
  const ids = unread.map((item) => String(item.id))
  for (const id of ids) beginFocusAck(id)
  renderFocusHook()
  syncUnreadTally()
  try {
    const reply = await request(`${FOCUS_API}/ack`, { method: "POST" })
    const at = reply && typeof reply === "object" && typeof reply.ackedAt === "string" ? reply.ackedAt : ""
    for (const id of ids) confirmFocusAckAt(id, at)
    renderFocusHook()
    syncUnreadTally()
    focusHooks.refreshCounts()
    void refreshFocusHook()
    return true
  } catch (error) {
    for (const id of ids) rollbackFocusAck(id)
    renderFocusHook()
    syncUnreadTally()
    toast(t("focus.failed-to-mark-all-as-read-0", [messageOf(error)]))
    return false
  } finally {
    ackAllBusy = false
    setBusy(button, false)
  }
}

export async function acknowledgeUnreadItem(id, button) {
  const asked = requestNotificationPermission()
  setBusy(button, true)
  let acked = false
  try {
    acked = await ackFocusItem(id)
  } finally {
    setBusy(button, false)
  }
  await asked
  return acked
}
