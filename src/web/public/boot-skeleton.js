import { onLocaleChange, t } from "./i18n.js"
import { state, els } from "./store.js"
import { BOOT_ROW_MIN, bootRow, fillBootRows, watchSkeletonResize } from "./skeleton.js"
import { renderAuth, setConnected, setRecoveryMode } from "./api.js"
import { createRecoveryController } from "./load-state.js"

let stopStream = () => {}

let clearPoll = () => {}

let onLoadedRetry = () => {}

let wakeWaiters = []

let wakePending = false

let slow = false

let lastPhase = ""

let retryBound = false

let lastDetailKey = ""

let bootResizeStop = null

function hasContent() {
  return state.loaded === true || (Array.isArray(state.rows) && state.rows.length > 0)
}

function refreshBootLabel() {
  const host = els.timeline ? els.timeline.parentElement : null
  const box = host ? host.querySelector(".boot-skeleton") : null
  const label = box ? box.querySelector(".skeleton-label") : null
  if (!label) return
  const text = t("boot.connecting-to-session")
  if (label.textContent !== text) label.textContent = text
}

onLocaleChange(() => {
  refreshBootLabel()
})

function bootSkeletonRows(host) {
  const box = host.querySelector(".boot-skeleton")
  if (box) {
    let rows = box.querySelector(".boot-skeleton-rows")
    if (rows === null) {
      rows = document.createElement("div")
      rows.className = "boot-skeleton-rows"
      box.insertBefore(rows, box.firstElementChild)
    }
    rows.setAttribute("aria-hidden", "true")
    const label = box.querySelector(".skeleton-label")
    const text = t("boot.connecting-to-session")
    if (label && label.textContent !== text) label.textContent = text
    while (rows.childElementCount < BOOT_ROW_MIN) rows.appendChild(bootRow(rows.childElementCount))
    return rows
  }
  const created = document.createElement("div")
  created.className = "boot-skeleton"
  const rows = document.createElement("div")
  rows.className = "boot-skeleton-rows"
  rows.setAttribute("aria-hidden", "true")
  for (let index = 0; index < BOOT_ROW_MIN; index += 1) rows.appendChild(bootRow(index))
  created.appendChild(rows)
  const label = document.createElement("span")
  label.className = "skeleton-label"
  label.textContent = t("boot.connecting-to-session")
  created.appendChild(label)
  host.insertBefore(created, els.timeline.nextSibling)
  return rows
}

function stopBootSkeletonResize() {
  if (typeof bootResizeStop === "function") bootResizeStop()
  bootResizeStop = null
}

function mountBootSkeleton() {
  const host = els.timeline ? els.timeline.parentElement : null
  if (!host) return
  const rows = bootSkeletonRows(host)
  const box = host.querySelector(".boot-skeleton")
  const fit = () => {
    if (rows.isConnected === false) {
      stopBootSkeletonResize()
      return
    }
    const height = box && Number(box.clientHeight) > 0 ? Number(box.clientHeight) : Number(els.timeline.clientHeight) || 0
    fillBootRows(rows, height)
  }
  stopBootSkeletonResize()
  fit()
  bootResizeStop = watchSkeletonResize([box, els.timeline].filter(Boolean), fit)
}

function clearBootSkeleton() {
  stopBootSkeletonResize()
  const host = els.timeline ? els.timeline.parentElement : null
  const box = host ? host.querySelector(".boot-skeleton") : null
  if (box) box.remove()
}

function failureText(snapshot) {
  if (snapshot.kind === "missing") return t("boot.the-page-api-does-not-match-the-current-serv")
  if (snapshot.kind === "forbidden") return t("boot.you-don-t-have-permission-to-read-this-sessi")
  if (snapshot.kind === "rejected") return t("boot.session-could-not-be-loaded-please-try-again")
  return t("boot.unable-to-connect-to-ctrl-right-now-try-agai")
}

function failureDetail(snapshot) {
  const parts = []
  if (snapshot.status) parts.push(`HTTP ${snapshot.status}`)
  if (snapshot.attempts > 1) parts.push(t("boot.auto-retried-0-times", [snapshot.attempts - 1]))
  if (snapshot.code) parts.push(t("boot.error-code-0", [snapshot.code]))
  if (snapshot.detail) parts.push(t("boot.error-message-0", [snapshot.detail]))
  return parts.length > 0 ? parts.join(" · ") : t("boot.no-more-info")
}

function loadViewOf(snapshot, phase, content) {
  if (phase === "loading") return slow && !content ? { visible: true, layout: "banner", text: t("boot.connecting-to-session-please-wait"), action: "", detail: false } : { visible: false }
  if (phase === "retrying") return { visible: true, layout: "banner", text: t("boot.reconnecting"), action: t("boot.retry-now"), detail: false }
  if (phase === "offline") return { visible: true, layout: content ? "banner" : "card", text: t("boot.network-disconnected-reconnects-automaticall"), action: t("boot.retry"), detail: false }
  if (phase === "failed") return { visible: true, layout: content ? "banner" : "card", text: failureText(snapshot), action: t("boot.retry"), detail: true }
  return { visible: false }
}

