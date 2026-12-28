import { api } from "./api.js"
import { state, els } from "./store.js"
import { setInitialTimelineAround } from "./timeline.js"
import { releaseEarlierHold } from "./timeline-earlier.js"
import { setWorkVisibilityHook } from "./work.js"
import { captureReadingSnapshot, freshSeenFloor, chooseReadingPosition, effectiveSeenSeq, hasUnreadAfter, isLegacyAnchorless, maxDurableSeq, normalizeReadingPosition, positionKey } from "./reading-anchor.js"
import { FOLLOW_RETRY_MS, classifyRemotePosition, createBroadcastBridge, editingTarget, extendLeaderUntil, followBlockedReason, followInterruptedReason, overlaySurfaceOpen, previewSurfaceOpen, selectionActive } from "./reading-follow.js"
import { READING_POSITION_PATH, POSITION_CACHE_KEY, ensureOrigin, getOrigin, getClientId, readCache, writeCache, createOwnerLink } from "./reading-ownership.js"
import { appliedKeyValue, baselineKeyValue, setAppliedKey, setBaselineKey, isRestoring, programmaticTopValue, programmaticUntilValue, clearProgrammaticTop, resetProgrammaticInput, noteProgrammaticScroll, applyPositionToTimeline, applyUnreadPosition, ensureReadingAnchorLoaded, finishRestore, clearUnreadLock, cancelSmoothFollow, finishSmoothFollow, isSmoothFollowing } from "./reading-apply.js"
import { bindReadingPosition } from "./reading-wire.js"
import { configureReadingProgress, evaluateReadingProgress, pauseReadingProgress, queueReadingProgressCheck, readingBaselineSeen, readingProgressSeen, resetReadingProgress, syncReadingProgressSeen } from "./reading-progress.js"
export { noteProgrammaticScroll }
export const REPORT_DEBOUNCE_MS = 420
const RETRY_BASE_MS = 1500
const RETRY_MAX_MS = 15000
const RESTORE_TIMEOUT_MS = 1400
const NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "])
let wired = false, prepared = false, initialPromise = null, initialPosition = null, current = null, desired = null
let knownRevision = 0, lastRevision = 0, reportTimer = 0, sendTimer = 0, sendInFlight = false, sendAgain = false
let sendToken = 0, retryStep = 0, conflictRetries = 0, userIntent = false, pendingReport = false, autoReport = false
let localHold = false, leaderUntil = 0, pointerDown = false, pointerMoved = false, lastBroadcastAt = 0
let broadcastBridge = null, followTimer = 0, resyncPromise = null, scrollFrame = 0, pendingScrollEvent = null
let pendingScrollTrusted = false, pendingScrollUntrusted = false, pendingRemote = null, owner = null
let claimRetryTimer = 0, sawRemoteOwner = false
function nowMs() { return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now() }
function ensureOwner() {
  if (owner) return owner
  ensureOrigin()
  owner = createOwnerLink({ selfId: getClientId(), onState: handleOwnerState, getPositionForClaim: claimPayload, getPositionForAcquire: claimPayload, isEligible: () => prepared && state.loaded === true && !isLocked() && !isHidden() && sawRemoteOwner, isVisible: () => !isHidden(), isLocked })
  return owner
}
function isLocked() { return Boolean(state.auth && state.auth.locked === true) }
function isHidden() { return typeof document !== "undefined" && document.hidden === true }
function isOffline() { return typeof navigator !== "undefined" && navigator.onLine === false }
function progressGestureActive() { return userIntent || pointerDown || reportTimer !== 0 || autoReport || nowMs() < leaderUntil }
function isOwnerNow() { return Boolean(owner && owner.isOwner()) }
function ownerEpoch() { return owner ? owner.state().ownerEpoch : 0 }
function clearTimerValue(timer) { if (timer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(timer) }
function clearReportTimer() { clearTimerValue(reportTimer); reportTimer = 0 }
function clearSendTimer() { clearTimerValue(sendTimer); sendTimer = 0 }
function clearFollowTimer() { clearTimerValue(followTimer); followTimer = 0 }
function clearClaimRetry() { clearTimerValue(claimRetryTimer); claimRetryTimer = 0 }
function scheduleFollowRetry(delay) {
  if (!pendingRemote || followTimer) return
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  followTimer = window.setTimeout(() => { followTimer = 0; flushRemote() }, Math.max(0, delay))
}
function followStateNow() {
  const active = typeof document !== "undefined" ? document.activeElement : null
  return {
    prepared, loaded: state.loaded === true, locked: isLocked(), hidden: isHidden(), hasTimeline: Boolean(els.timeline && els.rows),
    localOverride: localHold || pendingScrollUntrusted, restoring: isRestoring(), desired: Boolean(desired), sendInFlight,
    editing: editingTarget(active), selecting: selectionActive(), pointerDown,
    previewOpen: typeof document === "undefined" ? false : previewSurfaceOpen(document),
    overlayOpen: typeof document === "undefined" ? false : overlaySurfaceOpen(document), now: nowMs(), leaderUntil,
  }
}
function positionPayload(position) {
  if (!position) return null
  const anchor = position.anchor === null || position.anchor === undefined ? null : { seq: position.anchor.seq, offsetRatio: position.anchor.offsetRatio }
  const scrollRatio = typeof position.scrollRatio === "number" && Number.isFinite(position.scrollRatio) ? position.scrollRatio : null
  const seenThroughSeq = effectiveSeenSeq(position)
  return { anchor, atBottom: position.atBottom === true, scrollRatio, seenThroughSeq, origin: ensureOrigin() }
}
function withLatest(position) { if (!position || !current) return position; if (position.latestSeq !== null && position.latestSeq !== undefined && position.latestAt !== null && position.latestAt !== undefined) return position; return { ...position, latestSeq: position.latestSeq ?? current.latestSeq, latestAt: position.latestAt ?? current.latestAt } }
function claimPayload() { return positionPayload(current || captureReadingSnapshot(els.timeline, els.rows)) }
function broadcastPosition(position) { if (broadcastBridge) broadcastBridge.post(position, { broadcastAt: Date.now() }) }
function noteRemoteOwnership(position) {
  if (!position) return
  const ownerId = typeof position.ownerId === "string" ? position.ownerId : ""
  if (ownerId === "" || ownerId === getClientId()) { sawRemoteOwner = false; return }
  if (position.ownerActive === true) sawRemoteOwner = true
}
function requestGestureOwnership() { if (needsOwnership() && !ensureOwner().isOwner()) void runClaim() }
function scheduleClaimRetry(delay) {
  if (claimRetryTimer || typeof window === "undefined" || typeof window.setTimeout !== "function") return
  claimRetryTimer = window.setTimeout(() => { claimRetryTimer = 0; if (needsOwnership()) void runClaim() }, Math.max(0, delay))
}
function needsOwnership() {
  return prepared && state.loaded === true && !isLocked() && !isHidden() && !isOffline() && (userIntent || pendingReport || Boolean(desired))
}
async function runClaim() {
  const link = ensureOwner()
  if (link.isOwner()) return true
  const result = await link.claim()
  if (result.ok) {
    clearClaimRetry()
    if (pendingReport) {
      pendingReport = false
      userIntent = true
      scheduleReport()
    }
    return true
  }
  if (needsOwnership()) scheduleClaimRetry(800)
  return false
}
function adoptOwnerPosition(position, source) {
  if (!position) return
  knownRevision = Math.max(knownRevision, position.revision)
  lastRevision = Math.max(lastRevision, position.revision)
  current = withLatest(position)
  syncReadingProgressSeen(readingBaselineSeen(position))
  if (!desired && !sendInFlight) writeCache(position, false)
  if (source === "claim" || source === "acquire") broadcastPosition(position)
  if (pendingRemote && pendingRemote.ownerEpoch <= position.ownerEpoch && pendingRemote.revision <= position.revision) {
    pendingRemote = null
    clearFollowTimer()
  }
}
function handleOwnerState(change) {
  if (!change || change.source === "snapshot") return
  if (change.demoted) {
    if (change.source === "expired" || change.source === "release") clearClaimRetry()
    cancelPendingWrites(change.source)
    resetReadingProgress(readingBaselineSeen(current))
  }
  if (change.source === "expired" || change.source === "release") sawRemoteOwner = false
  if (change.nowOwner) { sawRemoteOwner = false; cancelSmoothFollow() }
  if (change.acquired) {
    clearClaimRetry()
    if (pendingReport && owner && owner.isOwner()) {
      pendingReport = false
      userIntent = true
      scheduleReport()
    }
    if (desired && owner && owner.isOwner()) scheduleSend(0)
    queueReadingProgressCheck()
  }
  if (change.nowOwner && change.position && change.source !== "renew" && change.source !== "write") {
    adoptOwnerPosition(change.position, change.source)
  }
}
function cancelPendingWrites() {
  clearReportTimer()
  clearSendTimer()
  desired = null
  sendAgain = false
  userIntent = false
  pendingReport = false
  autoReport = false
  finalizeStaleSend()
}
function finalizeStaleSend() {
  sendToken += 1
  sendInFlight = false
}
function applyRemotePosition(position, options) {
  if (!position) return false
  if (owner && owner.isOwner()) return false
  const key = positionKey(position)
  if (key === appliedKeyValue() && key === baselineKeyValue()) {
    current = withLatest(position)
    knownRevision = Math.max(knownRevision, position.revision)
    lastRevision = Math.max(lastRevision, position.revision)
    if (!desired && !sendInFlight) writeCache(position, false)
    return false
  }
  const latest = position.latestSeq !== null ? position.latestSeq : maxDurableSeq(els.rows)
  const unread = hasUnreadAfter(position, latest)
  if (unread) {
    applyUnreadPosition(position, { keeper: Boolean(options && options.keeper === true) })
    current = withLatest(position)
    knownRevision = Math.max(knownRevision, position.revision)
    lastRevision = Math.max(lastRevision, position.revision)
    setBaselineKey(key)
    setAppliedKey(key)
    writeCache(position, false)
    return true
  }
  const applied = applyPositionToTimeline(position, { ...(options || { keeper: false }), smooth: true, smoothGuard: () => { const current = followStateNow(); current.localOverride = localHold; return followInterruptedReason(current) } })
  if (!applied) return false
  current = withLatest(position)
  knownRevision = Math.max(knownRevision, position.revision)
  lastRevision = Math.max(lastRevision, position.revision)
  setBaselineKey(key)
  setAppliedKey(key)
  writeCache(position, false)
  return true
}
function flushRemote() {
  if (!pendingRemote) return false
  const position = pendingRemote
  const link = ensureOwner()
  if (link.isOwner()) {
    pendingRemote = null
    return false
  }
  if (position.ownerEpoch < link.state().ownerEpoch) {
    pendingRemote = null
    return false
  }
  const blocked = followBlockedReason(followStateNow())
  if (blocked !== "") {
    if (blocked === "leader") scheduleFollowRetry(Math.max(40, Math.ceil(leaderUntil - nowMs()) + 30))
    else if (blocked === "restoring") scheduleFollowRetry(FOLLOW_RETRY_MS)
    return false
  }
  clearFollowTimer()
  pendingRemote = null
  if (positionKey(position) === appliedKeyValue() && positionKey(position) === baselineKeyValue()) {
    applyRemotePosition(position, { keeper: false })
    return false
  }
  const applied = applyRemotePosition(position, { keeper: false })
  if (!applied) pendingRemote = position
  return applied
}
function acceptAuthoritative(position, meta = {}) {
  if (!position) return false
  const link = ensureOwner()
  noteRemoteOwnership(position)
  const change = link.observe(position, { source: meta.source || "sse" })
  if (change.stale) return false
  if (link.isOwner()) {
    adoptOwnerPosition(position, meta.source || "observe")
    return false
  }
  if (position.revision > knownRevision) {
    knownRevision = position.revision
    lastRevision = Math.max(lastRevision, position.revision)
  }
  const key = positionKey(position)
  if (key === appliedKeyValue() && key === baselineKeyValue()) {
    if (position.revision >= (current ? current.revision : 0)) current = withLatest(position)
    if (!desired && !sendInFlight) writeCache(position, false)
    return false
  }
  if (!desired && !sendInFlight) writeCache(position, false)
  pendingRemote = position
  return flushRemote()
}
function handleRemotePosition(raw, meta = {}) {
  const position = normalizeReadingPosition(raw)
  if (!position) return false
  const source = typeof meta.source === "string" ? meta.source : "sse"
  const link = ensureOwner()
  const st = link.state()
  const decision = classifyRemotePosition(raw, {
    selfOrigin: getOrigin(),
    selfClientId: getClientId(),
    sessionId: current && typeof current.sessionId === "string" ? current.sessionId : "main",
    knownRevision,
    knownEpoch: st.ownerEpoch,
    ownerId: st.ownerId,
    ownerActive: st.ownerActive,
    appliedKey: appliedKeyValue(),
    baselineKey: baselineKeyValue(),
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
  const change = link.observe(accepted, { source })
  if (change.stale) return false
  noteRemoteOwnership(accepted)
  if (accepted.ownerId === getClientId() && link.isOwner()) {
    adoptOwnerPosition(accepted, source)
    return false
  }
  if (link.isOwner()) return false
  if (decision.ownerOnly) {
    const acceptedKey = positionKey(accepted)
    if (acceptedKey === appliedKeyValue() && acceptedKey === baselineKeyValue()) {
      current = withLatest(accepted)
      if (!desired && !sendInFlight) writeCache(accepted, false)
      if (pendingRemote && pendingRemote.revision <= accepted.revision) {
        pendingRemote = null
        clearFollowTimer()
      }
      return false
    }
  }
  if (!desired && !sendInFlight) writeCache(accepted, false)
  pendingRemote = accepted
  return flushRemote()
}
function scheduleInputCapture() {
  if (typeof document !== "undefined" && document.hidden === true) return
  if (autoReport && reportTimer) return
  autoReport = true
  scheduleReport()
}
function maybeOwnerAutoFollow() {
  if (!prepared || !isOwnerNow() || !state.stickToBottom) return
  scheduleInputCapture()
}
function markInput(event, schedule) {
  if (!event || event.isTrusted !== true) return
  clearUnreadLock()
  cancelSmoothFollow()
  finishRestore()
  releaseEarlierHold()
  userIntent = true
  resetProgrammaticInput()
  localHold = false
  leaderUntil = extendLeaderUntil(nowMs(), leaderUntil)
  if (schedule) requestGestureOwnership()
  if (schedule) scheduleReport()
}
function processTimelineScroll(event) {
  pendingScrollUntrusted = false
  if (isRestoring()) return
  const timeline = els.timeline
  if (!userIntent) {
    const top = timeline ? Number(timeline.scrollTop) : 0
    const pTop = programmaticTopValue()
    if (pTop !== null && Math.abs(top - pTop) < 0.5) {
      clearProgrammaticTop(); maybeOwnerAutoFollow(); if (pendingRemote) flushRemote()
    } else if (nowMs() >= programmaticUntilValue() && event && event.isTrusted === false) { localHold = true; cancelSmoothFollow() }
    return
  }
  if (nowMs() < programmaticUntilValue()) return
  clearProgrammaticTop()
  if (pointerDown) pointerMoved = true
  leaderUntil = extendLeaderUntil(nowMs(), leaderUntil)
  if (!isOwnerNow()) requestGestureOwnership()
  scheduleReport()
}
function onTimelineScroll(event) {
  if (isRestoring()) return
  const trusted = Boolean(event && event.isTrusted === true)
  if (!trusted && !isSmoothFollowing()) pendingScrollUntrusted = true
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
    if (trustedNow && (userIntent || pointerDown || nowMs() < leaderUntil)) leaderUntil = extendLeaderUntil(nowMs(), leaderUntil)
    processTimelineScroll({ isTrusted: trustedNow })
    if (!isRestoring()) evaluateReadingProgress()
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
  const target = event.target && typeof event.target.closest === "function" ? event.target : null
  if (target && target.closest("#work")) return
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
function scheduleReport() {
  clearReportTimer()
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  reportTimer = window.setTimeout(commitCapture, REPORT_DEBOUNCE_MS)
}
function commitCapture() {
  reportTimer = 0
  const fromUser = userIntent
  const fromAuto = !fromUser && autoReport
  if (isHidden()) {
    autoReport = false
    userIntent = false
    return
  }
  if (isRestoring() || !prepared || !state.loaded || isLocked()) {
    userIntent = false
    autoReport = false
    return
  }
  const link = ensureOwner()
  if (!link.isOwner()) {
    if (fromUser || fromAuto) pendingReport = fromUser
    if (fromUser) userIntent = false
    autoReport = false
    if (needsOwnership() || fromUser) requestGestureOwnership()
    return
  }
  const active = typeof document !== "undefined" ? document.activeElement : null
  if (editingTarget(active) || selectionActive()) {
    userIntent = false
    autoReport = false
    return
  }
  const captured = captureReadingSnapshot(els.timeline, els.rows)
  if (!captured) {
    userIntent = false
    autoReport = false
    return
  }
  userIntent = false
  autoReport = false
  pendingReport = false
  const st = link.state()
  const storedSeen = current ? (effectiveSeenSeq(current) ?? freshSeenFloor(current)) : null
  const localSeen = readingProgressSeen()
  const knownSeen = storedSeen === null ? localSeen : localSeen === null ? storedSeen : Math.max(storedSeen, localSeen)
  const capturedSeen = captured.atBottom === true || knownSeen === null ? captured.seenThroughSeq : null
  const seenThroughSeq = knownSeen === null ? capturedSeen : capturedSeen === null ? knownSeen : Math.max(knownSeen, capturedSeen)
  const position = {
    sessionId: current ? current.sessionId : "main",
    revision: knownRevision,
    anchor: captured.anchor,
    atBottom: captured.atBottom,
    scrollRatio: captured.scrollRatio,
    seenThroughSeq,
    latestSeq: current ? current.latestSeq : null,
    updatedAt: current ? current.updatedAt : null,
    origin: ensureOrigin(),
    ownerId: getClientId(),
    ownerEpoch: st.ownerEpoch,
    ownerSince: st.ownerSince,
    ownerHeartbeatAt: st.ownerHeartbeatAt,
    ownerLeaseExpiresAt: st.ownerLeaseExpiresAt,
    ownerActive: true,
  }
  const key = positionKey(position)
  setAppliedKey(key)
  if (key === baselineKeyValue() && !desired) return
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
    revision: typeof position.revision === "number" ? position.revision : knownRevision,
    anchor: position.anchor,
    atBottom: position.atBottom,
    scrollRatio: position.scrollRatio,
    seenThroughSeq: effectiveSeenSeq(position),
    origin: position.origin || ensureOrigin(),
    ownerId: getClientId(),
    ownerEpoch: typeof position.ownerEpoch === "number" ? position.ownerEpoch : ownerEpoch(),
  }
}
function scheduleSend(delay) {
  clearSendTimer()
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  sendTimer = window.setTimeout(() => {
    sendTimer = 0
    void flushSend(false)
  }, Math.max(0, delay))
}
function applySendSuccess(position, sentKey) {
  const link = ensureOwner()
  const change = link.observe(position, { source: "write" })
  if (change.stale || !link.isOwner()) {
    cancelPendingWrites("stale-write")
    if (!change.stale) acceptAuthoritative(position, { source: "sse" })
    return
  }
  const previousKnown = knownRevision
  knownRevision = Math.max(knownRevision, position.revision)
  lastRevision = knownRevision
  current = withLatest(position)
  syncReadingProgressSeen(readingBaselineSeen(position))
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
  const key = positionKey(position)
  setBaselineKey(key)
  setAppliedKey(key)
  if (desired && positionKey(desired) === key) desired = null
  if (position.revision > previousKnown) broadcastPosition(position)
  if (pendingRemote) flushRemote()
}
function handleSendError(error, sentKey) {
  const position = error && error.data ? normalizeReadingPosition(error.data.position) : null
  const reason = error && error.data && typeof error.data.reason === "string" ? error.data.reason : ""
  const link = ensureOwner()
  if (error && error.status === 409 && position) {
    const change = link.observe(position, { source: "write-denied" })
    if (change.stale) {
      cancelPendingWrites("stale-write")
      return
    }
    if (!link.isOwner()) {
      cancelPendingWrites("write-denied")
      acceptAuthoritative(position, { source: "sse" })
      return
    }
    knownRevision = Math.max(knownRevision, position.revision)
    current = withLatest(position)
    conflictRetries += 1
    if (desired && conflictRetries <= 2) {
      desired = { ...desired, revision: knownRevision }
      scheduleSend(0)
      return
    }
    retryStep += 1
  } else {
    retryStep += 1
  }
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, retryStep - 1))
  if (desired && positionKey(desired) === sentKey) writeCache(desired, true)
  if (desired && link.isOwner()) scheduleSend(delay)
  else if (reason !== "" && position) acceptAuthoritative(position, { source: "sse" })
}
async function flushSend(keepalive) {
  if (sendInFlight) {
    sendAgain = true
    return
  }
  if (!desired) return
  const link = ensureOwner()
  if (!link.isOwner()) {
    desired = null
    return
  }
  const position = desired
  const sentKey = positionKey(position)
  const body = payloadOf(position)
  const token = ++sendToken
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
    if (token !== sendToken) return
    const positionResult = normalizeReadingPosition(raw)
    if (positionResult) applySendSuccess(positionResult, sentKey)
    else scheduleSend(RETRY_BASE_MS)
  } catch (error) {
    if (token !== sendToken) return
    handleSendError(error, sentKey)
  } finally {
    if (token === sendToken) {
      sendInFlight = false
      if (sendAgain && desired) {
        sendAgain = false
        scheduleSend(0)
      }
      if (pendingRemote) flushRemote()
    }
  }
}
export function prepareReadingPosition() {
  if (initialPromise) return initialPromise
  ensureOrigin()
  ensureOwner()
  initialPromise = (async () => {
    let serverRaw = null
    try {
      serverRaw = await api(READING_POSITION_PATH, { timeoutMs: RESTORE_TIMEOUT_MS })
    } catch {
      serverRaw = null
    }
    const server = normalizeReadingPosition(serverRaw)
    const localRaw = readCache()
    const chosen = chooseReadingPosition(server, localRaw, { selfOrigin: getOrigin(), selfClientId: getClientId() })
    if (server && server.latestSeq !== null && chosen.position && chosen.position.latestSeq === null) {
      chosen.position.latestSeq = server.latestSeq, chosen.position.latestAt = server.latestAt
    }
    knownRevision = server ? server.revision : 0
    current = chosen.position
    lastRevision = chosen.position.revision
    initialPosition = chosen.position
    if (server) {
      owner.observe(server, { source: "snapshot" })
      noteRemoteOwnership(server)
    }
    prepared = true
    if (pendingRemote && pendingRemote.revision <= Math.max(knownRevision, chosen.position.revision)) {
      pendingRemote = null
      clearFollowTimer()
    }
    const pendingLocal = Boolean(localRaw && localRaw.pending === true)
    if (chosen.source === "server" && server) writeCache(server, false)
    if (chosen.source === "local" && owner.isOwner() && (pendingLocal || !server || server.revision === 0 || chosen.position.revision > server.revision)) {
      const outgoing = { ...chosen.position, ownerId: getClientId(), ownerEpoch: owner.state().ownerEpoch }
      desired = outgoing
      writeCache(chosen.position, true)
      scheduleSend(30)
    }
    const latest = chosen.position ? (chosen.position.latestSeq !== null ? chosen.position.latestSeq : server ? server.latestSeq : null) : null
    const unread = hasUnreadAfter(chosen.position, latest)
    const around = chosen.position && chosen.position.anchor && (!chosen.position.atBottom || unread || isLegacyAnchorless(chosen.position)) ? chosen.position.anchor.seq : null
    setInitialTimelineAround(around)
    return chosen.position
  })()
  return initialPromise
}
export function applyInitialReadingPosition() {
  if (!prepared || !initialPosition) return false
  const position = initialPosition
  initialPosition = null
  current = position
  lastRevision = Math.max(lastRevision, position.revision)
  const key = positionKey(position)
  setBaselineKey(key)
  setAppliedKey(key)
  const latest = position.latestSeq !== null ? position.latestSeq : maxDurableSeq(els.rows)
  const unread = hasUnreadAfter(position, latest)
  const anchorRestore = Boolean(position.anchor && (!position.atBottom || unread))
  let applied = false
  if (anchorRestore) applied = unread ? applyUnreadPosition(position, { keeper: true }) : applyPositionToTimeline(position, { keeper: true })
  else if (unread) applied = applyUnreadPosition(position)
  else if (position.atBottom !== true) applied = applyPositionToTimeline(position, { keeper: true })
  if (pendingRemote) flushRemote()
  return applied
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
  if (isHidden()) return false
  void resyncReadingPosition({ force: false })
  return true
}
export async function resyncReadingPosition(options = {}) {
  const force = options && options.force === true
  if (!prepared || !state.loaded || isLocked() || isHidden()) return false
  if (isRestoring() || sendInFlight || desired) {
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
    if (!server) return false
    const link = ensureOwner()
    noteRemoteOwnership(server)
    const change = link.observe(server, { source: "snapshot" })
    if (change.stale) return false
    const latest = server.latestSeq !== null ? server.latestSeq : maxDurableSeq(els.rows)
    if (!link.isOwner() && hasUnreadAfter(server, latest) && (server.anchor || isLegacyAnchorless(server))) {
      const chosen = chooseReadingPosition(server, readCache(), { selfOrigin: getOrigin(), selfClientId: getClientId() })
      if (chosen.source === "server" || chosen.position.revision > server.revision || (chosen.position.revision === server.revision && chosen.position.anchor === null)) {
        knownRevision = Math.max(knownRevision, server.revision), lastRevision = Math.max(lastRevision, server.revision)
        current = server
        pendingRemote = null
        clearFollowTimer()
        applyUnreadPosition(server, { keeper: false })
        if (await ensureReadingAnchorLoaded(server)) applyUnreadPosition(server, { keeper: false })
        const key = positionKey(server)
        setBaselineKey(key)
        setAppliedKey(key)
        if (!desired && !sendInFlight) writeCache(server, false)
        return true
      }
    }
    if (link.isOwner()) {
      if (server.revision >= knownRevision) {
        knownRevision = Math.max(knownRevision, server.revision)
        current = server, syncReadingProgressSeen(readingBaselineSeen(server))
        writeCache(server, false)
      }
      if (pendingRemote) flushRemote()
      return false
    }
    if (server.revision <= 0) return false
    const chosen = chooseReadingPosition(server, readCache(), { selfOrigin: getOrigin(), selfClientId: getClientId() })
    if (chosen.source !== "server") return false
    const position = chosen.position
    if (current && position.sessionId !== current.sessionId) return false
    knownRevision = Math.max(knownRevision, position.revision), lastRevision = Math.max(lastRevision, position.revision)
    const key = positionKey(position)
    if (key === appliedKeyValue()) {
      current = position
      setBaselineKey(key)
      if (!desired && !sendInFlight) writeCache(position, false)
      if (pendingRemote && pendingRemote.revision <= position.revision) {
        pendingRemote = null
        clearFollowTimer()
      }
      return false
    }
    if (force && !isRestoring() && !sendInFlight && !desired && !isHidden()) {
      pendingRemote = null
      clearFollowTimer()
      return applyRemotePosition(position, { keeper: false })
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
function retryFollowIfPending() { if (pendingRemote) scheduleFollowRetry(0) }
function onPointerEnd() {
  if (pointerDown && !pointerMoved) userIntent = false
  pointerDown = false
  retryFollowIfPending()
}
function clearHiddenInput() {
  clearReportTimer(); clearClaimRetry(); autoReport = false; userIntent = false; pendingReport = false
  leaderUntil = 0; pointerDown = false; pointerMoved = false; pendingScrollUntrusted = false; sawRemoteOwner = false
}
function onVisibilityChange() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") { finishSmoothFollow(); clearHiddenInput(); pauseReadingProgress(); if (desired) void flushSend(true); return }
  clearHiddenInput(); void resyncReadingPosition({ force: false })
}
function onStorageEvent(event) { if (!event || event.key !== POSITION_CACHE_KEY) return; const cached = readCache(); if (cached) handleRemotePosition(cached, { source: "storage", broadcastAt: Date.now() }) }
export function wireReadingPosition() {
  if (wired) return
  wired = true
  configureReadingProgress({ canRead: () => prepared && state.loaded === true && !isLocked() && !isHidden() && !isRestoring() && isOwnerNow() && !isOffline() && progressGestureActive() && !selectionActive() && !editingTarget(typeof document !== "undefined" ? document.activeElement : null), onAdvance: () => scheduleReport() })
  ensureOrigin()
  const link = ensureOwner()
  link.start()
  broadcastBridge = createBroadcastBridge({ onPosition: (position, meta) => { handleRemotePosition(position, meta) } })
  broadcastBridge.open()
  bindReadingPosition({
    link,
    onOnline: () => {
      if (desired) scheduleSend(0)
      void resyncReadingPosition({ force: false })
    },
    onPageHide: () => {
      if (desired) void flushSend(true)
      else if (link.isOwner()) link.release(true)
    },
    onRestore: () => { void restoreReadingPositionOnReturn() },
    onBeforeUnload: () => { if (desired) writeCache(desired, true) },
    onKey: onDocumentKey,
    onJump: onJumpClick,
    onSelectionChange: () => { if (selectionActive()) { finishRestore(); cancelSmoothFollow() } else flushRemote() },
    onFocusIn: (event) => { if (editingTarget(event && event.target)) { finishRestore(); cancelSmoothFollow() } },
    onResume: retryFollowIfPending,
    onPointerUp: () => onPointerEnd(),
    onPointerCancel: () => onPointerEnd(),
    onVisibilityChange,
    onStorage: onStorageEvent,
    onScroll: onTimelineScroll,
    onInput: onTimelineInput,
    onTimelinePointer,
  })
}
