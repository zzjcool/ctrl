import { t, ensureLocale, onLocaleChange } from "./i18n.js"
import { connectLocaleRefresh } from "./locale-refresh.js"
import { nextEscapeTarget } from "./layout.js"
import { RAIL_KEY, RAIL_MODE_QUERY, RAIL_OPEN_VALUE, mountSideRail } from "./side-rail.js"
import { createSheetDrawer, prepareSheet } from "./drawer.js"
import { applyAddress, wireAddress } from "./router.js"
import { NARROW_BREAKPOINT_PX } from "./side-menu.js"
import { closeDetail, closeWork, detailOpen, ensureWorkCss, openFocusRow, openWork, releaseRailWork, workOpen, workPage } from "./work.js"
import { createCountsRail, renderCounts } from "./counts.js"
import { ATTACHMENT_ACCEPT } from "./images.js"
import { iconMarkup } from "./icons.js"
import { openPreview, previewBind } from "./preview.js"
import { escapeTaken, overlayDepth } from "./overlay.js"
import { closeJobDetail, openJobDetail, refreshLocaleViews } from "./lazy-views.js"
import { STREAM_SAFETY_MS, startStream, stopStream, streamLive, wireStream } from "./stream.js"
import { applyInitialReadingPosition, noteReadingBottomReached, noteReadingSnapshot, noteReadingStream, noteReadingStreamLive, prepareReadingPosition, wireReadingPosition } from "./reading-position.js"
import { withReadingLayout } from "./reading-layout.js"
import { wireTimelineSearch } from "./timeline-search.js"
import { appendEvents, buildRow, flushTimelineLocale, jumpToTimelineSeq, loadTail, prependEvents, recordOf, refreshTimelineLocale, revealTimeline, separator, trimTimeline, wireTimeline } from "./timeline.js"
import { scheduleEarlierCheck } from "./timeline-earlier.js"
import { numberOf, pad2, toDate, dayLabel, timeLabel, timeAgo, absoluteTime, formatDuration } from "./time-format.js"
import { startTimeSync, syncedNow, timeTicker } from "./time-sync.js"
import { AUTONOMY_API, POLL_RUNNING_MS, POLL_IDLE_MS, POLL_HIDDEN_MS, MEMORY_SEARCH_MS } from "./constants.js"
import { oneLine } from "./web-utils.js"
import { noteSkeleton, bootRow, fillBootRows } from "./skeleton.js"
import { clearBootSkeleton, lockForAuth, mountBootSkeleton, unlockForAuth, wireBootSkeleton, bootPause, revealTimelineStatus, showTimelineProblem, clearTimelineProblem, noteSlowBoot, handleConnectionState, setLoadOnline, beginLoadRecovery } from "./boot-skeleton.js"
import { buildPartial, clearPartial, completePartialReveal, dropOptimisticUser, freezePartialRow, insertOptimisticUser, optimisticUserRows, partialHold, partialText, refreshInbox, renderQueue, restoreQueued, stopFromComposer, syncPartial, wireComposerQueue } from "./composer-queue.js"
import { mountComposerShape } from "./composer-shape.js"
import { abortTurn, attachFiles, autosize, composerKey, droppedImages, pastedImages, restickWhileBoxMoves, sendMessage, stopWork, toggleWide, updateComposer, wireComposer } from "./composer.js"
import { applyDevMode, refreshDevMode, toggleDevMode } from "./dev-mode.js"
import { state, els } from "./store.js"
import { MERMAID_CDN, mermaidNote, mermaidSkeleton } from "./mermaid.js"
import { focusWorkersEl } from "./workers.js"
import { REVEAL_RATE_WINDOW_MS, revealSealBoot, revealReducedMotion, revealStop, revealResume } from "./reveal.js"
import { messageOf, repaintConnection, request, api, renderAuth, refreshAuth, submitAuth, setConnected, toast, connectAuthLock, connectConnection } from "./api.js"
import { renderFocus, refreshFocus, submitFocusForm, noteFocusComposition, focusFieldKey, wireFocusWorkerNotes } from "./focus.js"
import { wireFocusDelivery } from "./focus-unread.js"
import { syncDocumentTitle, wireUnreadNotify } from "./unread-notify.js"
import { mountRailMarks } from "./rail-marks.js"
import { openFocusDetail } from "./lazy-views.js"
import { OBSERVE_API, OBSERVE_POLL_MS, observeView, observeModules, readObserve, renderObserve, refreshObserve, startObserve, stopObserve, HOST_API, HOST_POLL_MS, hostView, readHost, renderHost, refreshHost, startHostLive, stopHostLive } from "./lazy-views.js"
import { buildThinking, discardThinking, setThinkingOpen, syncThinking, wireThinking } from "./thinking.js"
import { applyJobToCard, applyToolExecutionFrame, cardOf, createCard, createJobCard, fillJobCall, registerJob, scheduleTaskMeasure, toggleJobTask, wireCards } from "./cards.js"
import { badgeText, scheduleJobRefresh, refreshJobs, wireJobs } from "./jobs.js"
import { TURN_PHASES, syncRunPanel as syncRunPanelBase, wirePending } from "./pending.js"
import { applyTokenSpeed } from "./speed.js"
import { wireStatusDigits } from "./status-digits.js"
import { attachRollingText } from "./rolling-text.js"
import { pollOnce, refreshPanel, refreshMemories, wirePolling } from "./polling.js"
import { __resetMemoryDrawerForTests, applyPinnedMemory, memoryItemEl, memoryStateText, refreshMemoryWrites, renderMemories, renderMemoryWrites, rollbackMemoryOp, toggleMemoryOps, toggleMemoryPin } from "./lazy-views.js"
import "./iui-send.js"
import { invalidatePillAnchor, jumpToLatest, noteSmoothSettle, noteTimelineScroll, onRowToggle, onViewportResize, scheduleStickToBottom, scrollToBottom, setBooting, stickObserver, watchTimelineGrowth, watchViewportSize, wireScroll } from "./scroll.js"
import "./splitter.js"
import { applyToolStreamFrame, resumeToolStreams, sealToolStreamStep, settleToolStreams } from "./tool-stream.js"
wireStatusDigits([els.events, els.workers, els.focusStatus, els.speed, els.proposalsValue, els.memoryValue, els.windowValue])
attachRollingText(els.timer, { mode: "time" })
attachRollingText(els.statusDetail)
attachRollingText(els.statusContext)
wireComposerQueue({
  state,
  els,
  buildRow,
  separator,
  updateComposer,
  autosize,
  stopWork,
})
connectAuthLock({ lockForAuth, unlockForAuth })
connectConnection(handleConnectionState)
wireBootSkeleton({ stopStream: () => stopStream(), clearPoll: () => window.clearTimeout(pollTimer), onLoadedRetry: () => schedulePoll(0, true) })
window.addEventListener("online", () => setLoadOnline(true)); window.addEventListener("offline", () => setLoadOnline(false)); setLoadOnline(typeof navigator === "undefined" || navigator.onLine !== false)
wireThinking({ invalidatePillAnchor, scheduleStickToBottom, onRowToggle })
els.timeline.addEventListener("scroll", noteTimelineScroll, { passive: true })
wireTimeline({ updateHead, showProblem: showTimelineProblem, clearProblem: clearTimelineProblem, revealStatus: revealTimelineStatus, openFocus: openFocusDeepLink })
wireFocusWorkerNotes(focusWorkersEl)
wireCards({ invalidatePillAnchor, badgeText, scheduleJobRefresh })
wireJobs({ updateHead, scheduleStickToBottom, renderFocusCards: renderFocus })
wirePending({ syncPartial, now: syncedNow, ticker: timeTicker })
wireScroll({ scheduleTaskMeasure, onBottomReached: noteReadingBottomReached })
wireReadingPosition()
wireFocusDelivery({
  refreshCounts: () => countsRail.refreshCounts(),
  syncTitle,
  openTimeline: showTimelineSeq,
  openFocus: openFocusDeepLink,
})
wireUnreadNotify({ openFocus: openFocusDeepLink })
state.onFocusTally = syncTitle
wirePolling({
  refreshCounts: () => countsRail.refreshCounts(),
  agentSnapshotAge: () => Date.now() - lastAgentSnapshot,
  noteAgentSnapshot: () => {
    lastAgentSnapshot = Date.now()
  },
  applyAgent,
  renderMemories,
  startStream,
  applyTurn,
  appendEvents,
  trimTimeline,
  releasePartialHold: () => partialHold.release(),
  applyDevMode,
  applyAutonomy,
  refreshInbox,
  refreshHead,
  updateHead,
  updateEmpty,
  updateComposer,
  schedulePoll,
})
try {
  if ("scrollRestoration" in history) history.scrollRestoration = "manual"
} catch {}
function pickName(data) {
  if (typeof data?.agent === "string" && data.agent.trim()) return data.agent.trim()
  const agent = data && typeof data.agent === "object" && data.agent ? data.agent : null
  if (agent && typeof agent.name === "string" && agent.name.trim()) return agent.name.trim()
  if (data?.session && typeof data.session.name === "string" && data.session.name.trim()) {
    return data.session.name.trim()
  }
  return ""
}

