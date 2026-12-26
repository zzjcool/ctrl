import { POLL_CATCHUP_MS, POLL_IDLE_MS, POLL_RUNNING_MS } from "./constants.js"
import { whenPageLoaded } from "./web-utils.js"
import { syncedNow } from "./time-sync.js"

export const STREAM_URL = "/api/v1/stream"

export const STREAM_RETRY_BASE_MS = 900

export const STREAM_RETRY_MAX_MS = 30_000

export const STREAM_TOPICS = [
  "turn.delta",
  "turn.state",
  "tool.execution",
  "job.update",
  "focus.update",
  "proposal.update",
  "events.append",
  "inbox.update",
  "preview.show",
  "speed.update",
  "reading.position",
  "reading.owner",
  "snapshot",
]

export function retryDelay(attempt, base = STREAM_RETRY_BASE_MS, max = STREAM_RETRY_MAX_MS) {
  const floor = Number.isFinite(base) && base > 0 ? Math.floor(base) : STREAM_RETRY_BASE_MS
  const ceiling = Number.isFinite(max) && max >= floor ? Math.floor(max) : STREAM_RETRY_MAX_MS
  const tries = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0
  const grown = floor * 2 ** Math.min(tries, 8)
  return Math.min(Math.max(grown, floor), ceiling)
}

export function parseFrameData(raw) {
  if (typeof raw !== "string" || raw === "") return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export class StreamClient {
  constructor(options = {}) {
    this.url = typeof options.url === "string" && options.url !== "" ? options.url : STREAM_URL
    this.create =
      typeof options.create === "function"
        ? options.create
        : (url) => new window.EventSource(url)
    this.onFrame = typeof options.onFrame === "function" ? options.onFrame : () => {}
    this.onState = typeof options.onState === "function" ? options.onState : () => {}
    this.timers =
      options.timers && typeof options.timers.setTimeout === "function"
        ? options.timers
        : { setTimeout: (run, ms) => window.setTimeout(run, ms), clearTimeout: (id) => window.clearTimeout(id) }
    this.topics = Array.isArray(options.topics) ? options.topics : STREAM_TOPICS
    this.source = null
    this.attempt = 0
    this.retryTimer = 0
    this.cancelOpen = () => {}
    this.closed = false
    this.running = false
    this.lastEventId = ""
  }

  live() {
    return this.running
  }

  open() {
    if (this.closed) return this
    this.cancelRetry()
    this.cancelPendingOpen()
    this.dropSource()
    let fired = false
    const cancel = whenPageLoaded(() => {
      fired = true
      this.cancelOpen = () => {}
      if (!this.closed) this.connect()
    })
    this.cancelOpen = fired ? () => {} : cancel
    return this
  }

  connect() {
    let source = null
    try {
      source = this.create(this.connectUrl())
    } catch {
      this.scheduleRetry()
      return
    }
    if (!source) {
      this.scheduleRetry()
      return
    }
    this.source = source
    source.onopen = () => {
      this.attempt = 0
      this.enter()
    }
    source.onerror = () => {
      this.leave()
      this.dropSource()
      this.scheduleRetry()
    }
    for (const topic of this.topics) {
      if (typeof source.addEventListener !== "function") continue
      source.addEventListener(topic, (event) => this.deliver(topic, event))
    }
  }

  connectUrl() {
    if (this.lastEventId === "") return this.url
    const separator = this.url.includes("?") ? "&" : "?"
    return `${this.url}${separator}lastEventId=${encodeURIComponent(this.lastEventId)}`
  }

  cancelPendingOpen() {
    const cancel = this.cancelOpen
    this.cancelOpen = () => {}
    cancel()
  }

  close() {
    this.closed = true
    this.leave()
    this.cancelRetry()
    this.cancelPendingOpen()
    this.dropSource()
  }

  suspend() {
    if (this.closed) return
    this.leave()
    this.cancelPendingOpen()
    this.dropSource()
  }

  resume() {
    if (this.closed) return
    this.attempt = 0
    this.open()
  }

  deliver(topic, event) {
    const lastEventId = event && typeof event.lastEventId === "string" ? event.lastEventId : ""
    if (lastEventId !== "") this.lastEventId = lastEventId
    const frame = { topic, data: parseFrameData(event && event.data), at: syncedNow(), ...(lastEventId === "" ? {} : { lastEventId }) }
    try {
      this.onFrame(frame)
    } catch {}
  }

  enter() {
    if (this.running) return
    this.running = true
    this.notify(true)
  }

  leave() {
    if (!this.running) return
    this.running = false
    this.notify(false)
  }

  notify(live) {
    try {
      this.onState(live)
    } catch {}
  }

  scheduleRetry() {
    if (this.closed || this.retryTimer) return
    const wait = retryDelay(this.attempt)
    this.attempt += 1
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = 0
      this.open()
    }, wait)
  }

  cancelRetry() {
    if (!this.retryTimer) return
    this.timers.clearTimeout(this.retryTimer)
    this.retryTimer = 0
  }

  dropSource() {
    const source = this.source
    this.source = null
    if (!source) return
    source.onopen = null
    source.onerror = null
    try {
      source.close()
    } catch {}
  }
}

