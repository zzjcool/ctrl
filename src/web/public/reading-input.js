const NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "])

let localHold = false, leaderUntil = 0, pointerDown = false, pointerMoved = false
let pendingScrollEvent = null, pendingScrollTrusted = false, pendingScrollUntrusted = false, scrollFrame = 0
let host = null

function now() { return host.now() }
function extendLeader() { leaderUntil = host.extendLeader(now(), leaderUntil) }

export function localOverrideNow() { return localHold || pendingScrollUntrusted }
export function pointerDownNow() { return pointerDown }
export function pointerMovedNow() { return pointerMoved }
export function leaderUntilNow() { return leaderUntil }
export function extendLeaderNow() { extendLeader() }
export function resetHiddenInput() { leaderUntil = 0; pointerDown = false; pointerMoved = false; pendingScrollUntrusted = false }
export function clearPointerDown() { pointerDown = false }

export function scheduleInputCapture() {
  if (typeof document !== "undefined" && document.hidden === true) return
  if (host.autoCapturePending()) return
  host.startAutoCapture()
}

export function markInput(event, schedule) {
  if (!event || event.isTrusted !== true) return
  host.beginMarkInput()
  host.setUserIntent(true)
  localHold = false
  extendLeader()
  if (schedule) {
    host.requestGestureOwnership()
    host.scheduleReport()
  }
}

function processTimelineScroll(event) {
  pendingScrollUntrusted = false
  if (host.isRestoring()) return
  const timeline = host.timeline()
  if (!host.getUserIntent()) {
    const top = timeline ? Number(timeline.scrollTop) : 0
    const pTop = host.programmaticTop()
    if (pTop !== null && Math.abs(top - pTop) < 0.5) {
      host.clearProgrammaticTop()
      host.afterProgrammaticScroll()
    } else if (now() >= host.programmaticUntil() && event && event.isTrusted === false) {
      localHold = true
      host.cancelSmoothFollow()
    }
    return
  }
  if (now() < host.programmaticUntil()) return
  host.clearProgrammaticTop()
  if (pointerDown) pointerMoved = true
  extendLeader()
  if (!host.isOwnerNow()) host.requestGestureOwnership()
  host.scheduleReport()
}

export function onTimelineScroll(event) {
  if (host.isRestoring()) return
  const trusted = Boolean(event && event.isTrusted === true)
  if (!trusted && !host.isSmoothFollowing()) pendingScrollUntrusted = true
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
    if (trustedNow && (host.getUserIntent() || pointerDown || now() < leaderUntil)) extendLeader()
    processTimelineScroll({ isTrusted: trustedNow })
    if (!host.isRestoring()) host.evaluateProgress()
  })
}

export function onTimelineInput(event) {
  markInput(event, event.type === "wheel" || event.type === "touchmove")
}

export function onTimelinePointer(event) {
  if (!event || event.isTrusted !== true) return
  pointerDown = true
  pointerMoved = false
  markInput(event, false)
}

export function onDocumentKey(event) {
  if (!event || event.isTrusted !== true) return
  if (host.editingTarget(event.target)) return
  const target = event.target && typeof event.target.closest === "function" ? event.target : null
  if (target && target.closest("#work")) return
  if (!NAV_KEYS.has(String(event.key))) return
  if (host.timelineBooting()) return
  markInput(event, true)
}

export function onJumpClick(event) {
  const target = event && event.target && typeof event.target.closest === "function" ? event.target : null
  if (!target) return
  if (!target.closest("#jump-pill")) return
  markInput(event, true)
}

export function wireReadingInput(options) {
  host = options
}