const RESUME_TITLE = {
  dangling_tool_call: "上次有一个工具调用没有结果，已经按失败标记",
  interrupted_turn: "上次的模型调用没有返回，那一轮被中断了",
}
onLocaleChange(() => { Object.assign(RESUME_TITLE, { dangling_tool_call: t("app.the-last-tool-call-returned-no-result-and-ha"), interrupted_turn: t("app.the-last-model-call-didn-t-return-so-that-tu") }) })
function resumeKind() {
  const kind = state.resumePoint && typeof state.resumePoint.kind === "string" ? state.resumePoint.kind : ""
  if (!kind || kind === "clean" || kind === "empty") return ""
  if (state.eventCount <= 0) return ""
  return kind
}
function applyAgent(data) {
  const name = pickName(data)
  if (name) state.name = name

  const session = data && typeof data.session === "object" && data.session ? data.session : null
  if (session) {
    const count = numberOf(session.eventCount)
    if (count !== null) state.eventCount = Math.max(state.eventCount, count)
  }
  if (data && data.resumePoint !== undefined) state.resumePoint = data.resumePoint ?? null
  if (data && data.turn !== undefined) applyTurn(data.turn)
  applyMemoryMeta(data)
  applyQueueMeta(data)
  applyContextMeta(data)
}
function applyTurn(turn) {
  const incoming = turn && typeof turn === "object" ? turn : { running: false }
  const current = state.turn && typeof state.turn === "object" ? state.turn : null
  const incomingRev = typeof incoming.rev === "number" && Number.isFinite(incoming.rev) ? incoming.rev : null, currentRev = current && typeof current.rev === "number" && Number.isFinite(current.rev) ? current.rev : null
  if (incomingRev !== null && currentRev !== null) {
    const sameTurn = !incoming.startedAt || !current.startedAt || incoming.startedAt === current.startedAt
    if (sameTurn ? incomingRev < currentRev : incoming.startedAt < current.startedAt) return
  }
  const wasRunning = Boolean(state.turn && state.turn.running)
  const keepOptimistic = !incoming.running && Date.now() < state.optimisticUntil
  if (incoming.running) state.optimisticUntil = 0
  if (!keepOptimistic) state.turn = incoming
  if (!keepOptimistic && wasRunning && !incoming.running && state.partialEl) partialHold.hold()
  if (incoming.running && typeof resumeToolStreams === "function") resumeToolStreams()
  if (!incoming.running && wasRunning && typeof settleToolStreams === "function") settleToolStreams()
  if (incoming.running && !partialHold.release(incoming.startedAt ?? "")) clearPartial(true)
}