let state = { streamLive: false, turn: null, errors: 0 }

const activeToolExecutions = new Map()

function noteToolExecutionFrame(data) {
  if (!data || typeof data !== "object") return
  const callId = String(data.callId ?? "")
  if (callId === "") return
  if (data.phase === "end") activeToolExecutions.delete(callId)
  else activeToolExecutions.set(callId, String(data.name ?? ""))
}

function activeExecutionToolName() {
  let name = ""
  for (const value of activeToolExecutions.values()) {
    if (value !== "") name = value
  }
  return name
}

let partialHold = { hold: () => {}, release: () => true }

let syncPartial = () => {}

let syncThinking = () => {}

let discardThinking = () => {}

let updateHead = () => {}

let updateComposer = () => {}

let applyTurn = () => {}

let refreshInbox = () => {}

let clearPartial = () => {}

let schedulePoll = () => {}

let setConnected = () => {}

let syncRunPanel = () => {}

let openPreview = () => {}

let applySpeed = () => {}

let applyToolStream = () => {}

let applyToolExecution = () => {}

let sealToolStreams = () => {}

let freezePartial = () => false

let completePartial = () => false

let applyReadingPosition = () => {}

let applyReadingSnapshot = () => {}

let onStreamLive = () => {}

let refreshFocus = null

let refreshCounts = null


function resetSpeed() {
  if (typeof applySpeed === "function") applySpeed({ tps: 0, reset: true })
}

let streamClient = null

const STREAM_SAFETY_MS = 15_000
const FOCUS_REFRESH_DEBOUNCE_MS = 600
let focusRefreshPending = false
let focusRefreshTimer = null
let focusRefreshHost = null

function runFocusPoll() {
  if (typeof refreshFocus === "function") {
    void refreshFocus()
    if (typeof refreshCounts === "function") void refreshCounts()
    return
  }
  schedulePoll(POLL_CATCHUP_MS, true)
}

function cancelFocusRefresh() {
  if (!focusRefreshPending) return
  const host = focusRefreshHost
  const timer = focusRefreshTimer
  focusRefreshPending = false
  focusRefreshTimer = null
  focusRefreshHost = null
  if (host && typeof host.clearTimeout === "function" && timer !== null) {
    try {
      host.clearTimeout(timer)
    } catch {}
  }
}

function scheduleFocusRefresh() {
  if (focusRefreshPending) return
  const host =
    typeof window !== "undefined" && typeof window.setTimeout === "function"
      ? window
      : typeof setTimeout === "function"
        ? { setTimeout, clearTimeout }
        : null
  if (host === null) {
    runFocusPoll()
    return
  }
  focusRefreshPending = true
  focusRefreshHost = host
  focusRefreshTimer = host.setTimeout(() => {
    focusRefreshPending = false
    focusRefreshTimer = null
    focusRefreshHost = null
    runFocusPoll()
  }, FOCUS_REFRESH_DEBOUNCE_MS)
}

function streamLive() {
  return state.streamLive === true
}

