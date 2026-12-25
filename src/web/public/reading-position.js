import { api } from "./api.js"
import { state, els } from "./store.js"
import { scrollToBottom, stopStickToBottom, updateJumpPill } from "./scroll.js"
import { holdEarlierForRestore, releaseEarlierHold } from "./timeline-earlier.js"
import { setInitialTimelineAround } from "./timeline.js"
import { setWorkVisibilityHook } from "./work.js"
import { captureReadingPosition, chooseReadingPosition, emptyReadingPosition, normalizeReadingPosition, pickRowForAnchor, positionKey, resolveReadingTarget } from "./reading-anchor.js"
import { FOLLOW_RETRY_MS, classifyRemotePosition, createBroadcastBridge, extendLeaderUntil, followBlockedReason, overlaySurfaceOpen, previewSurfaceOpen } from "./reading-follow.js"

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
let programmaticUntil = 0, programmaticTop = null
let restoring = false
let restoreKeeper = null
let restoreObserver = null
let restoreRaf = 0
let restoreLoadHandler = null
let pendingRemote = null
let localHold = false, leaderUntil = 0
let pointerDown = false
let pointerMoved = false
let lastBroadcastAt = 0
let broadcastBridge = null
let followTimer = 0
let resyncPromise = null
let scrollFrame = 0
let pendingScrollEvent = null
let pendingScrollTrusted = false
let pendingScrollUntrusted = false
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
}
export function noteProgrammaticScroll(top) {
  programmaticUntil = nowMs() + PROGRAMMATIC_GUARD_MS
  if (typeof top === "number" && Number.isFinite(top)) {
    programmaticTop = top
    return
  }
  if (els.timeline && typeof els.timeline.scrollTop === "number") programmaticTop = els.timeline.scrollTop
}
function setTimelineTop(timeline, value) {
  if (!timeline || !Number.isFinite(value)) return
  const style = timeline.style
  const previous = style && typeof style.scrollBehavior === "string" ? style.scrollBehavior : ""
  if (style && typeof style === "object") style.scrollBehavior = "auto"
  markProgrammatic()
  const next = Math.max(0, value)
  timeline.scrollTop = next
  if (style && typeof style === "object") style.scrollBehavior = previous
  state.lastTimelineScrollTop = programmaticTop = next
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
function applyPositionToTimeline(position, options) {
  const timeline = els.timeline
  const rows = els.rows
  if (!timeline || !rows) return false
  const keep = !options || options.keeper !== false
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
  appliedKey = positionKey(position)
  if (target.kind === "anchor" && keep) startRestoreKeeper(target)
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
    if (pendingRemote && pendingRemote.revision <= Math.max(knownRevision, chosen.position.revision)) {
      pendingRemote = null
      clearFollowTimer()
    }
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
  const applied = position.atBottom ? false : applyPositionToTimeline(position)
  if (pendingRemote) flushRemote()
  return applied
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

function clearFollowTimer() {
  if (!followTimer) return
  if (typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(followTimer)
  followTimer = 0
}

function scheduleFollowRetry(delay) {
  if (!pendingRemote || followTimer) return
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  followTimer = window.setTimeout(() => {
    followTimer = 0
    flushRemote()
  }, Math.max(0, delay))
}

function followStateNow() {
  const active = typeof document !== "undefined" ? document.activeElement : null
  const hidden = typeof document !== "undefined" && document.hidden === true
  return {
    prepared,
    loaded: state.loaded === true,
    locked: Boolean(state.auth && state.auth.locked === true),
    hidden,
    hasTimeline: Boolean(els.timeline && els.rows),
    localOverride: localHold || pendingScrollUntrusted,
    restoring,
    desired: Boolean(desired),
    sendInFlight,
    editing: editingTarget(active),
    selecting: selectionActive(),
    pointerDown,
    previewOpen: typeof document === "undefined" ? false : previewSurfaceOpen(document),
    overlayOpen: typeof document === "undefined" ? false : overlaySurfaceOpen(document),
    now: nowMs(),
    leaderUntil,
  }
}

function applyRemotePosition(position, options) {
  if (!position) return false
  const key = positionKey(position)
  if (key === appliedKey && key === baselineKey) {
    current = position
    knownRevision = Math.max(knownRevision, position.revision)
    lastRevision = Math.max(lastRevision, position.revision)
    if (!desired && !sendInFlight) writeCache(position, false)
    return false
  }
  const applied = applyPositionToTimeline(position, options || { keeper: false })
  if (!applied) return false
  current = position
  knownRevision = Math.max(knownRevision, position.revision)
  lastRevision = Math.max(lastRevision, position.revision)
  baselineKey = positionKey(position)
  appliedKey = baselineKey
  writeCache(position, false)
  return true
}

function flushRemote() {
  if (!pendingRemote) return false
  const blocked = followBlockedReason(followStateNow())
  if (blocked !== "") {
    if (blocked === "leader") scheduleFollowRetry(Math.max(40, Math.ceil(leaderUntil - nowMs()) + 30))
    else if (blocked === "restoring") scheduleFollowRetry(FOLLOW_RETRY_MS)
    return false
  }
  clearFollowTimer()
  const position = pendingRemote
  pendingRemote = null
  if (positionKey(position) === appliedKey && positionKey(position) === baselineKey) {
    applyRemotePosition(position, { keeper: false })
    return false
  }
  const applied = applyRemotePosition(position, { keeper: false })
  if (!applied) pendingRemote = position
  return applied
}

function handleRemotePosition(raw, meta = {}) {
  const source = typeof meta.source === "string" ? meta.source : "sse"
  const sessionId = current && typeof current.sessionId === "string" ? current.sessionId : "main"
  const decision = classifyRemotePosition(raw, {
    selfOrigin,
    sessionId,
    knownRevision,
    appliedKey,
    baselineKey,
    source,
    broadcastAt: meta.broadcastAt,
    lastBroadcastAt,
  })
  if (decision.kind !== "accept" && decision.kind !== "provisional") return false
  const accepted = decision.position
  if (decision.broadcast) lastBroadcastAt = Math.max(0, Number.isFinite(meta.broadcastAt) ? meta.broadcastAt : 0)
  else lastBroadcastAt = 0
  if (accepted.revision > knownRevision) {
    knownRevision = accepted.revision
    lastRevision = Math.max(lastRevision, accepted.revision)
  }
  if (!desired && !sendInFlight) writeCache(accepted, false)
  pendingRemote = accepted
  return flushRemote()
}

function broadcastPosition(position) {
  if (!broadcastBridge) return
  broadcastBridge.post(position, { broadcastAt: Date.now() })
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
  programmaticUntil = 0
  localHold = false
  programmaticTop = null
  leaderUntil = extendLeaderUntil(nowMs(), leaderUntil)
  if (schedule) scheduleReport()
}

function processTimelineScroll(event) {
  pendingScrollUntrusted = false
  if (restoring) return
  if (!userIntent) {
    const top = els.timeline ? Number(els.timeline.scrollTop) : 0
    if (programmaticTop !== null && Math.abs(top - programmaticTop) < 0.5) programmaticTop = null
    else if (nowMs() >= programmaticUntil && event && event.isTrusted === false) localHold = true
    return
  }
  if (nowMs() < programmaticUntil) return
  programmaticTop = null
  if (pointerDown) pointerMoved = true
  leaderUntil = extendLeaderUntil(nowMs(), leaderUntil)
  scheduleReport()
}

function onTimelineScroll(event) {
  if (restoring) return
  const trusted = Boolean(event && event.isTrusted === true)
  if (!trusted) pendingScrollUntrusted = true
  pendingScrollTrusted = pendingScrollEvent === null ? trusted : pendingScrollTrusted && trusted
  pendingScrollEvent = event
  if (scrollFrame) return
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    const trustedNow = pendingScrollTrusted
    pendingScrollEvent = null
    processTimelineScroll({ isTrusted: trustedNow })
    return
  }
  scrollFrame = window.requestAnimationFrame(() => {
    scrollFrame = 0
    const trustedNow = pendingScrollTrusted
    pendingScrollEvent = null
    processTimelineScroll({ isTrusted: trustedNow })
  })
}

function onTimelineInput(event) {
  markInput(event, event.type === "wheel" || event.type === "touchmove")
}

function onTimelinePointer(event) {
  if (!event || event.isTrusted !== true) return
  pointerDown = true
  pointerMoved = false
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
  pendingRemote = null
  clearFollowTimer()
  leaderUntil = extendLeaderUntil(nowMs(), leaderUntil)
  desired = { ...position, origin: ensureOrigin() }
  writeCache(position, true)
  broadcastPosition(position)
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
  const previousKnown = knownRevision
  knownRevision = Math.max(knownRevision, position.revision)
  lastRevision = knownRevision
  current = position
  writeCache(position, false)
  retryStep = 0
  conflictRetries = 0
  if (pendingRemote && position.revision >= pendingRemote.revision) {
    pendingRemote = null
    clearFollowTimer()
  }
  if (desired && positionKey(desired) !== positionKey(position) && positionKey(desired) !== sentKey) {
    writeCache(desired, true)
    return
  }
  baselineKey = positionKey(position)
  appliedKey = positionKey(position)
  if (desired && positionKey(desired) === positionKey(position)) desired = null
  if (position.revision > previousKnown) broadcastPosition(position)
  if (pendingRemote) flushRemote()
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
    if (pendingRemote) flushRemote()
  }
}

export function noteReadingStream(position) {
  handleRemotePosition(position, { source: "sse" })
}

export function noteReadingSnapshot(position) {
  if (!position) return
  handleRemotePosition(position, { source: "snapshot" })
}
export function noteReadingStreamLive() {
  if (!prepared) return false
  if (typeof document !== "undefined" && document.hidden === true) return false
  void resyncReadingPosition({ force: false })
  return true
}
export async function resyncReadingPosition(options = {}) {
  const force = options && options.force === true
  if (!prepared || !state.loaded || (state.auth && state.auth.locked === true)) return false
  if (typeof document !== "undefined" && document.hidden === true) return false
  if (restoring || sendInFlight || desired) {
    if (desired) scheduleSend(0)
    return false
  }
  if (resyncPromise) return resyncPromise
  resyncPromise = (async () => {
    let serverRaw = null
    try {
      serverRaw = await api(READING_POSITION_PATH, { timeoutMs: RESTORE_TIMEOUT_MS })
    } catch {
      return false
    }
    const server = normalizeReadingPosition(serverRaw)
    if (!server || server.revision <= 0) return false
    const chosen = chooseReadingPosition(server, readCache())
    if (chosen.source !== "server") return false
    const position = chosen.position
    if (current && position.sessionId !== current.sessionId) return false
    if (position.revision < knownRevision) return false
    if (positionKey(position) === appliedKey) {
      knownRevision = Math.max(knownRevision, position.revision)
      current = position
      baselineKey = positionKey(position)
      if (!desired && !sendInFlight) writeCache(position, false)
      if (pendingRemote && pendingRemote.revision <= position.revision) {
        pendingRemote = null
        clearFollowTimer()
      }
      return false
    }
    if (position.revision > knownRevision) {
      knownRevision = position.revision
      lastRevision = Math.max(lastRevision, position.revision)
    }
    if (force && !restoring && !sendInFlight && !desired && typeof document !== "undefined" && document.hidden !== true) {
      pendingRemote = null
      clearFollowTimer()
      return applyRemotePosition(position, { keeper: true })
    }
    pendingRemote = position
    if (!desired && !sendInFlight) writeCache(position, false)
    return flushRemote()
  })()
  try {
    return await resyncPromise
  } finally {
    resyncPromise = null
  }
}
export async function restoreReadingPositionOnReturn() {
  return await resyncReadingPosition({ force: true })
}
export function wireReadingPosition() {
  if (wired) return
  wired = true
  ensureOrigin()
  broadcastBridge = createBroadcastBridge({ onPosition: (position, meta) => { handleRemotePosition(position, meta) } })
  broadcastBridge.open()
  if (typeof window !== "undefined") {
    window.__ctrlReadingProgrammatic = noteProgrammaticScroll
    window.addEventListener("online", () => {
      if (desired) scheduleSend(0)
      void resyncReadingPosition({ force: false })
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
    document.addEventListener("selectionchange", () => {
      if (!selectionActive()) flushRemote()
    })
    document.addEventListener("focusout", () => {
      if (pendingRemote) scheduleFollowRetry(0)
    })
    document.addEventListener("pointerup", () => {
      if (pointerDown && !pointerMoved) userIntent = false
      pointerDown = false
      if (pendingRemote) scheduleFollowRetry(0)
    })
    document.addEventListener("pointercancel", () => {
      if (pointerDown && !pointerMoved) userIntent = false
      pointerDown = false
      if (pendingRemote) scheduleFollowRetry(0)
    })
    document.addEventListener("click", () => {
      if (pendingRemote) scheduleFollowRetry(0)
    })
    document.addEventListener("keydown", () => {
      if (pendingRemote) scheduleFollowRetry(0)
    })
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        if (desired) void flushSend(true)
        return
      }
      void resyncReadingPosition({ force: false })
    })
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", (event) => {
      if (!event || event.key !== POSITION_CACHE_KEY) return
      const cached = readCache()
      if (cached) handleRemotePosition(cached, { source: "storage", broadcastAt: Date.now() })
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