function applyMemoryMeta(data) {
  const memory = data && typeof data.memory === "object" && data.memory ? data.memory : null
  if (!memory) return
  const count = numberOf(memory.memories)
  state.memoryCount = count === null ? null : Math.max(0, count)
}

function applyQueueMeta(data) {
  const selfEdit = data && typeof data.selfEdit === "object" && data.selfEdit ? data.selfEdit : null
  if (selfEdit) state.selfEdit = selfEdit.busy === true ? selfEdit : null
  const queue = data && typeof data.proposals === "object" && data.proposals ? data.proposals : null
  if (queue) {
    const open = numberOf(queue.open)
    if (open !== null) state.proposalOpen = Math.max(0, open)
  }
}

function applyContextMeta(data) {
  const context = data && typeof data.context === "object" && data.context ? data.context : null
  if (!context) return
  const chars = numberOf(context.chars)
  if (chars !== null) state.windowChars = Math.max(0, chars)
  const windowStart = numberOf(context.windowStart)
  if (windowStart !== null) state.windowStart = windowStart
}

const countText = (ready, value) => (ready ? String(value) : "—")

const countsRail = createCountsRail(els, request, applyCounts)

function applyCounts(view) {
  if (view.workers !== null) state.workerCount = view.workers
  state.focusRunning = view.focusRunning
  state.focusQueued = view.focusQueued
  state.workerRunning = view.workerRunning
  state.workerTotal = view.workerTotal
  if (view.workerRunning !== null) state.workersLoaded = true
  updateHead()
}

function syncTitle() {
  syncDocumentTitle({ base: state.name ? `${state.name} · ctrl` : "ctrl", waiting: state.focusWaiting, unread: state.focusUnread })
}

function showTimelineSeq(seq) {
  if (railBreakpoint.matches) setPanelOpen(false)
  void jumpToTimelineSeq(seq)
}

function openFocusDeepLink(id) {
  const wanted = String(id ?? "").trim()
  if (wanted === "") return
  void ensureWorkCss("focus").catch(() => {}).then(() => {
    if (!openWork("focus")) return
    const knownIn = (pool) => (Array.isArray(pool) ? pool : []).some((entry) => entry !== null && typeof entry === "object" && entry.id === wanted)
    const known = knownIn(state.focus) || knownIn(state.focusDoneItems) || (state.focusFetched instanceof Map && state.focusFetched.has(wanted))
    openFocusDetail(wanted)
    if (known) return
    void refreshFocus().then(() => {
      openFocusDetail(wanted)
    })
  })
}

