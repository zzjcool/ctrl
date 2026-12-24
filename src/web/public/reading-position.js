import { api } from "./api.js"
import { state, els } from "./store.js"
import { scrollToBottom, stopStickToBottom, updateJumpPill } from "./scroll.js"
import { holdEarlierForRestore, releaseEarlierHold } from "./timeline-earlier.js"
import { setInitialTimelineAround } from "./timeline.js"
import { setWorkVisibilityHook } from "./work.js"
import { captureReadingPosition, chooseReadingPosition, emptyReadingPosition, normalizeReadingPosition, pickRowForAnchor, positionKey, resolveReadingTarget } from "./reading-anchor.js"

const READING_POSITION_PATH = "/reading-position"
const POSITION_CACHE_KEY = "ctrl.readingPosition.v1"
const DEVICE_KEY = "ctrl.deviceId.v1"
const TAB_KEY = "ctrl.tabId.v1"
export const REPORT_DEBOUNCE_MS = 420
const RETRY_BASE_MS = 1500
const RETRY_MAX_MS = 15000
const RESTORE_TIMEOUT_MS = 1400
const RESTORE_KEEPER_MS = 2600
const PROGRAMMATIC_GUARD_MS = 160
const MAX_ORIGIN_CHARS = 64
const NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "])

let wired = false
let prepared = false
let initialPromise = null
let initialPosition = null
let selfOrigin = { deviceId: "", tabId: "" }
let current = null
let desired = null
let baselineKey = ""
let appliedKey = ""
let knownRevision = 0
let lastRevision = 0
let reportTimer = 0
let sendTimer = 0
let sendInFlight = false
let sendAgain = false
let retryStep = 0
let conflictRetries = 0
let userIntent = false
let programmaticUntil = 0
let restoring = false
let restoreKeeper = null
let restoreObserver = null
let restoreRaf = 0
let restoreLoadHandler = null

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

function randomId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  } catch {}
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function storageOf(kind) {
  try {
    if (typeof window === "undefined") return null
    return kind === "local" ? window.localStorage : window.sessionStorage
  } catch {
    return null
  }
}

function storageGet(kind, key) {
  try {
    const store = storageOf(kind)
    return store ? store.getItem(key) : null
  } catch {
    return null
  }
}

function storageSet(kind, key, value) {
  try {
    const store = storageOf(kind)
    if (store) store.setItem(key, value)
  } catch {}
}

function ensureOrigin() {
  if (selfOrigin.deviceId !== "") return selfOrigin
  let device = storageGet("local", DEVICE_KEY)
  if (!device) {
    device = randomId().slice(0, MAX_ORIGIN_CHARS)
    storageSet("local", DEVICE_KEY, device)
  }
  let tab = storageGet("session", TAB_KEY)
  if (!tab) {
    tab = randomId().slice(0, MAX_ORIGIN_CHARS)
    storageSet("session", TAB_KEY, tab)
  }
  selfOrigin = { deviceId: String(device).slice(0, MAX_ORIGIN_CHARS), tabId: String(tab).slice(0, MAX_ORIGIN_CHARS) }
  return selfOrigin
}

function readCache() {
  const raw = storageGet("local", POSITION_CACHE_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    const position = normalizeReadingPosition(parsed)
    if (!position) return null
    return { ...position, pending: parsed && parsed.pending === true }
  } catch {
    return null
  }
}

function writeCache(position, pending) {
  if (!position) return
  const record = {
    sessionId: position.sessionId,
    revision: position.revision,
    anchor: position.anchor,
    atBottom: position.atBottom,
    scrollRatio: position.scrollRatio,
    updatedAt: position.updatedAt,
    origin: position.origin,
    pending: pending === true,
  }
  storageSet("local", POSITION_CACHE_KEY, JSON.stringify(record))
}

function rectTop(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return null
  const rect = node.getBoundingClientRect()
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.height)) return null
  return rect
}

function markProgrammatic() {
  programmaticUntil = nowMs() + PROGRAMMATIC_GUARD_MS
  if (typeof window !== "undefined" && window && typeof window.__ctrlReadingProgrammatic === "function") {
    window.__ctrlReadingProgrammatic()
  }
}

export function noteProgrammaticScroll() {
  programmaticUntil = nowMs() + PROGRAMMATIC_GUARD_MS
}

function setTimelineTop(timeline, value) {
  if (!timeline || !Number.isFinite(value)) return
  const style = timeline.style
  const previous = style && typeof style.scrollBehavior === "string" ? style.scrollBehavior : ""
  if (style && typeof style === "object") style.scrollBehavior = "auto"
  markProgrammatic()
  timeline.scrollTop = Math.max(0, value)
  if (style && typeof style === "object") style.scrollBehavior = previous
  state.lastTimelineScrollTop = timeline.scrollTop
}

