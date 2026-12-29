import { api } from "./api.js"
import { normalizeReadingPosition } from "./reading-anchor.js"
import { hasActiveOwner, leaseLive, ownershipFromPosition, ownershipTransition } from "./reading-owner-state.js"

export { hasActiveOwner, leaseLive, ownershipFromPosition } from "./reading-owner-state.js"

export const READING_POSITION_PATH = "/reading-position"
export const OWNER_LEASE_MS = 12000
export const OWNER_HEARTBEAT_MS = 4000
export const OWNER_CHECK_MS = 1000
export const MAX_ORIGIN_CHARS = 64
export const DEVICE_KEY = "ctrl.deviceId.v1"
export const TAB_KEY = "ctrl.tabId.v1"
export const POSITION_CACHE_KEY = "ctrl.readingPosition.v1"

let origin = { deviceId: "", tabId: "" }
let clientId = ""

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

export function ensureOrigin() {
  if (origin.deviceId !== "" && origin.tabId !== "") return origin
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
  origin = { deviceId: String(device).slice(0, MAX_ORIGIN_CHARS), tabId: String(tab).slice(0, MAX_ORIGIN_CHARS) }
  clientId = `${origin.deviceId}:${origin.tabId}`
  return origin
}

export function getOrigin() {
  return ensureOrigin()
}

export function getClientId() {
  ensureOrigin()
  return clientId
}

export function readCache() {
  const raw = storageGet("local", POSITION_CACHE_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    const position = normalizeReadingPosition(parsed)
    if (!position) return null
    const capturedAt = parsed && typeof parsed.capturedAt === "number" && Number.isFinite(parsed.capturedAt) ? parsed.capturedAt : null
    return { ...position, pending: parsed && parsed.pending === true, capturedAt }
  } catch {
    return null
  }
}

export function writeCache(position, pending, meta = {}) {
  if (!position) return
  const extra = meta && typeof meta === "object" ? meta : {}
  const capturedAt = extra.capturedAt !== undefined ? extra.capturedAt : pending === true ? position.localCapturedAt ?? null : null
  const record = {
    sessionId: position.sessionId,
    revision: position.revision,
    anchor: position.anchor,
    atBottom: position.atBottom,
    scrollRatio: position.scrollRatio,
    seenThroughSeq: position.seenThroughSeq === undefined ? null : position.seenThroughSeq,
    updatedAt: position.updatedAt,
    origin: position.origin,
    ownerId: position.ownerId,
    ownerEpoch: position.ownerEpoch,
    ownerSince: position.ownerSince,
    ownerHeartbeatAt: position.ownerHeartbeatAt,
    ownerLeaseExpiresAt: position.ownerLeaseExpiresAt,
    ownerActive: position.ownerActive === true,
    pending: pending === true,
    capturedAt: typeof capturedAt === "number" && Number.isFinite(capturedAt) ? capturedAt : null,
  }
  storageSet("local", POSITION_CACHE_KEY, JSON.stringify(record))
}

function errorPosition(error) {
  const raw = error && error.data && typeof error.data === "object" ? error.data.position : null
  return raw ? normalizeReadingPosition(raw) : null
}