function updateHead() {
  els.name.textContent = state.name || "—"
  if (typeof state.onFocusTally === "function") state.onFocusTally()

  els.events.textContent = state.loaded ? String(Math.max(0, state.eventCount)) : "—"

  const focusStatus = els.focusStatus
  if (focusStatus !== null && focusStatus !== undefined) {
    const running = state.focusRunning
    focusStatus.textContent = countText(running !== null, running === null ? 0 : Math.max(0, running))
  }
  const fallbackCount = Math.max(0, state.workerCount)
  const runningWorkers = typeof state.workerRunning === "number" ? Math.max(0, state.workerRunning) : null
  els.workers.textContent = countText(state.workersLoaded, runningWorkers === null ? String(fallbackCount) : String(runningWorkers))

  const devMode = state.devMode === true
  els.devModeToggle.classList.toggle("is-on", devMode)
  els.devModeToggle.title = devMode
    ? t("app.dev-mode-on-shows-proposals-and-self-edit-pa")
    : t("app.dev-mode-off-proposals-and-self-edit-panels")
  els.devModeValue.textContent = devMode ? t("app.on") : t("app.off")
  const selfEdit = state.selfEdit
  els.selfEditItem.hidden = !devMode || !selfEdit
  if (selfEdit) {
    const branch = typeof selfEdit.branch === "string" ? selfEdit.branch : ""
    const shown = branch === "" ? "self_edit" : branch.length > 20 ? `…${branch.slice(-16)}` : branch
    els.selfEditValue.textContent = `🔒 ${shown}`
    els.selfEditItem.title = t("app.self-edit-running-job-0-branch-1-proposal-2", [selfEdit.jobId || "?", branch || "?", selfEdit.proposalId || "?"])
  }

  const proposalOpen = state.proposalOpen
  els.proposalsItem.hidden = !devMode || proposalOpen === null || proposalOpen <= 0
  els.proposalsValue.textContent = proposalOpen === null ? "" : String(proposalOpen)
  els.proposalsItem.title =
    proposalOpen === null ? t("app.pending-proposals") : t("app.0-proposals-awaiting-decision-api-agent-prop", [proposalOpen])

  const kind = resumeKind()
  els.resume.hidden = !kind
  els.resume.title = kind ? RESUME_TITLE[kind] || t("app.resume-from-where-you-left-off-0", [kind]) : ""

  const memories = state.memoryCount
  els.memoryItem.hidden = memories === null
  els.memoryValue.textContent = memories === null ? "" : String(memories)
  if (els.memoryBtn) els.memoryBtn.title = memories === null ? t("app.see-what-it-remembers") : t("app.it-remembers-0-items-click-to-search-pin-or", [memories])

  const chars = state.windowChars
  els.windowItem.hidden = chars === null
  els.windowValue.textContent = chars === null ? "" : String(chars)
  els.windowItem.title =
    chars === null
      ? t("app.characters-in-this-window")
      : state.windowStart !== null
        ? t("app.this-window-starts-at-seq-0-1-characters-tot", [state.windowStart, chars])
        : t("app.0-characters-total-in-this-window", [chars])
}

function applyAutonomy(data) {
  if (!data || typeof data.paused !== "boolean") return
  state.autonomyPaused = data.paused
  renderAutonomy()
}

function renderAutonomy() {
  if (!els.autonomyToggle) return
  const paused = state.autonomyPaused
  els.autonomyToggle.hidden = paused === null
  if (paused === null) return
  els.autonomyToggle.dataset.paused = paused ? "true" : "false"
  els.autonomyToggle.setAttribute("aria-pressed", paused ? "true" : "false")
  els.autonomyToggle.disabled = state.autonomyBusy === true
  if (els.autonomyLabel) els.autonomyLabel.textContent = paused ? t("app.frozen") : t("app.freeze-autonomy")
  els.autonomyToggle.title = paused
    ? t("app.autonomy-is-frozen-auto-dispatch-auto-merge")
    : t("app.freeze-autonomy-pause-auto-dispatch-auto-mer")
}

async function toggleAutonomy() {
  if (state.autonomyPaused === null || state.autonomyBusy) return
  state.autonomyBusy = true
  renderAutonomy()
  try {
    applyAutonomy(await request(AUTONOMY_API, { method: "POST", body: { paused: !state.autonomyPaused } }))
    toast(state.autonomyPaused ? t("app.autonomy-frozen-auto-dispatch-auto-merge-and") : t("app.autonomy-restored"))
  } catch (error) {
    toast(t("app.failed-to-toggle-autonomy-0", [messageOf(error)]))
  } finally {
    state.autonomyBusy = false
    renderAutonomy()
  }
}

function updateEmpty() {
  const empty = state.loaded && state.eventCount === 0
  els.empty.hidden = !empty
  if (!empty) return
  const name = state.name || t("app.this-agent")
  els.emptyLine.textContent = t("app.this-is-0-an-always-on-agent-that-doesn-t-ac", [name])
}

let lastAgentSnapshot = 0

function syncPanelDialog(open) {
  const aside = els.aside
  if (!aside) return
  if (open && railBreakpoint.matches) {
    aside.setAttribute("role", "dialog")
    aside.setAttribute("aria-modal", "true")
    if (aside.getAttribute("tabindex") === null) aside.setAttribute("tabindex", "-1")
    if (typeof aside.focus === "function") aside.focus({ preventScroll: true })
    return
  }
  if (aside.getAttribute("role") === "dialog") {
    aside.removeAttribute("role")
    aside.removeAttribute("aria-modal")
    if (els.panelToggle && typeof els.panelToggle.focus === "function") els.panelToggle.focus()
  }
}

let panelRailOverlay = null