function applyStreamDelta(data) {
  if (!data || typeof data !== "object") return
  const base = state.turn && typeof state.turn === "object" ? state.turn : {}
  const deltaRev = typeof data.rev === "number" && Number.isFinite(data.rev) ? data.rev : null
  const baseRev = typeof base.rev === "number" && Number.isFinite(base.rev) ? base.rev : null
  if (deltaRev !== null && baseRev !== null && deltaRev < baseRev) return
  const nextRev = deltaRev === null ? {} : { rev: deltaRev }
  if (data.kind === "tool") {
    if (typeof completePartial === "function") completePartial()
    if (typeof applyToolStream === "function") applyToolStream(data)
    const tool = data.tool && typeof data.tool === "object" ? data.tool : null
    const name = tool && typeof tool.name === "string" ? tool.name : ""
    const running = activeExecutionToolName()
    const shown = running !== "" ? running : name
    if (!(tool && tool.cancelled === true)) {
      state.turn = { ...base, ...nextRev, running: true, phase: "tool", ...(shown ? { tool: shown } : {}) }
    }
    syncRunPanel()
    updateHead()
    updateComposer()
    return
  }
  if (typeof data.text !== "string") return
  const reset = data.reset === true
  const stepReset = reset && data.resetReason !== "retry"
  if (reset && data.resetReason !== "step") discardThinking()
  const cleared = reset ? { partial: "", thinking: "" } : {}
  if (reset) {
    if (typeof sealToolStreams === "function") sealToolStreams()
    if (stepReset && typeof freezePartial === "function") freezePartial()
  }
  const kind = data.kind === "thinking" ? "thinking" : "assistant"
  const nextPhase = data.text === "" ? "" : deltaPhaseOf(kind, base.phase)
  if (kind === "thinking") {
    const prior = reset ? "" : typeof base.thinking === "string" ? base.thinking : ""
    state.turn = { ...base, ...cleared, ...nextRev, running: true, thinking: prior + data.text, ...(nextPhase === "" ? {} : { phase: nextPhase }) }
  } else {
    const prior = reset ? "" : typeof base.partial === "string" ? base.partial : ""
    state.turn = { ...base, ...cleared, ...nextRev, running: true, partial: prior + data.text, ...(nextPhase === "" ? {} : { phase: nextPhase }) }
    if (reset && data.text === "") {
      if (!stepReset) partialHold.hold()
    } else if (data.text !== "" && !partialHold.release(base.startedAt ?? "")) clearPartial(true)
  }
  if (nextPhase !== "") syncRunPanel()
  else {
    syncPartial()
    syncThinking()
  }
  updateHead()
  updateComposer()
}

function deltaPhaseOf(kind, current) {
  const phase = typeof current === "string" ? current : ""
  if (kind === "thinking") return phase === "" || phase === "waiting" || phase === "retrying" ? "thinking" : ""
  return phase === "" || phase === "waiting" || phase === "retrying" || phase === "thinking" ? "writing" : ""
}

function applyStreamTurn(data) {
  const turn = data && typeof data.turn === "object" && data.turn ? data.turn : null
  if (!turn) return
  const wasRunning = Boolean(state.turn && state.turn.running)
  applyTurn(turn)
  if (wasRunning && !(state.turn && state.turn.running) && state.partialEl) partialHold.hold()
  syncRunPanel()
  updateHead()
  updateComposer()
  if (wasRunning && !(state.turn && state.turn.running)) void refreshInbox()
}

function streamPayload(frame) {
  const parsed = frame ? frame.data : null
  if (!parsed || typeof parsed !== "object") return parsed
  if (parsed.topic !== frame.topic) return parsed
  return Object.prototype.hasOwnProperty.call(parsed, "data") ? parsed.data : parsed
}