async function postOwnership(body, keepalive) {
  if (keepalive && typeof fetch === "function") {
    const response = await fetch(`/api/v1/agent${READING_POSITION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
      credentials: "same-origin",
    })
    const raw = await response.json()
    if (response.status === 409) {
      const conflict = new Error("owner conflict")
      conflict.status = 409
      conflict.data = raw
      throw conflict
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return raw
  }
  return await api(READING_POSITION_PATH, { method: "POST", body, timeoutMs: 5000 })
}

function safeCall(fn, fallback) {
  if (typeof fn !== "function") return fallback
  try {
    return fn()
  } catch {
    return fallback
  }
}

function linkIsOwner(ctx, now = Date.now()) {
  return ctx.ownership.ownerId === ctx.selfId && leaseLive(ctx.ownership, now)
}

function applyIncoming(ctx, position, source) {
  const transition = ownershipTransition(ctx.ownership, ownershipFromPosition(position), ctx.selfId, Date.now())
  if (transition.stale) return transition
  ctx.ownership = transition.ownership
  const result = { ...transition, position, source }
  if (result.changed) ctx.onState(result)
  return result
}

function payloadBody(ctx, action, extra) {
  return { action, ownerId: ctx.selfId, ...(extra || {}) }
}

async function linkAcquire(ctx) {
  if (ctx.isLocked() || safeCall(ctx.isEligible, true) !== true) return { ok: false, skipped: true }
  if (linkIsOwner(ctx)) return { ok: true, already: true }
  if (leaseLive(ctx.ownership, Date.now())) return { ok: false, activeOwner: true }
  if (ctx.acquirePromise) return ctx.acquirePromise
  const payload = safeCall(ctx.getPositionForAcquire, null)
  ctx.acquirePromise = (async () => {
    try {
      const raw = await postOwnership(payloadBody(ctx, "acquire", payload), false)
      const position = normalizeReadingPosition(raw)
      if (!position) return { ok: false }
      const change = applyIncoming(ctx, position, "acquire")
      return { ok: position.ownerId === ctx.selfId && linkIsOwner(ctx), position, change }
    } catch (error) {
      const position = errorPosition(error)
      if (!position) return { ok: false, error }
      const change = applyIncoming(ctx, position, "acquire-denied")
      return { ok: false, denied: Boolean(error && error.status === 409), position, change, error }
    } finally {
      ctx.acquirePromise = null
    }
  })()
  return ctx.acquirePromise
}

async function linkClaim(ctx) {
  if (ctx.isLocked()) return { ok: false, skipped: true }
  if (linkIsOwner(ctx)) return { ok: true, already: true }
  if (ctx.claimPromise) return ctx.claimPromise
  const payload = safeCall(ctx.getPositionForClaim, null)
  ctx.claimPromise = (async () => {
    try {
      const raw = await postOwnership(payloadBody(ctx, "claim", payload), false)
      const position = normalizeReadingPosition(raw)
      if (!position) return { ok: false }
      const change = applyIncoming(ctx, position, "claim")
      if (change.stale) return { ok: false, stale: true, position }
      return { ok: linkIsOwner(ctx), position, change }
    } catch (error) {
      const position = errorPosition(error)
      if (position) applyIncoming(ctx, position, "claim-denied")
      return { ok: false, position, error }
    } finally {
      ctx.claimPromise = null
    }
  })()
  return ctx.claimPromise
}

async function linkRenew(ctx) {
  if (!linkIsOwner(ctx) || ctx.isLocked()) return { ok: false, skipped: true }
  if (ctx.renewPromise) return ctx.renewPromise
  const epoch = ctx.ownership.ownerEpoch
  ctx.renewPromise = (async () => {
    try {
      const raw = await postOwnership(payloadBody(ctx, "renew", { ownerEpoch: epoch }), false)
      const position = normalizeReadingPosition(raw)
      if (!position) return { ok: false }
      const change = applyIncoming(ctx, position, "renew")
      if (change.stale) return { ok: false, stale: true, position }
      return { ok: linkIsOwner(ctx), position, change }
    } catch (error) {
      const position = errorPosition(error)
      if (!position) return { ok: false, error }
      applyIncoming(ctx, position, "renew-denied")
      return { ok: false, denied: true, position, error }
    } finally {
      ctx.renewPromise = null
    }
  })()
  return ctx.renewPromise
}

function linkRelease(ctx, keepalive) {
  if (ctx.ownership.ownerId !== ctx.selfId) return false
  const previous = ctx.ownership
  const epoch = ctx.ownership.ownerEpoch
  ctx.ownership = { ...ctx.ownership, ownerId: "", ownerActive: false, ownerSince: null, ownerHeartbeatAt: null, ownerLeaseExpiresAt: null }
  ctx.onState({
    stale: false,
    changed: true,
    previous,
    ownership: ctx.ownership,
    position: null,
    source: "release",
    wasOwner: true,
    nowOwner: false,
    demoted: true,
    acquired: false,
  })
  const body = payloadBody(ctx, "release", { ownerEpoch: epoch })
  if (keepalive && typeof fetch === "function") {
    try {
      void fetch(`/api/v1/agent${READING_POSITION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        keepalive: true,
        credentials: "same-origin",
      }).catch(() => {})
    } catch {}
    return true
  }
  void postOwnership(body, false).catch(() => {})
  return true
}