function panelSheetOverlay() {
  if (panelRailOverlay !== null) return panelRailOverlay
  panelRailOverlay = createSheetDrawer({
    id: "nav",
    doc: document,
    surface: () => ({
      set hidden(value) {
        document.body.classList.toggle("panel-open", !value)
        if (els.aside && els.aside.classList) els.aside.classList.toggle("is-open", !value)
      },
    }),
    closeDelay: 0,
    onClose: () => {
      syncPanelDialog(false)
      syncRailToggle()
      releaseRailWork()
    },
  })
  return panelRailOverlay
}

function setPanelOpen(open) {
  const overlay = panelSheetOverlay()
  const closed = !open && overlay.close()
  if (open) overlay.open()
  if (!open) {
    if (!closed) {
      document.body.classList.remove("panel-open")
      releaseRailWork()
    }
  }
  syncPanelDialog(open)
  if (open || !closed) syncRailToggle()
}

const sideMenu = {
  rows: [],
}

let workEntrySeq = 0

export function wireWorkEntries() {
  sideMenu.rows = Array.from(document.querySelectorAll("[data-work-open]"))
  for (const row of sideMenu.rows) {
    const prefetch = () => {
      const name = String(row.dataset.workOpen || "")
      if (name !== "") void ensureWorkCss(name).catch(() => {})
    }
    row.addEventListener("touchstart", prefetch, { passive: true })
    row.addEventListener("click", () => {
      const name = String(row.dataset.workOpen || "")
      if (workPage() === name) return closeWork({ root: true })
      const seq = (workEntrySeq += 1)
      void ensureWorkCss(name).catch(() => {}).then(() => {
        if (seq !== workEntrySeq) return
        if (name === "settings") {
          openSettingsPage()
          return
        }
        openWork(name, { root: true })
      })
    })
  }
}

let escapedEvent = null

function closeInnermostLayer(event) {
  if (escapedEvent === event) return
  if (escapeTaken(event)) return
  const layer = nextEscapeTarget({
    detail: detailOpen(),
    work: workOpen(),
    panel: document.body.classList.contains("panel-open"),
  })
  if (layer === null) return
  escapedEvent = event
  if (event.cancelable) event.preventDefault()
  if (layer === "detail") return closeDetail()
  if (layer === "work") return closeWork()
  setPanelOpen(false)
}

function togglePanel() {
  setPanelOpen(!document.body.classList.contains("panel-open"))
}

const railView = mountSideRail(document, window)
const railBreakpoint = window.matchMedia(`(max-width: ${NARROW_BREAKPOINT_PX}px)`)
const railModeViewport = window.matchMedia(RAIL_MODE_QUERY)

function railOpen() {
  return railView !== null ? railView.open() : document.documentElement.getAttribute("data-rail-open") === "true"
}

function railHidden() { return !railOpen() }

function railExpanded() {
  return railBreakpoint.matches ? document.body.classList.contains("panel-open") : railOpen()
}

function syncRailToggle() {
  const expanded = railExpanded()
  els.panelToggle.setAttribute("aria-expanded", expanded ? "true" : "false")
  els.panelToggle.title = railBreakpoint.matches ? t("app.navigation") : expanded ? t("app.collapse-sidebar") : t("app.expand-sidebar")
}

function setRailHidden(hidden) {
  withReadingLayout(() => {
    if (railView !== null) railView.setOpen(hidden !== true, false)
    else {
      const root = document.documentElement
      if (hidden === true) root.removeAttribute("data-rail-open")
      else root.setAttribute("data-rail-open", "true")
      try {
        if (hidden === true) window.localStorage.removeItem(RAIL_KEY)
        else window.localStorage.setItem(RAIL_KEY, RAIL_OPEN_VALUE)
      } catch {}
    }
    syncRailToggle()
  })
}

function toggleRail() { setRailHidden(!railHidden()) }

railBreakpoint.addEventListener("change", () => {
  syncRailToggle()
})

document.addEventListener("keydown", (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
  if (event.key !== "b" && event.key !== "B") return
  if (!railModeViewport.matches) return
  event.preventDefault()
  toggleRail()
})

syncRailToggle()

const narrowViewport = window.matchMedia("(max-width: 620px)")

const composerShape = mountComposerShape(els, revealReducedMotion, { onToggle: scheduleStickToBottom, onResize: () => restickWhileBoxMoves(state.stickToBottom === true) })

let runPanelShown = false

function syncRunPanel() {
  const next = Boolean(state.turn && state.turn.running)
  const changed = next !== runPanelShown
  const before = changed ? composerShape.snapshot() : null
  if (before) composerShape.guard(before)
  syncRunPanelBase(); if (!next) flushTimelineLocale()
  if (!changed) return
  runPanelShown = next; if (!next) noteSmoothSettle(1000)
  composerShape.refit(before)
}

narrowViewport.addEventListener("change", () => {
  updateComposer()
})

wireComposer({
  composerShape,
  renderQueue,
  insertOptimisticUser,
  dropOptimisticUser,
  refreshInbox,
  schedulePoll,
  scheduleStickToBottom,
  stickToLatest: jumpToLatest,
  syncRunPanel,
  updateHead,
})

let pollTimer = 0

