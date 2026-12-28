import { api } from "./api.js"
import { NEAR_TOP_PX, TAIL } from "./constants.js"
import { numberOf } from "./time-format.js"
import { state, els } from "./store.js"
import { rememberAttachmentMeta, rememberAttachmentNames } from "./images.js"

const RETRY_BASE_MS = 800
const RETRY_MAX_MS = 8000
const EARLIER_TIMEOUT_MS = 6000
const USER_INPUT_MS = 180
const ANCHOR_EPSILON = 0.25

let restoreHold = false
let prependEvents = () => 0
let updateHead = () => {}
let wired = false
let checkFrame = 0
let retryTimer = 0
let backoffMs = 0
let retryReady = false
let generation = 0
let inflight = null
let keeper = null
let expectedTop = null
let lastInputAt = -Infinity
let lastUserScrollAt = -Infinity
let layoutChangeAt = -Infinity
let maintainFrame = 0
let observer = null
let idleTimer = 0
let idleCancel = null

function now() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

function canLoadEarlier() {
  if (restoreHold) return false
  const locked = Boolean(state.auth && state.auth.locked === true)
  return state.loaded === true && locked === false && state.stickToBottom !== true && state.exhausted !== true && typeof state.oldest === "number" && state.oldest > 0
}

function nearTimelineTop() {
  const box = els.timeline
  if (!box) return false
  return box.scrollTop <= NEAR_TOP_PX
}

function topEdge(box) {
  if (!box || typeof box.getBoundingClientRect !== "function") return 0
  const rect = box.getBoundingClientRect()
  return rect && typeof rect.top === "number" ? rect.top : 0
}

function persistentRow(node) {
  if (!node || !node.classList || typeof node.classList.contains !== "function") return false
  if (!node.classList.contains("row")) return false
  if (!node.dataset || !node.dataset.seq) return false
  return !node.classList.contains("row-pending") && !node.classList.contains("row-optimistic") && !node.classList.contains("row-partial")
}

function visibleRow(box) {
  if (!box) return null
  const host = els.rows
  const children = host && host.children ? host.children : []
  const rect = typeof box.getBoundingClientRect === "function" ? box.getBoundingClientRect() : null
  const top = rect && typeof rect.top === "number" ? rect.top : 0
  const bottom = rect && typeof rect.bottom === "number" ? rect.bottom : top + (box.clientHeight || 0)
  for (let index = 0; index < children.length; index += 1) {
    const node = typeof children.item === "function" ? children.item(index) : children[index]
    if (!persistentRow(node) || typeof node.getBoundingClientRect !== "function") continue
    const rowRect = node.getBoundingClientRect()
    if (!rowRect || rowRect.height <= 0.5) continue
    if (rowRect.bottom > top + 0.5 && rowRect.top < bottom) return { node, top: rowRect.top - top }
  }
  return null
}

function currentAnchor(box) {
  if (keeper && keeper.node && keeper.node.isConnected === true) return keeper
  return visibleRow(box)
}

function measureAnchor() {
  const box = els.timeline
  if (!box) return null
  return {
    anchor: currentAnchor(box),
    scrollTop: box.scrollTop,
    scrollHeight: box.scrollHeight,
  }
}

function markProgrammatic(box) {
  expectedTop = box.scrollTop
}

function jumpScrollTop(box, value) {
  if (!box || !Number.isFinite(value)) return false
  const style = box.style
  const hasStyle = style && typeof style === "object"
  const previous = hasStyle ? style.scrollBehavior : ""
  const before = box.scrollTop
  if (hasStyle) style.scrollBehavior = "auto"
  if (typeof window !== "undefined" && typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic()
  box.scrollTop = value
  if (typeof window !== "undefined" && typeof window.__ctrlReadingProgrammatic === "function") window.__ctrlReadingProgrammatic()
  if (hasStyle) style.scrollBehavior = previous
  if (box.scrollTop !== before) markProgrammatic(box)
  else expectedTop = null
  return true
}

function userRecentlyActive() {
  const at = now()
  return at - lastInputAt < USER_INPUT_MS || at - lastUserScrollAt < 120
}

function releaseAnchor() {
  keeper = null
}

function anchorError(box, anchor, offset) {
  return anchor.node.getBoundingClientRect().top - topEdge(box) - offset
}

function alignAnchor(box, anchor, offset) {
  const delta = anchorError(box, anchor, offset)
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.01) return
  const next = Math.round(box.scrollTop + delta)
  if (next !== box.scrollTop) jumpScrollTop(box, next)
  const residual = anchorError(box, anchor, offset)
  if (!Number.isFinite(residual) || Math.abs(residual) <= 0.5) return
  jumpScrollTop(box, box.scrollTop + (residual > 0 ? 1 : -1))
}