function paintLoadBox(box, snapshot, view) {
  if (!view.visible) {
    box.hidden = true
    delete box.dataset.phase
    delete box.dataset.layout
    delete box.dataset.kind
    lastDetailKey = ""
    return
  }
  box.hidden = false
  box.dataset.phase = snapshot.phase
  box.dataset.layout = view.layout
  box.dataset.kind = snapshot.kind || snapshot.phase
  const isAlert = snapshot.phase === "failed"
  const role = isAlert ? "alert" : "status"
  const live = isAlert ? "assertive" : "polite"
  if (box.getAttribute("role") !== role) box.setAttribute("role", role)
  if (box.getAttribute("aria-live") !== live) box.setAttribute("aria-live", live)
  if (els.loadStateText && els.loadStateText.textContent !== view.text) els.loadStateText.textContent = view.text
  if (els.loadStateRetry) {
    const hidden = view.action === ""
    if (els.loadStateRetry.hidden !== hidden) els.loadStateRetry.hidden = hidden
    if (!hidden && els.loadStateRetry.textContent !== view.action) els.loadStateRetry.textContent = view.action
  }
  if (!els.loadStateDetail) return
  if (els.loadStateDetail.hidden === view.detail) els.loadStateDetail.hidden = !view.detail
  if (!view.detail) {
    lastDetailKey = ""
    return
  }
  const key = `${snapshot.kind}|${snapshot.status}|${snapshot.attempts}|${snapshot.detail}`
  if (key === lastDetailKey) return
  lastDetailKey = key
  if (els.loadStateDetailText) els.loadStateDetailText.textContent = failureDetail(snapshot)
  els.loadStateDetail.open = false
}

function paintLoadState(snapshot) {
  const box = els.loadState
  if (!box) return
  if (snapshot.phase === "loading" && lastPhase !== "loading") slow = false
  if (snapshot.phase !== "loading") slow = false
  lastPhase = snapshot.phase
  const locked = state.auth.locked === true
  const phase = locked ? "unauthorized" : snapshot.phase
  const view = loadViewOf(snapshot, phase, hasContent())
  paintLoadBox(box, snapshot, view)
  if (document.body) {
    if (phase === "loading") document.body.setAttribute("data-load", "loading")
    else if (phase === "idle") document.body.removeAttribute("data-load")
    else document.body.setAttribute("data-load", phase)
  }
  setRecoveryMode(phase === "retrying" || phase === "offline" || phase === "unauthorized" ? phase : "")
}

const controller = createRecoveryController({
  timers: {
    setTimeout: (run, ms) => window.setTimeout(run, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  },
  onChange: (snapshot) => paintLoadState(snapshot),
  onRetry: () => {
    if (!state.loaded) {
      wake()
      return
    }
    if (typeof onLoadedRetry === "function") {
      try {
        onLoadedRetry()
      } catch {}
    }
  },
  hasContent: () => hasContent(),
})

function wake() {
  if (wakeWaiters.length > 0) {
    const list = wakeWaiters
    wakeWaiters = []
    for (const resolve of list) resolve()
    return
  }
  wakePending = true
}

function bootPause() {
  return new Promise((resolve) => {
    if (wakePending) {
      wakePending = false
      resolve()
      return
    }
    wakeWaiters.push(resolve)
  })
}

function noteSlowBoot() {
  if (state.loaded || state.auth.locked) return
  const snapshot = controller.snapshot()
  if (snapshot.phase !== "loading") return
  if (hasContent()) return
  slow = true
  paintLoadState(snapshot)
}

function lockForAuth() {
  state.auth.required = true
  state.auth.authenticated = false
  if (state.auth.locked) {
    renderAuth()
    controller.requireAuth()
    return
  }
  state.auth.locked = true
  clearPoll()
  stopStream()
  controller.requireAuth()
  wake()
  renderAuth()
}

function unlockForAuth() {
  const wasLocked = state.auth.locked === true || controller.snapshot().phase === "unauthorized"
  state.auth.locked = false
  state.auth.authenticated = true
  renderAuth()
  if (wasLocked) controller.succeed()
}

function showTimelineProblem(error) {
  const cause = error === undefined || error === null || error === "" ? new Error(t("boot.failed-to-load-session")) : error
  setConnected(false, undefined, cause)
}

function clearTimelineProblem() {
  controller.succeed()
}

function revealTimelineStatus() {
  clearBootSkeleton()
  if (!els.timeline) return
  els.timeline.classList.remove("is-booting")
  paintLoadState(controller.snapshot())
}

function handleConnectionState(ok, live, error) {
  if (ok === true) {
    controller.succeed()
    return
  }
  if (error === undefined) return
  controller.fail(error, { hasContent: hasContent() })
}

function setLoadOnline(online) {
  controller.setOnline(online !== false)
}

function configureRetryDelays(delays) {
  return controller.setDelays(delays)
}

function loadRecoverySnapshot() {
  return controller.snapshot()
}

function beginLoadRecovery() {
  return controller.begin()
}

function wireBootSkeleton(deps) {
  ({ stopStream, clearPoll, onLoadedRetry = () => {} } = deps || {})
  if (!retryBound && els.loadStateRetry) {
    retryBound = true
    els.loadStateRetry.addEventListener("click", () => {
      controller.retryNow()
    })
  }
}

export {
  mountBootSkeleton,
  clearBootSkeleton,
  lockForAuth,
  unlockForAuth,
  bootPause,
  revealTimelineStatus,
  showTimelineProblem,
  clearTimelineProblem,
  noteSlowBoot,
  handleConnectionState,
  setLoadOnline,
  configureRetryDelays,
  loadRecoverySnapshot,
  beginLoadRecovery,
  wireBootSkeleton,
}