function schedulePoll(delay, urgent = false) {
  window.clearTimeout(pollTimer)
  const hidden = typeof document !== "undefined" && document.hidden === true && !urgent
  const floor = hidden ? POLL_HIDDEN_MS : streamLive() && !urgent ? STREAM_SAFETY_MS : 0
  pollTimer = window.setTimeout(() => {
    void pollOnce()
  }, Math.max(0, delay, floor))
}

async function refreshHead() {
  try {
    const [data] = await Promise.all([api(""), refreshJobs()])
    applyAgent(data)
    lastAgentSnapshot = Date.now()
    setConnected(true)
    updateHead()
    updateEmpty()
    updateComposer()
  } catch {
  }
}

async function tryLoadAgent() {
  let data
  try { data = await api("") } catch (error) { setConnected(false, undefined, error); return false }
  applyAgent(data)
  lastAgentSnapshot = Date.now()
  setConnected(true)
  updateHead()
  void countsRail.refreshCounts()
  void refreshJobs()
  if (state.eventCount > 0 && (await loadTail({ scroll: false })) !== true) return false
  state.loaded = true
  if (typeof applyInitialReadingPosition === "function") applyInitialReadingPosition()
  if (state.stickToBottom) scrollToBottom()
  updateHead()
  updateEmpty()
  scheduleEarlierCheck()
  syncRunPanel()
  updateComposer()
  scheduleStickToBottom()
  return true
}

function submitComposer(event) {
  event.preventDefault()
  void sendMessage()
}

function wireFocusLists(activateFocus) {
  const bind = (list) => {
    if (!list) return
    list.addEventListener("click", (event) => {
      if (event.target instanceof Element) activateFocus(event.target)
    })
    list.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return
      if (!(event.target instanceof Element)) return
      if (event.target.closest(".focus-answer")) return; if (event.target.closest(".focus-card-answered")) return
      if (event.target.closest(".focus-stage-seg")) return
      event.preventDefault()
      activateFocus(event.target)
    })
  }
  for (const list of [els.focusList, els.focusWait, els.focusRun, els.focusQueued, els.focusReview, els.focusUnreadList, els.focusDoneList, els.focusAnsweredList]) bind(list)
  for (const list of [els.focusSearchDoneList, els.focusSearchArchiveList]) bind(list)
}

function bind() {
  watchTimelineGrowth()
  wireWorkEntries()

  els.devModeToggle.addEventListener("click", () => {
    void toggleDevMode(updateHead)
  })

  renderAutonomy()
  renderAuth()
  wireComposerEvents()
  wireRailEvents()
  wireFocusEvents()
  wireMemoryEvents()
  wireTimelineEvents()
  wireShellEvents()
  wirePromptButtons()
}