function applyStreamFrame(frame) {
  if (!frame || typeof frame.topic !== "string") return
  if (!STREAM_TOPICS.includes(frame.topic)) return
  const payload = streamPayload(frame)
  if (frame.topic === "turn.delta") {
    applyStreamDelta(payload)
    return
  }
  if (frame.topic === "turn.state") {
    const wasRunning = Boolean(state.turn && state.turn.running)
    applyStreamTurn(payload)
    if (wasRunning && !(state.turn && state.turn.running)) schedulePoll(POLL_CATCHUP_MS, true)
    return
  }
  if (frame.topic === "focus.update") {
    scheduleFocusRefresh()
    return
  }
  if (frame.topic === "inbox.update") {
    void refreshInbox()
    return
  }
  if (frame.topic === "tool.execution") {
    noteToolExecutionFrame(payload)
    if (typeof applyToolExecution === "function") applyToolExecution(payload)
    return
  }
  if (frame.topic === "preview.show") {
    const file = payload && typeof payload.path === "string" ? payload.path : ""
    if (file !== "") openPreview(file, null)
    return
  }
  if (frame.topic === "speed.update") {
    if (typeof applySpeed === "function") applySpeed(payload)
    return
  }
  if (frame.topic === "reading.position" || frame.topic === "reading.owner") {
    applyReadingPosition(payload)
    return
  }
  if (frame.topic === "snapshot") {
    const speed = payload && typeof payload === "object" && typeof payload.speed === "number" ? payload.speed : 0
    if (typeof applySpeed === "function") applySpeed({ tps: speed })
    if (payload && typeof payload === "object") applyReadingSnapshot(payload.readingPosition)
    const snapshotNow = payload && typeof payload.now === "string" ? payload.now : undefined
    const streams = payload && Array.isArray(payload.toolStreams) ? payload.toolStreams : []
    for (const item of streams) {
      if (typeof applyToolStream === "function") applyToolStream({ tool: { ...item, resumed: true, ...(snapshotNow ? { serverNow: snapshotNow } : {}) } })
    }
    const executions = payload && Array.isArray(payload.toolExecutions) ? payload.toolExecutions : []
    activeToolExecutions.clear()
    for (const item of executions) {
      const event = { phase: "start", ...item, ...(snapshotNow ? { serverNow: snapshotNow } : {}) }
      noteToolExecutionFrame(event)
      if (typeof applyToolExecution === "function") applyToolExecution(event)
    }
    return
  }
  schedulePoll(POLL_CATCHUP_MS, true)
}

function setStreamLive(live) {
  const next = live === true
  const changed = streamLive() !== next
  state.streamLive = next
  if (!changed) return
  resetSpeed()
  setConnected(next || state.errors === 0, next)
  if (next) {
    try {
      onStreamLive()
    } catch {}
    schedulePoll(POLL_CATCHUP_MS, true)
  } else schedulePoll(POLL_RUNNING_MS)
}

let streamTried = false

function startStream() {
  if (streamClient) return streamClient
  if (streamTried) return null
  streamTried = true
  if (typeof window === "undefined" || typeof window.EventSource !== "function") {
    state.streamLive = false
    setConnected(state.errors === 0, false)
    return null
  }
  streamClient = new StreamClient({ onFrame: applyStreamFrame, onState: setStreamLive })
  resetSpeed()
  streamClient.open()
  setConnected(state.errors === 0, false)
  document.addEventListener("visibilitychange", syncStreamVisibility)
  return streamClient
}

function stopStream() {
  if (streamClient) streamClient.close()
  streamClient = null
  state.streamLive = false
  resetSpeed()
  cancelFocusRefresh()
}

function syncStreamVisibility() {
  if (!streamClient) return
  if (document.visibilityState === "hidden") {
    resetSpeed()
    streamClient.suspend()
    return
  }
  resetSpeed()
  streamClient.resume()
  schedulePoll(POLL_CATCHUP_MS, true)
}

export { STREAM_SAFETY_MS, streamLive, startStream, stopStream }

export function wireStream(deps) {
  cancelFocusRefresh()
  let nextFocusRefresh = null
  let nextRefreshCounts = null
  ;({ state, setConnected, syncRunPanel, openPreview, partialHold, syncPartial, syncThinking, discardThinking, updateHead, updateComposer, applyTurn, refreshInbox, clearPartial, schedulePoll, applySpeed, applyToolStream = () => {}, applyToolExecution = () => {}, completePartial = () => false, sealToolStreams = () => {}, freezePartial = () => false, applyReadingPosition = () => {}, applyReadingSnapshot = () => {}, onStreamLive = () => {}, refreshFocus: nextFocusRefresh = null, refreshCounts: nextRefreshCounts = null } = deps)
  refreshFocus = typeof nextFocusRefresh === "function" ? nextFocusRefresh : null
  refreshCounts = typeof nextRefreshCounts === "function" ? nextRefreshCounts : null
}