function applyAnchor(box, anchor, fallbackDelta) {
  if (!box) return
  const usable =
    anchor &&
    anchor.node &&
    anchor.node.isConnected !== false &&
    typeof anchor.node.getBoundingClientRect === "function" &&
    typeof box.getBoundingClientRect === "function"
  if (usable) {
    alignAnchor(box, anchor, anchor.top)
    return
  }
  if (!Number.isFinite(fallbackDelta) || Math.abs(fallbackDelta) < 0.01) return
  const next = box.scrollTop + fallbackDelta
  if (Math.abs(next - box.scrollTop) >= 0.01) jumpScrollTop(box, next)
}

function restoreAnchor(snapshot) {
  const box = els.timeline
  if (!box || !snapshot) return
  const anchor = snapshot.anchor
  const usable = anchor && anchor.node && anchor.node.isConnected !== false
  const fallback = box.scrollHeight - snapshot.scrollHeight
  applyAnchor(box, usable ? anchor : null, fallback)
  if (usable && !userRecentlyActive()) keeper = { node: anchor.node, top: anchor.top }
  else releaseAnchor()
}

function maintainAnchorNow() {
  maintainFrame = 0
  const box = els.timeline
  if (!box || !keeper) return
  if (keeper.node.isConnected !== true) {
    releaseAnchor()
    return
  }
  if (state.stickToBottom === true || userRecentlyActive()) return
  const delta = anchorError(box, keeper, keeper.top)
  if (!Number.isFinite(delta) || Math.abs(delta) <= ANCHOR_EPSILON) return
  alignAnchor(box, keeper, keeper.top)
}

function scheduleMaintain() {
  layoutChangeAt = now()
  if (maintainFrame) return
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
  maintainFrame = window.requestAnimationFrame(maintainAnchorNow)
}

function resizeClass() {
  if (typeof ResizeObserver === "function") return ResizeObserver
  if (typeof window !== "undefined" && typeof window.ResizeObserver === "function") return window.ResizeObserver
  return null
}

function observeLayout() {
  const Resize = resizeClass()
  if (observer || !Resize) return
  observer = new Resize(() => scheduleMaintain())
  if (els.rows && typeof observer.observe === "function") observer.observe(els.rows)
  if (els.timeline && typeof observer.observe === "function") observer.observe(els.timeline)
}