function wireComposerEvents() {
  els.composer.addEventListener("submit", submitComposer)

  els.stopButton.addEventListener("click", () => {
    stopFromComposer()
  })

  els.queueCancel.addEventListener("click", () => {
    void restoreQueued()
  })

  els.input.addEventListener("input", autosize)

  els.input.addEventListener("paste", (event) => {
    const files = pastedImages(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    void attachFiles(files)
  })

  els.attach.addEventListener("click", () => {
    els.file.value = ""
    els.file.click()
  })

  els.expand.addEventListener("click", () => {
    toggleWide()
  })

  els.file.addEventListener("change", () => {
    void attachFiles(els.file.files)
  })

  els.composer.addEventListener("dragover", (event) => {
    event.preventDefault()
    els.composer.classList.add("is-dragging")
  })

  els.composer.addEventListener("dragleave", () => {
    els.composer.classList.remove("is-dragging")
  })

  els.composer.addEventListener("drop", (event) => {
    event.preventDefault()
    els.composer.classList.remove("is-dragging")
    const files = droppedImages(event)
    if (files.length === 0) {
      toast(t("upload.could-not-read-the-dropped-file-drag-the-file-it"))
      return
    }
    void attachFiles(files)
  })
  els.input.addEventListener("keydown", composerKey)
}

function wireRailEvents() {
  prepareSheet(document, els.aside, { head: ".side-head", close: "#side-close" })
  previewBind()

  els.sideClose.addEventListener("click", () => {
    setPanelOpen(false)
  })

  els.panelToggle.addEventListener("click", () => {
    if (!railBreakpoint.matches) return toggleRail()
    if (railExpanded()) return setPanelOpen(false)
    void ensureWorkCss("focus").catch(() => {})
    togglePanel()
  })
}

function wireFocusEvents() {
  els.focusForm.addEventListener("submit", submitFocusForm)
  els.focusInput.addEventListener("keydown", noteFocusComposition)
  els.focusInput.addEventListener("keyup", focusFieldKey)

  const activateFocus = (target) => {
    if (target.closest("[data-job-id]")) return
    if (target.closest(".focus-workers")) return
    if (target.closest(".focus-jobs")) return
    if (target.closest(".focus-answer")) return; if (target.closest(".focus-card-answered")) return
    if (target.closest(".focus-agent-link")) return
    if (target.closest(".focus-stage-seg")) return
    if (target.closest(".focus-unread-ack, .focus-unread-jump")) return
    const blocker = target.closest(".focus-blocked-name")
    if (blocker && typeof blocker.dataset.blockerId === "string" && blocker.dataset.blockerId !== "") {
      if (!openWork("focus")) return
      openFocusDetail(blocker.dataset.blockerId)
      return
    }
    const row = target.closest("li.focus-item, li.focus-orphan-row")
    if (!row || !row.dataset.id) return
    const selection = window.getSelection ? String(window.getSelection() || "") : ""
    if (selection) return
    if (!openWork("focus")) return
    openFocusDetail(row.dataset.id)
  }

  wireFocusLists(activateFocus)
}

function wireMemoryEvents() {
  els.memoryBtn?.addEventListener("click", () => {
    renderMemories()
    els.drawerQuery.focus()
  })

  els.drawerForm.addEventListener("submit", (event) => {
    event.preventDefault()
    state.drawerQuery = els.drawerQuery.value
    void refreshMemories()
  })

  els.drawerAll.addEventListener("change", () => {
    state.drawerAll = els.drawerAll.checked
    void refreshMemories()
  })

  let searchTimer = 0
  els.drawerQuery.addEventListener("input", () => {
    window.clearTimeout(searchTimer)
    searchTimer = window.setTimeout(() => {
      searchTimer = 0
      state.drawerQuery = els.drawerQuery.value
      void refreshMemories()
    }, MEMORY_SEARCH_MS)
  })

  wireTimelineSearch({ openTimeline: showTimelineSeq })
}

function wireTimelineEvents() {
  document.addEventListener("keydown", (event) => {
    if (event.key !== "End") return
    const target = event.target instanceof Element ? event.target : null
    const editing = Boolean(target && target.closest("input, textarea, [contenteditable]"))
    if (editing && !event.metaKey && !event.ctrlKey) return
    if (target && target.closest("#work")) return
    if (overlayDepth() > 0) return
    event.preventDefault()
    jumpToLatest()
  })

  els.jumpPill.addEventListener("click", () => { jumpToLatest(); if (els.timeline && typeof els.timeline.focus === "function") els.timeline.focus({ preventScroll: true }) })

  els.rows.addEventListener("toggle", onRowToggle, true)

  els.rows.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const root = target.closest("div.tool.job")
    if (!root) return
    const card = cardOf.get(root)
    if (!card) return
    if (target.closest(".job-toggle")) {
      toggleJobTask(card)
      return
    }
    if (!target.closest(".job-task") || !card.taskOverflows) return
    if (root.dataset.open === "true") return
    const selection = window.getSelection ? String(window.getSelection() || "") : ""
    if (selection) return
    toggleJobTask(card, true)
  })
}

function wireShellEvents() {
  els.autonomyToggle?.addEventListener("click", () => {
    void toggleAutonomy()
  })

  els.authForm?.addEventListener("submit", (event) => {
    void submitAuth(event)
  })

  window.addEventListener("resize", onViewportResize, { passive: true })
  watchViewportSize()

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) revealStop()
    else revealResume()
    if (!document.hidden && state.loaded) schedulePoll(0)
  })

  window.addEventListener("focus", () => {
    if (state.loaded) schedulePoll(0)
  })

  els.updateInstall?.addEventListener("click", () => {
    void import("./update.js").then((mod) => mod.installUpdate())
  })
}

function wirePromptButtons() {
  for (const button of document.querySelectorAll(".prompt")) {
    button.addEventListener("click", () => {
      els.input.value = button.dataset.prompt || button.textContent || ""
      autosize()
      els.input.focus()
    })
  }
}

function openSettingsPage() {
  openWork("settings", { root: true })
}

const BOOT_REVEAL_FALLBACK_MS = 3000

connectLocaleRefresh(() => { renderFocus(); renderAutonomy(); updateHead(); updateEmpty(); updateComposer(); renderQueue(); renderAuth(); repaintConnection(); syncRunPanel(); syncRailToggle(); syncTitle(); refreshTimelineLocale(); refreshLocaleViews() })

async function boot() {
  void ensureLocale()
  const iconHosts =
    typeof document !== "undefined" && typeof document.querySelectorAll === "function"
      ? document.querySelectorAll("[data-icon]")
      : []
  for (const host of iconHosts) {
    const iconName = host.getAttribute("data-icon")
    if (!iconName) continue
    host.outerHTML = iconMarkup(iconName)
  }
  if (els.file) els.file.accept = ATTACHMENT_ACCEPT
  bind()
  mountBootSkeleton()
  beginLoadRecovery()
  window.setTimeout(noteSlowBoot, BOOT_REVEAL_FALLBACK_MS)
  autosize()
  renderFocus()
  renderAutonomy()
  updateHead()
  updateEmpty()
  updateComposer()

  await refreshAuth()
  if (!state.auth.locked && typeof startTimeSync === "function") startTimeSync()
  if (state.auth.locked) {
    setBooting(false)
    if (state.stickToBottom) scrollToBottom()
    revealTimeline()
    renderAuth()
    return
  }

  if (typeof prepareReadingPosition === "function") await prepareReadingPosition()
  wireAddress()
  if (typeof location !== "undefined" && location.hash !== "") void applyAddress()
  void refreshFocus()
  void refreshInbox()
  void refreshDevMode()

  while (!state.loaded && !state.auth.locked) {
    if ((await tryLoadAgent()) === true) break
    if (state.auth.locked) break
    await bootPause()
  }
  if (state.auth.locked) { setBooting(false); if (state.stickToBottom) scrollToBottom(); revealTimeline(); renderAuth(); return }

  if (state.eventCount === 0) clearTimelineProblem()
  setBooting(false)
  if (state.stickToBottom) scrollToBottom()
  revealTimeline()
  revealSealBoot()
  schedulePoll(state.turn && state.turn.running ? POLL_RUNNING_MS : POLL_IDLE_MS)
}

