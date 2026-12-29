import { normalizeReadingPosition, positionKey } from "./reading-anchor.js"

export const LEADER_HOLD_MS = 900
export const FOLLOW_RETRY_MS = 250
export const BROADCAST_CHANNEL = "ctrl.reading.position"
export const BROADCAST_TYPE = "reading.position"

export function extendLeaderUntil(now, previous) {
  const base = Number.isFinite(now) ? now : 0
  const prev = Number.isFinite(previous) ? previous : 0
  return Math.max(prev, base + LEADER_HOLD_MS)
}

function parseUpdatedMs(value) {
  if (typeof value !== "string" || value === "") return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function classifyRemotePosition(raw, state) {
  const position = normalizeReadingPosition(raw)
  if (!position) return { kind: "invalid" }
  const source = state && typeof state.source === "string" ? state.source : "sse"
  const broadcast = source === "broadcast" || source === "storage"
  const selfOrigin = state && state.selfOrigin ? state.selfOrigin : { deviceId: "", tabId: "" }
  const origin = position.origin
  const selfClientId = state && typeof state.selfClientId === "string" ? state.selfClientId : ""
  const knownEpoch = state && Number.isInteger(state.knownEpoch) ? state.knownEpoch : 0
  const frameEpoch = position.ownerEpoch
  const selfByOrigin = origin.deviceId !== "" && origin.deviceId === selfOrigin.deviceId && origin.tabId === selfOrigin.tabId
  const selfByOwner = selfClientId !== "" && position.ownerId !== "" && position.ownerId === selfClientId
  if ((selfByOrigin || selfByOwner) && frameEpoch <= knownEpoch) return { kind: "self" }
  if (frameEpoch < knownEpoch) return { kind: "stale" }
  if (state && typeof state.sessionId === "string" && state.sessionId !== "" && position.sessionId !== state.sessionId) return { kind: "wrong-session" }
  if (!broadcast && position.revision <= 0) return { kind: "invalid" }
  const known = Number.isFinite(state && state.knownRevision) ? state.knownRevision : 0
  if (position.revision < known) return { kind: "stale" }
  const knownUpdatedMs = parseUpdatedMs(state && state.knownUpdatedAt)
  const positionUpdatedMs = parseUpdatedMs(position.updatedAt)
  const olderTimestamp = knownUpdatedMs !== null && positionUpdatedMs !== null && positionUpdatedMs < knownUpdatedMs
  const key = positionKey(position)
  const appliedKey = state && typeof state.appliedKey === "string" ? state.appliedKey : ""
  const baselineKey = state && typeof state.baselineKey === "string" ? state.baselineKey : ""
  const knownOwnerId = state && typeof state.ownerId === "string" ? state.ownerId : ""
  const knownOwnerActive = Boolean(state && state.ownerActive === true)
  const ownerChanged = frameEpoch > knownEpoch || (frameEpoch === knownEpoch && (position.ownerId !== knownOwnerId || position.ownerActive !== knownOwnerActive))
  if (ownerChanged) return { kind: "accept", position, key, broadcast, ownerOnly: position.revision === known }
  if (position.revision === known) {
    if (olderTimestamp) return { kind: "stale" }
    if (!broadcast) return { kind: "duplicate" }
    if (key === appliedKey || key === baselineKey) return { kind: "duplicate" }
    const stamp = Number.isFinite(state && state.broadcastAt) ? state.broadcastAt : 0
    const lastStamp = Number.isFinite(state && state.lastBroadcastAt) ? state.lastBroadcastAt : 0
    if (stamp > 0 && lastStamp > 0 && stamp < lastStamp) return { kind: "stale" }
    return { kind: "provisional", position, key, broadcast: true }
  }
  return { kind: "accept", position, key, broadcast }
}

export function editingTarget(target) {
  if (!target || typeof target.closest !== "function") return false
  return Boolean(target.closest("input, textarea, [contenteditable]"))
}

export function selectionActive() {
  try {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return false
    return String(window.getSelection() || "").trim() !== ""
  } catch {
    return false
  }
}

export function previewSurfaceOpen(doc) {
  if (!doc) return false
  const panel = typeof doc.getElementById === "function" ? doc.getElementById("preview-panel") : null
  return Boolean(panel && panel.hidden === false && panel.classList && panel.classList.contains("is-open"))
}

export function overlaySurfaceOpen(doc) {
  if (!doc) return false
  const body = doc.body
  if (body && body.classList && (body.classList.contains("panel-open") || body.classList.contains("sheet-open") || body.classList.contains("preview-sheet-open"))) return true
  if (typeof doc.querySelector === "function" && doc.querySelector('[role="dialog"][aria-modal="true"]:not([hidden])')) return true
  return false
}

export function followBlockedReason(state) {
  const s = state && typeof state === "object" ? state : {}
  if (s.prepared !== true) return "unprepared"
  if (s.loaded !== true) return "unloaded"
  if (s.locked === true) return "locked"
  if (s.hidden === true) return "hidden"
  if (s.hasTimeline !== true) return "timeline"
  if (s.localOverride === true) return "local"
  if (s.restoring === true) return "restoring"
  if (s.desired === true) return "desired"
  if (s.sendInFlight === true) return "sending"
  if (s.editing === true) return "editing"
  if (s.selecting === true) return "selection"
  if (s.pointerDown === true) return "pointer"
  if (s.previewOpen === true) return "preview"
  if (s.overlayOpen === true) return "overlay"
  const now = Number.isFinite(s.now) ? s.now : 0
  const leader = Number.isFinite(s.leaderUntil) ? s.leaderUntil : 0
  if (leader > now) return "leader"
  return ""
}

export function followInterruptedReason(state) {
  const s = state && typeof state === "object" ? state : {}
  if (s.prepared !== true || s.loaded !== true || s.locked === true || s.hasTimeline !== true) return "cancel"
  if (s.hidden === true) return "finish"
  if (s.localOverride === true || s.restoring === true || s.desired === true || s.sendInFlight === true) return "cancel"
  if (s.editing === true || s.selecting === true || s.pointerDown === true || s.previewOpen === true || s.overlayOpen === true) return "cancel"
  const now = Number.isFinite(s.now) ? s.now : 0
  const leader = Number.isFinite(s.leaderUntil) ? s.leaderUntil : 0
  if (leader > now) return "cancel"
  return "continue"
}

export function followReady(state) {
  return followBlockedReason(state) === ""
}

export function parseBroadcastMessage(raw) {
  let data = raw
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!data || typeof data !== "object" || data.type !== BROADCAST_TYPE) return null
  const position = normalizeReadingPosition(data.position)
  if (!position) return null
  const broadcastAt = Number.isFinite(data.broadcastAt) ? data.broadcastAt : 0
  return { position, broadcastAt }
}