function scheduleHeart(ctx) {
  if (ctx.heartTimer || !ctx.started) return
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  ctx.heartTimer = window.setTimeout(() => {
    ctx.heartTimer = 0
    if (!ctx.started) return
    if (linkIsOwner(ctx) && safeCall(ctx.isVisible, false) === true && ctx.isLocked() !== true) void linkRenew(ctx)
    scheduleHeart(ctx)
  }, OWNER_HEARTBEAT_MS)
}

function scheduleCheck(ctx) {
  if (ctx.checkTimer || !ctx.started) return
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  ctx.checkTimer = window.setTimeout(() => {
    ctx.checkTimer = 0
    checkTick(ctx)
  }, OWNER_CHECK_MS)
}

function expireIfNeeded(ctx, now) {
  if (ctx.ownership.ownerId !== ctx.selfId || ctx.ownership.ownerActive !== true || leaseLive(ctx.ownership, now)) return
  const previous = ctx.ownership
  ctx.ownership = { ...ctx.ownership, ownerActive: false }
  ctx.onState({
    stale: false,
    changed: true,
    previous,
    ownership: ctx.ownership,
    position: null,
    source: "expired",
    wasOwner: true,
    nowOwner: false,
    demoted: true,
    acquired: false,
  })
}

function onCheckAcquire(ctx, result) {
  if (result && result.ok) {
    ctx.acquireBackoff = 500
    ctx.nextAcquireAt = 0
    return
  }
  ctx.acquireBackoff = Math.min(6000, ctx.acquireBackoff * 2)
  ctx.nextAcquireAt = Date.now() + ctx.acquireBackoff
}

function checkTick(ctx) {
  if (!ctx.started) return
  const now = Date.now()
  expireIfNeeded(ctx, now)
  if (!leaseLive(ctx.ownership, now) && !ctx.isLocked() && safeCall(ctx.isVisible, false) === true && safeCall(ctx.isEligible, false) === true && now >= ctx.nextAcquireAt) {
    ctx.nextAcquireAt = now + ctx.acquireBackoff
    void linkAcquire(ctx).then((result) => onCheckAcquire(ctx, result)).catch(() => {})
  }
  scheduleCheck(ctx)
}

function stopLink(ctx) {
  ctx.started = false
  if (ctx.heartTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(ctx.heartTimer)
  if (ctx.checkTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(ctx.checkTimer)
  ctx.heartTimer = 0
  ctx.checkTimer = 0
}

export function createOwnerLink(options = {}) {
  const ctx = {
    selfId: typeof options.selfId === "string" && options.selfId !== "" ? options.selfId : getClientId(),
    onState: typeof options.onState === "function" ? options.onState : () => {},
    isVisible: typeof options.isVisible === "function" ? options.isVisible : () => true,
    isLocked: typeof options.isLocked === "function" ? options.isLocked : () => false,
    isEligible: typeof options.isEligible === "function" ? options.isEligible : () => true,
    getPositionForClaim: typeof options.getPositionForClaim === "function" ? options.getPositionForClaim : () => null,
    getPositionForAcquire: typeof options.getPositionForAcquire === "function" ? options.getPositionForAcquire : () => null,
    ownership: { ownerId: "", ownerEpoch: 0, ownerSince: null, ownerHeartbeatAt: null, ownerLeaseExpiresAt: null, ownerActive: false },
    started: false,
    heartTimer: 0,
    checkTimer: 0,
    claimPromise: null,
    acquirePromise: null,
    renewPromise: null,
    nextAcquireAt: 0,
    acquireBackoff: 500,
  }
  return {
    selfId: ctx.selfId,
    state: () => ctx.ownership,
    isOwner: (now) => linkIsOwner(ctx, now),
    observe: (position, meta = {}) => applyIncoming(ctx, position, typeof meta.source === "string" ? meta.source : "observe"),
    applyIncoming: (position, source) => applyIncoming(ctx, position, source),
    acquire: () => linkAcquire(ctx),
    claim: () => linkClaim(ctx),
    renew: () => linkRenew(ctx),
    release: (keepalive) => linkRelease(ctx, keepalive),
    start: () => {
      if (ctx.started) return
      ctx.started = true
      scheduleHeart(ctx)
      scheduleCheck(ctx)
    },
    stop: () => stopLink(ctx),
  }
}