void boot()
mountRailMarks(document, window)

wireStream({ state, setConnected, syncRunPanel, openPreview, partialHold, syncPartial, syncThinking, discardThinking, updateHead, updateComposer, applyTurn, refreshInbox, clearPartial, schedulePoll, refreshFocus: () => refreshFocus({ answered: false }), refreshCounts: () => countsRail.refreshCounts(), applySpeed: (payload) => applyTokenSpeed(payload, { item: els.speedItem, value: els.speed }), applyToolStream: applyToolStreamFrame, applyToolExecution: applyToolExecutionFrame, completePartial: completePartialReveal, sealToolStreams: sealToolStreamStep, freezePartial: freezePartialRow, applyReadingPosition: noteReadingStream, applyReadingSnapshot: noteReadingSnapshot, onStreamLive: noteReadingStreamLive })

function backToFocus() {
  const pill = document.getElementById("job-detail-focus")
  const focusId = pill ? String(pill.dataset.id || "") : ""
  closeJobDetail()
  if (!focusId) return
  openFocusRow(focusId)
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return
  closeInnermostLayer(event)
})

const focusPill = document.getElementById("job-detail-focus")
if (focusPill) focusPill.addEventListener("click", backToFocus)

document.addEventListener("click", (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  if (target.closest("button.worker-stop")) return
  const holder = target.closest("[data-job-id]")
  if (!holder) return
  const id = holder.getAttribute("data-job-id")
  if (!id) return
  event.preventDefault()
  const focusRow = holder.closest("li.focus-item")
  const focusId = String(holder.dataset.focusId || "") || (focusRow ? String(focusRow.dataset.id || "") : "")
  if (!openWork("job")) return
  openJobDetail(id, focusId ? { kind: "focus", id: focusId } : undefined)
})

export const __testOnly = {
  revealTimeline,
  boot,
  fillBootRows,
  mountBootSkeleton,
  clearBootSkeleton,
  bootRow,
  buildRow,
  recordOf,
  buildThinking,
  setThinkingOpen,
  createCard,
  cardOf,
  createJobCard,
  registerJob,
  mermaidNote,
  mermaidSkeleton,
  noteSkeleton,
  oneLine,
  sendMessage,
  abortTurn,
  optimisticUserRows,
  stickObserver,
  appendEvents,
  prependEvents,
  updateHead,
  renderCounts: (payload) => renderCounts(els, payload),
  applyMemoryMeta,
  memoryStateText,
  memoryItemEl,
  renderMemories,
  toggleMemoryOps,
  rollbackMemoryOp,
  refreshMemoryWrites,
  renderMemoryWrites,
  __resetMemoryDrawerForTests,
  refreshMemories,
  toggleMemoryPin,
  applyPinnedMemory,
  refreshFocus,
  refreshCounts: () => countsRail.refreshCounts(),
  updateEmpty,
  clearPartial,
  partialText,
  syncPartial,
  syncThinking,
  buildPartial,
  applyJobToCard,
  fillJobCall,
  setPanelOpen,
  closeInnermostLayer,
  openWork,
  closeWork,
  renderAuth,
  authState: state.auth,
  railHidden,
  railExpanded,
  syncRailToggle,
  setRailHidden,
  toggleRail,
  pad2,
  toDate,
  dayLabel,
  timeLabel,
  timeAgo,
  absoluteTime,
  formatDuration,
  TURN_PHASES,
  REVEAL_RATE_WINDOW_MS,
  BOOT_REVEAL_FALLBACK_MS,
  MERMAID_CDN,
  RAIL_KEY,
  RAIL_HIDDEN: "hidden",
  RAIL_OPEN_VALUE,
  get OBSERVE_API() { return OBSERVE_API },
  get OBSERVE_POLL_MS() { return OBSERVE_POLL_MS },
  get observeView() { return observeView },
  get observeModules() { return observeModules },
  readObserve,
  renderObserve,
  refreshObserve,
  startObserve,
  stopObserve,
  get HOST_API() { return HOST_API },
  get HOST_POLL_MS() { return HOST_POLL_MS },
  get hostView() { return hostView },
  readHost,
  renderHost,
  refreshHost,
  startHostLive,
  stopHostLive,
}

export { __testOnlyReady } from "./lazy-views.js"