export function createBroadcastBridge(options = {}) {
  const Channel = options.Channel !== undefined ? options.Channel : typeof BroadcastChannel !== "undefined" ? BroadcastChannel : null
  const name = typeof options.name === "string" && options.name !== "" ? options.name : BROADCAST_CHANNEL
  const onPosition = typeof options.onPosition === "function" ? options.onPosition : () => {}
  let channel = null

  function open() {
    if (channel !== null || typeof Channel !== "function") return false
    try {
      channel = new Channel(name)
      if (typeof channel.unref === "function") channel.unref()
      channel.onmessage = (event) => {
        const parsed = parseBroadcastMessage(event && event.data !== undefined ? event.data : event)
        if (parsed) onPosition(parsed.position, { source: "broadcast", broadcastAt: parsed.broadcastAt })
      }
      return true
    } catch {
      channel = null
      return false
    }
  }

  function post(position, extra = {}) {
    if (channel === null) return false
    const normalized = normalizeReadingPosition(position)
    if (!normalized) return false
    const broadcastAt = Number.isFinite(extra.broadcastAt) ? extra.broadcastAt : Date.now()
    try {
      channel.postMessage({ type: BROADCAST_TYPE, position: normalized, broadcastAt })
      return true
    } catch {
      return false
    }
  }

  function close() {
    if (channel === null) return
    try {
      channel.close()
    } catch {}
    channel = null
  }

  return { open, post, close, supported: typeof Channel === "function", active: () => channel !== null }
}