function clearRetryTimer() {
  if (retryTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(retryTimer)
  retryTimer = 0
}

function scheduleRetry() {
  if (retryTimer) return
  if (typeof window === "undefined" || typeof window.setTimeout !== "function") return
  retryTimer = window.setTimeout(() => {
    retryTimer = 0
    retryReady = true
    maybeLoadEarlier()
  }, backoffMs)
}

function scheduleEarlierCheck(immediate) {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
  if (checkFrame) return
  if (immediate === true || (typeof document !== "undefined" && document.hidden === true)) {
    checkFrame = window.setTimeout(() => {
      checkFrame = 0
      maybeLoadEarlier()
    }, 0)
    return
  }
  checkFrame = window.requestAnimationFrame(() => {
    checkFrame = 0
    maybeLoadEarlier()
  })
}

function scrollIdle() {
  return !userRecentlyActive()
}

function stopIdleWait() {
  if (idleTimer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(idleTimer)
  idleTimer = 0
  const cancel = idleCancel
  idleCancel = null
  if (cancel) cancel()
}

function waitScrollIdle(gen, controller) {
  if (scrollIdle()) return Promise.resolve(true)
  return new Promise((resolve) => {
    const started = now()
    let done = false
    let timer = 0
    const clear = () => {
      if (timer && typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(timer)
      timer = 0
      idleTimer = 0
    }
    const finish = (value) => {
      if (done) return
      done = true
      clear()
      if (idleCancel === cancel) idleCancel = null
      resolve(value)
    }
    const cancel = () => finish(false)
    idleCancel = cancel
    const check = () => {
      timer = 0
      if (done) return
      if (gen !== generation || controller.signal.aborted || state.stickToBottom === true || !canLoadEarlier() || !nearTimelineTop() || now() - started > 2000) {
        finish(false)
        return
      }
      if (scrollIdle()) {
        finish(true)
        return
      }
      timer = window.setTimeout(check, 40)
      idleTimer = timer
    }
    check()
  })
}

function maybeLoadEarlier() {
  if (!canLoadEarlier() || !nearTimelineTop()) return
  if (state.loadingEarlier === true || retryTimer) return
  if (backoffMs > 0 && !retryReady) {
    scheduleRetry()
    return
  }
  void loadEarlier()
}

function failPage() {
  backoffMs = backoffMs === 0 ? RETRY_BASE_MS : Math.min(backoffMs * 2, RETRY_MAX_MS)
  retryReady = false
  scheduleRetry()
}

function normalizePage(data, before) {
  if (!data || typeof data !== "object" || !Array.isArray(data.events)) return { kind: "invalid", events: [] }
  const raw = data.events
  if (raw.length === 0) return { kind: "empty", events: [] }
  const seen = new Set()
  const events = []
  for (const event of raw) {
    const seq = numberOf(event && event.seq)
    if (seq === null || seq >= before) return { kind: "invalid", events: [] }
    if (seen.has(seq)) continue
    seen.add(seq)
    if (state.seen && state.seen.has(seq)) continue
    events.push(event)
  }
  events.sort((left, right) => numberOf(left.seq) - numberOf(right.seq))
  if (!events.length) return { kind: "duplicate", events: [] }
  return { kind: "page", events }
}

function abortInflight() {
  generation += 1
  const current = inflight
  inflight = null
  stopIdleWait()
  if (current && current.controller && typeof current.controller.abort === "function") current.controller.abort()
  state.loadingEarlier = false
}

function cancelEarlier() {
  abortInflight()
  clearRetryTimer()
  releaseAnchor()
  backoffMs = 0
  retryReady = false
}

function noteUserInput(event) {
  if (!event || event.isTrusted !== true) return
  if (restoreHold) restoreHold = false
  lastInputAt = now()
  expectedTop = null
  releaseAnchor()
}

function userScrollEvent(event) {
  if (!event || event.isTrusted !== true) return false
  const at = now()
  return at - lastInputAt < 500 || at - lastUserScrollAt < 250
}

function onEarlierScroll(event) {
  const box = els.timeline
  if (box) {
    const at = now()
    const ours = expectedTop !== null && Math.abs(box.scrollTop - expectedTop) <= 0.75
    expectedTop = null
    if (!ours) {
      if (userScrollEvent(event)) {
        lastUserScrollAt = at
        releaseAnchor()
      } else if (state.stickToBottom === true || !event || event.isTrusted !== true || at - layoutChangeAt >= 500) {
        releaseAnchor()
      }
    }
    if (state.stickToBottom === true && inflight) abortInflight()
  }
  scheduleEarlierCheck(event && event.isTrusted === false)
}

function onVisibilityChange() {
  if (typeof document === "undefined" || document.hidden !== true) scheduleMaintain()
  scheduleEarlierCheck()
}

function onViewportChange() {
  scheduleMaintain()
  scheduleEarlierCheck()
}

function onPageHide() {
  cancelEarlier()
}

function onPageShow() {
  scheduleMaintain()
  scheduleEarlierCheck()
}

async function loadEarlier() {
  if (!canLoadEarlier() || state.loadingEarlier === true) return false
  const before = state.oldest
  const hadCount = state.eventCount
  const gen = generation
  const controller = new AbortController()
  inflight = { controller, before, gen }
  state.loadingEarlier = true
  let ok = false
  let inserted = 0
  try {
    const data = await api(`/events?before=${before}&tail=${TAIL}&view=conversation`, { signal: controller.signal, timeoutMs: EARLIER_TIMEOUT_MS })
    if (data && data.media && typeof data.media === "object" && typeof rememberAttachmentMeta === "function") {
      for (const [path, meta] of Object.entries(data.media)) rememberAttachmentMeta(path, meta)
    }
    if (data && data.mediaNames && typeof rememberAttachmentNames === "function") rememberAttachmentNames(data.mediaNames)
    if (gen !== generation || controller.signal.aborted || state.oldest !== before) return false
    const page = normalizePage(data, before)
    if (page.kind === "invalid" || page.kind === "duplicate") {
      failPage()
      return false
    }
    const total = numberOf(data && data.total)
    const hasMore = data && typeof data.hasMore === "boolean" ? data.hasMore : null
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    backoffMs = 0
    retryReady = false
    clearRetryTimer()
    if (page.kind === "empty") {
      state.exhausted = true
      ok = true
      return true
    }
    if (state.stickToBottom === true || !canLoadEarlier() || !nearTimelineTop()) return false
    if (!scrollIdle()) {
      const idle = await waitScrollIdle(gen, controller)
      if (!idle || gen !== generation || controller.signal.aborted || state.oldest !== before) return false
      if (state.stickToBottom === true || !canLoadEarlier() || !nearTimelineTop()) return false
    }
    const snapshot = measureAnchor()
    inserted = prependEvents(page.events, { preserveScroll: true })
    restoreAnchor(snapshot)
    if (state.oldest === null || state.oldest >= before || hasMore === false) state.exhausted = true
    ok = true
    return true
  } catch {
    if (gen !== generation || controller.signal.aborted) return false
    failPage()
    return false
  } finally {
    if (inflight && inflight.controller === controller) {
      inflight = null
      state.loadingEarlier = false
    }
    if (ok && state.eventCount !== hadCount) updateHead()
    if (ok && inserted > 0) scheduleEarlierCheck()
  }
}

function onEarlierKey(event) {
  if (!event) return
  const target = event.target && typeof event.target.closest === "function" ? event.target : null
  if (target && target.closest("input, textarea, [contenteditable]")) return
  if (event.isTrusted === true) noteUserInput(event)
  if (event.key !== "Home" && event.key !== "PageUp") return
  scheduleEarlierCheck()
}

function wireLifecycle(doc) {
  const view = typeof window === "undefined" ? null : window
  const timeline = els.timeline
  if (timeline && typeof timeline.addEventListener === "function") {
    timeline.addEventListener("wheel", noteUserInput, { passive: true })
    timeline.addEventListener("touchmove", noteUserInput, { passive: true })
    timeline.addEventListener("pointerdown", noteUserInput, { passive: true })
  }
  if (els.rows && typeof els.rows.addEventListener === "function") {
    els.rows.addEventListener("load", scheduleMaintain, true)
    els.rows.addEventListener("animationend", scheduleMaintain, true)
    els.rows.addEventListener("transitionend", scheduleMaintain, true)
  }
  if (view && typeof view.addEventListener === "function") {
    view.addEventListener("resize", onViewportChange, { passive: true })
    view.addEventListener("orientationchange", onViewportChange, { passive: true })
    view.addEventListener("pagehide", onPageHide)
    view.addEventListener("pageshow", onPageShow)
    view.addEventListener("focus", onPageShow)
    if (view.visualViewport && typeof view.visualViewport.addEventListener === "function") view.visualViewport.addEventListener("resize", onViewportChange, { passive: true })
  }
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("keydown", onEarlierKey)
    doc.addEventListener("visibilitychange", onVisibilityChange)
  }
  if (doc && doc.fonts && doc.fonts.ready && typeof doc.fonts.ready.then === "function") doc.fonts.ready.then(() => scheduleMaintain())
  observeLayout()
}

function wireEarlier(deps) {
  prependEvents = deps.prependEvents
  updateHead = typeof deps.updateHead === "function" ? deps.updateHead : updateHead
  if (wired) return
  wired = true
  const timeline = els.timeline
  if (timeline && typeof timeline.addEventListener === "function") {
    timeline.addEventListener("scroll", onEarlierScroll, { passive: true })
  }
  const doc = deps.document ?? (typeof document === "undefined" ? null : document)
  wireLifecycle(doc)
}

function holdEarlierForRestore() {
  restoreHold = true
  cancelEarlier()
}

function releaseEarlierHold() {
  if (!restoreHold) return
  restoreHold = false
  scheduleEarlierCheck()
}

function noteProgrammaticTop(top) {
  expectedTop = typeof top === "number" && Number.isFinite(top) ? top : null
}

function adoptViewportAnchor() {
  const box = els.timeline
  if (!box) {
    releaseAnchor()
    return
  }
  const anchor = visibleRow(box)
  if (anchor && box.scrollTop > 0) keeper = { node: anchor.node, top: anchor.top }
  else releaseAnchor()
}

export { loadEarlier, scheduleEarlierCheck, wireEarlier, cancelEarlier, holdEarlierForRestore, releaseEarlierHold, noteProgrammaticTop, adoptViewportAnchor }