function stopRestoreLoop() {
  if (restoreRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(restoreRaf)
  restoreRaf = 0
  if (restoreObserver && typeof restoreObserver.disconnect === "function") restoreObserver.disconnect()
  restoreObserver = null
  if (restoreLoadHandler && els.rows && typeof els.rows.removeEventListener === "function") els.rows.removeEventListener("load", restoreLoadHandler, true)
  restoreLoadHandler = null
  restoreKeeper = null
}

function finishRestore() {
  restoring = false
  stopRestoreLoop()
}

function alignKeeper() {
  if (!restoreKeeper || !restoring) return
  const timeline = els.timeline
  if (!timeline) return
  let node = restoreKeeper.node
  if (!node || node.isConnected === false) {
    const picked = pickRowForAnchor(els.rows, restoreKeeper.seq)
    if (picked.kind !== "row" || !picked.exact) {
      finishRestore()
      return
    }
    node = picked.info.node
    restoreKeeper.node = node
  }
  const rect = rectTop(node)
  if (!rect) return
  const box = typeof timeline.getBoundingClientRect === "function" ? timeline.getBoundingClientRect() : null
  if (!box || !Number.isFinite(box.top)) return
  const delta = rect.top - box.top + restoreKeeper.offsetRatio * rect.height
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.25) return
  setTimelineTop(timeline, Number(timeline.scrollTop) + delta)
  state.lastTimelineScrollTop = timeline.scrollTop
}

function restoreTick() {
  restoreRaf = 0
  if (!restoring || !restoreKeeper) return
  if (nowMs() >= restoreKeeper.deadline) {
    finishRestore()
    return
  }
  alignKeeper()
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") restoreRaf = window.requestAnimationFrame(restoreTick)
}

function startRestoreKeeper(target) {
  restoreKeeper = { node: target.node, seq: target.seq, offsetRatio: target.offsetRatio, deadline: nowMs() + RESTORE_KEEPER_MS }
  if (typeof ResizeObserver === "function") {
    restoreObserver = new ResizeObserver(() => alignKeeper())
    if (els.rows && typeof restoreObserver.observe === "function") restoreObserver.observe(els.rows)
    if (els.timeline && typeof restoreObserver.observe === "function") restoreObserver.observe(els.timeline)
  }
  if (els.rows && typeof els.rows.addEventListener === "function") {
    restoreLoadHandler = () => alignKeeper()
    els.rows.addEventListener("load", restoreLoadHandler, true)
  }
  if (typeof document !== "undefined" && document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
    document.fonts.ready.then(() => alignKeeper())
  }
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") restoreRaf = window.requestAnimationFrame(restoreTick)
}

function applyPositionToTimeline(position) {
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows) return false
  finishRestore()
  restoring = true
  markProgrammatic()
  if (position.atBottom) {
    releaseEarlierHold()
    state.stickToBottom = true
    state.pendingNewCount = 0
    scrollToBottom()
    updateJumpPill()
    appliedKey = positionKey(position)
    restoring = false
    return true
  }
  stopStickToBottom()
  state.pendingNewCount = 0
  updateJumpPill()
  holdEarlierForRestore()
  const target = resolveReadingTarget(timeline, rows, position)
  if (target.kind === "bottom") {
    releaseEarlierHold()
    state.stickToBottom = true
    scrollToBottom()
    updateJumpPill()
    appliedKey = positionKey(position)
    restoring = false
    return true
  }
  setTimelineTop(timeline, target.scrollTop)
  state.lastTimelineScrollTop = timeline.scrollTop
  appliedKey = positionKey(position)
  if (target.kind === "anchor") startRestoreKeeper(target)
  else restoring = false
  return true
}

function readPositionForApply(position) {
  if (!position) return
  current = position
  lastRevision = Math.max(lastRevision, position.revision)
  baselineKey = positionKey(position)
  appliedKey = baselineKey
}

export function prepareReadingPosition() {
  if (initialPromise) return initialPromise
  ensureOrigin()
  initialPromise = (async () => {
    let serverRaw = null
    try {
      serverRaw = await api(READING_POSITION_PATH, { timeoutMs: RESTORE_TIMEOUT_MS })
    } catch {
      serverRaw = null
    }
    const server = normalizeReadingPosition(serverRaw)
    const localRaw = readCache()
    const chosen = chooseReadingPosition(server, localRaw)
    knownRevision = server ? server.revision : 0
    current = chosen.position
    lastRevision = chosen.position.revision
    initialPosition = chosen.position
    prepared = true
    const pendingLocal = Boolean(localRaw && localRaw.pending === true)
    if (chosen.source === "server" && server) writeCache(server, false)
    if (chosen.source === "local" && (pendingLocal || !server || server.revision === 0 || chosen.position.revision > server.revision)) {
      const outgoing = { ...chosen.position, revision: knownRevision }
      desired = outgoing
      writeCache(chosen.position, true)
      scheduleSend(30)
    }
    const around = chosen.position && !chosen.position.atBottom && chosen.position.anchor ? chosen.position.anchor.seq : null
    setInitialTimelineAround(around)
    return chosen.position
  })()
  return initialPromise
}

export function applyInitialReadingPosition() {
  if (!prepared || !initialPosition) return false
  const position = initialPosition
  initialPosition = null
  readPositionForApply(position)
  if (position.atBottom) return false
  return applyPositionToTimeline(position)
}

function editingTarget(target) {
  if (!target || typeof target.closest !== "function") return false
  return Boolean(target.closest("input, textarea, [contenteditable]"))
}

function selectionActive() {
  try {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return false
    return String(window.getSelection() || "").trim() !== ""
  } catch {
    return false
  }
}

function scheduleReport() {
  if (reportTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(reportTimer)
  reportTimer = window.setTimeout(commitCapture, REPORT_DEBOUNCE_MS)
}

function markInput(event, schedule) {
  if (!event || event.isTrusted !== true) return
  if (restoring) finishRestore()
  releaseEarlierHold()
  userIntent = true
  if (schedule) scheduleReport()
}

function onTimelineScroll() {
  if (restoring) return
  if (!userIntent) return
  if (nowMs() < programmaticUntil) return
  scheduleReport()
}

function onTimelineInput(event) {
  markInput(event, event.type === "wheel" || event.type === "touchmove")
}

function onTimelinePointer(event) {
  markInput(event, false)
}

function onDocumentKey(event) {
  if (!event || event.isTrusted !== true) return
  if (editingTarget(event.target)) return
  if (!NAV_KEYS.has(String(event.key))) return
  if (els.timeline && els.timeline.classList && els.timeline.classList.contains("is-booting")) return
  markInput(event, true)
}

function onJumpClick(event) {
  const target = event && event.target && typeof event.target.closest === "function" ? event.target : null
  if (!target) return
  const pill = target.closest("#jump-pill")
  if (!pill) return
  markInput(event, true)
}

function commitCapture() {
  reportTimer = 0
  if (restoring || !prepared || !state.loaded) return
  if (state.auth && state.auth.locked === true) return
  const active = typeof document !== "undefined" ? document.activeElement : null
  if (editingTarget(active) || selectionActive()) {
    userIntent = false
    return
  }
  const captured = captureReadingPosition(els.timeline, els.rows)
  if (!captured) return
  userIntent = false
  const position = {
    sessionId: current ? current.sessionId : "main",
    revision: knownRevision,
    anchor: captured.anchor,
    atBottom: captured.atBottom,
    scrollRatio: captured.scrollRatio,
    updatedAt: current ? current.updatedAt : null,
    origin: ensureOrigin(),
  }
  appliedKey = positionKey(position)
  if (positionKey(position) === baselineKey && !desired) return
  desired = { ...position, origin: ensureOrigin() }
  writeCache(position, true)
  scheduleSend(0)
}

function payloadOf(position) {
  return {
    revision: knownRevision,
    anchor: position.anchor,
    atBottom: position.atBottom,
    scrollRatio: position.scrollRatio,
    origin: position.origin || ensureOrigin(),
  }
}

function scheduleSend(delay) {
  if (sendTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(sendTimer)
  sendTimer = window.setTimeout(() => {
    sendTimer = 0
    void flushSend(false)
  }, Math.max(0, delay))
}

function applySendSuccess(position, sentKey) {
  knownRevision = Math.max(knownRevision, position.revision)
  lastRevision = knownRevision
  current = position
  writeCache(position, false)
  retryStep = 0
  conflictRetries = 0
  if (desired && positionKey(desired) !== positionKey(position) && positionKey(desired) !== sentKey) {
    writeCache(desired, true)
    return
  }
  baselineKey = positionKey(position)
  appliedKey = positionKey(position)
  if (desired && positionKey(desired) === positionKey(position)) desired = null
}

function handleSendError(error, sentKey) {
  const position = error && error.data ? normalizeReadingPosition(error.data.position) : null
  if (error && error.status === 409 && position) {
    knownRevision = Math.max(knownRevision, position.revision)
    current = position
    conflictRetries += 1
    if (desired && conflictRetries <= 2) {
      scheduleSend(0)
      return
    }
    retryStep += 1
  } else {
    retryStep += 1
  }
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, retryStep - 1))
  if (desired && positionKey(desired) === sentKey) writeCache(desired, true)
  scheduleSend(delay)
}

async function flushSend(keepalive) {
  if (sendInFlight) {
    sendAgain = true
    return
  }
  if (!desired) return
  const position = desired
  const sentKey = positionKey(position)
  const body = payloadOf(position)
  sendInFlight = true
  sendAgain = false
  try {
    let raw
    if (keepalive && typeof fetch === "function") {
      const response = await fetch(`/api/v1/agent${READING_POSITION_PATH}`, {
        method: "PUT",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        keepalive: true,
        credentials: "same-origin",
      })
      raw = await response.json()
      if (response.status === 409) {
        const conflict = new Error("revision conflict")
        conflict.status = 409
        conflict.data = raw
        throw conflict
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
    } else {
      raw = await api(READING_POSITION_PATH, { method: "PUT", body, timeoutMs: 5000 })
    }
    const positionResult = normalizeReadingPosition(raw)
    if (positionResult) applySendSuccess(positionResult, sentKey)
    else scheduleSend(RETRY_BASE_MS)
  } catch (error) {
    handleSendError(error, sentKey)
  } finally {
    sendInFlight = false
    if (sendAgain && desired) {
      sendAgain = false
      scheduleSend(0)
    }
  }
}

function noteRemotePosition(raw) {
  const position = normalizeReadingPosition(raw)
  if (!position || position.revision <= 0 || position.revision <= knownRevision) return
  const origin = position.origin
  if (origin.deviceId === selfOrigin.deviceId && origin.tabId === selfOrigin.tabId) return
  knownRevision = position.revision
  lastRevision = Math.max(lastRevision, position.revision)
  if (desired || restoring) return
  current = position
  baselineKey = positionKey(position)
  writeCache(position, false)
}

export function noteReadingStream(position) {
  noteRemotePosition(position)
}

export function noteReadingSnapshot(position) {
  if (!position) return
  noteRemotePosition(position)
}

export async function restoreReadingPositionOnReturn() {
  if (!prepared || !state.loaded || (state.auth && state.auth.locked === true)) return false
  if (typeof document !== "undefined" && document.hidden === true) return false
  if (restoring || sendInFlight || desired) {
    if (desired) scheduleSend(0)
    return false
  }
  let serverRaw = null
  try {
    serverRaw = await api(READING_POSITION_PATH, { timeoutMs: RESTORE_TIMEOUT_MS })
  } catch {
    return false
  }
  const server = normalizeReadingPosition(serverRaw)
  if (!server) return false
  const localRaw = readCache()
  const chosen = chooseReadingPosition(server, localRaw)
  if (chosen.source !== "server") return false
  const position = chosen.position
  if (position.revision <= 0) return false
  knownRevision = Math.max(knownRevision, position.revision)
  if (positionKey(position) === appliedKey) {
    current = position
    baselineKey = positionKey(position)
    return false
  }
  const applied = applyPositionToTimeline(position)
  if (applied) {
    current = position
    lastRevision = position.revision
    baselineKey = positionKey(position)
    writeCache(position, false)
  }
  return applied
}

export function wireReadingPosition() {
  if (wired) return
  wired = true
  ensureOrigin()
  if (typeof window !== "undefined") {
    window.__ctrlReadingProgrammatic = noteProgrammaticScroll
    window.addEventListener("online", () => {
      if (desired) scheduleSend(0)
    })
    window.addEventListener("pagehide", () => {
      if (desired) void flushSend(true)
    })
    window.addEventListener("popstate", () => {
      if (typeof location !== "undefined" && (location.hash === "" || location.hash === "#/")) void restoreReadingPositionOnReturn()
    })
    window.addEventListener("hashchange", () => {
      if (typeof location !== "undefined" && (location.hash === "" || location.hash === "#/")) void restoreReadingPositionOnReturn()
    })
    window.addEventListener("beforeunload", () => {
      if (desired) writeCache(desired, true)
    })
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("keydown", onDocumentKey)
    document.addEventListener("click", onJumpClick)
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && desired) void flushSend(true)
    })
  }
  setWorkVisibilityHook((page) => {
    if (page === "") void restoreReadingPositionOnReturn()
  })
  const timeline = els.timeline
  if (timeline && typeof timeline.addEventListener === "function") {
    timeline.addEventListener("scroll", onTimelineScroll, { passive: true })
    timeline.addEventListener("wheel", onTimelineInput, { passive: true })
    timeline.addEventListener("touchmove", onTimelineInput, { passive: true })
    timeline.addEventListener("pointerdown", onTimelinePointer, { passive: true })
  }
}

