import { t, onLocaleChange } from "./i18n.js"
import { state, els } from "./store.js"
import { syncThinking } from "./thinking.js"

let syncPartial = () => {}

const TURN_PHASES = {
  waiting: { label: "等模型" },
  thinking: { label: "思考中" },
  writing: { label: "生成中" },
  tool: { label: "调用工具" },
  compacting: { label: "压缩中" },
  retrying: { label: "重试中" },
  done: { label: "已完成" },
}
onLocaleChange(() => { Object.assign(TURN_PHASES.waiting, { label: t("run.waiting-for-model") }); Object.assign(TURN_PHASES.thinking, { label: t("run.thinking") }); Object.assign(TURN_PHASES.writing, { label: t("tools.generating") }); Object.assign(TURN_PHASES.tool, { label: t("run.calling-tool") }); Object.assign(TURN_PHASES.compacting, { label: t("run.compacting") }); Object.assign(TURN_PHASES.retrying, { label: t("run.retrying") }); Object.assign(TURN_PHASES.done, { label: t("tools.done") }) })

let nowSource = () => Date.now()

let pendingTickSource = null

let pendingTickUnsubscribe = null

const PENDING_TICK_MS = 1000

const PENDING_RATE_UNIT = "tok/s"

const PENDING_RATE_CEILING = 2000

const PENDING_RATE_UNKNOWN = "—"

const PENDING_RATE_PHASES = ["thinking", "writing"]

let pendingTicker = 0

let pendingTickTimer = 0

let pendingTickKey = ""

const PENDING_TICK_SLOP_MS = 8

function turnPhaseOf(turn) {
  const phase = turn && typeof turn.phase === "string" ? turn.phase : ""
  return typeof TURN_PHASES[phase] === "object" ? phase : "waiting"
}

function pendingLabelOf(phase, tool) {
  const entry = TURN_PHASES[phase]
  const name = typeof tool === "string" ? tool.trim() : ""
  if (phase !== "tool" || name === "") return entry.label
  return t("run.call-0", [name])
}

const PENDING_DETAIL_JOINER = " · "

const PENDING_FIRST_TOKEN_WAIT_S = 10

const PENDING_STALE_MS = 15_000

const PENDING_RATE_STALE_MS = 2_500

const PENDING_LOST_ERRORS = 2

const PENDING_STALE_PHASES = ["waiting", "thinking", "writing"]

let PENDING_STALE_TITLE = t("run.slow-response")
onLocaleChange(() => { PENDING_STALE_TITLE = t("run.slow-response") })

let PENDING_LOST_TITLE = t("run.connection-lost")
onLocaleChange(() => { PENDING_LOST_TITLE = t("run.connection-lost") })

let PENDING_LOST_DETAIL = t("api.reconnecting")
onLocaleChange(() => { PENDING_LOST_DETAIL = t("api.reconnecting") })

let lastTurnSignal = ""

let lastTurnProgressAt = 0

function elapsedSecondsOf(stamp, now) {
  const parsed = typeof stamp === "string" && stamp !== "" ? Date.parse(stamp) : Number.NaN
  return Number.isFinite(parsed) ? Math.max(0, Math.floor((now - parsed) / 1000)) : Number.NaN
}

function elapsedTextOf(seconds) {
  if (!Number.isFinite(seconds)) return ""
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return `${seconds}s`
  const rest = String(seconds % 60).padStart(2, "0")
  const hours = Math.floor(minutes / 60)
  if (hours < 1) return `${minutes}:${rest}`
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${rest}`
}

function pendingElapsedOf(turn, now) {
  return elapsedTextOf(elapsedSecondsOf(turn && turn.startedAt, now))
}

function renderPendingClock(turn, now, mute) {
  const clock = mute ? "" : pendingElapsedOf(turn, now)
  els.statusClock.hidden = clock === ""
  if (els.timer.textContent !== clock) els.timer.textContent = clock
}

function positiveIntegerOf(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0
}

function formatTokens(tokens) {
  if (tokens < 1000) return String(tokens)
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`
  return `${(tokens / 1_000_000).toFixed(1)}m`
}

function pendingContextOf(turn, lost) {
  if (lost) return ""
  const contextTokens = positiveIntegerOf(turn && turn.contextTokens)
  return contextTokens > 0 ? t("run.context-0", [formatTokens(contextTokens)]) : ""
}

function pendingDetailOf(turn, now, stale, lost) {
  if (lost) return PENDING_LOST_DETAIL
  const parts = []
  const step = positiveIntegerOf(turn && turn.step)
  if (step > 0) parts.push(t("run.step-0", [step]))
  const detail = turn && typeof turn.detail === "string" ? turn.detail.trim() : ""
  if (stale > 0) parts.push(t("run.no-output-for-0-s", [stale]))
  else if (detail !== "") parts.push(detail)
  else if (turnPhaseOf(turn) === "waiting" && elapsedSecondsOf(turn && turn.requestStartedAt, now) >= PENDING_FIRST_TOKEN_WAIT_S) {
    parts.push(t("run.waiting-for-first-token"))
  }
  return parts.join(PENDING_DETAIL_JOINER)
}

function renderPendingDetail(turn, now, stale, lost) {
  const text = turn && turn.running ? pendingDetailOf(turn, now, stale, lost) : ""
  const context = turn && turn.running ? pendingContextOf(turn, lost) : ""
  const full = [text, context].filter((part) => part !== "").join(PENDING_DETAIL_JOINER)
  if (els.statusDetail.textContent !== text) els.statusDetail.textContent = text
  if (els.statusDetail.title !== full) els.statusDetail.title = full
  els.statusDetail.hidden = text === ""
}

function renderPendingContext(turn, lost) {
  const element = els.statusContext
  if (!element) return
  const text = turn && turn.running ? pendingContextOf(turn, lost) : ""
  if (element.textContent !== text) element.textContent = text
  if (element.title !== text) element.title = text
  element.hidden = text === ""
}

function turnSignalOf(turn) {
  const usage = turn && typeof turn.usage === "object" ? turn.usage : null
  const thinking = turn && typeof turn.thinking === "string" ? turn.thinking.length : 0
  const partial = turn && typeof turn.partial === "string" ? turn.partial.length : 0
  const tokens = usage && typeof usage.outputTokens === "number" ? usage.outputTokens : 0
  const generating = usage && typeof usage.generatingMs === "number" ? usage.generatingMs : 0
  return [
    turn && typeof turn.startedAt === "string" ? turn.startedAt : "",
    turn && typeof turn.phase === "string" ? turn.phase : "",
    turn && typeof turn.tool === "string" ? turn.tool : "",
    turn && typeof turn.step === "number" ? turn.step : 0,
    turn && typeof turn.detail === "string" ? turn.detail : "",
    thinking, partial, tokens, generating,
  ].join("|")
}

function noteTurnSignal(turn, now) {
  const key = turnSignalOf(turn)
  if (key !== lastTurnSignal) {
    lastTurnSignal = key
    lastTurnProgressAt = now
  }
  return Math.max(0, now - lastTurnProgressAt)
}

function connectionLost() {
  return typeof state.errors === "number" && state.errors >= PENDING_LOST_ERRORS
}

function pendingStaleSeconds(turn, idle) {
  if (idle < PENDING_STALE_MS) return 0
  if (!PENDING_STALE_PHASES.includes(turnPhaseOf(turn))) return 0
  return Math.floor(idle / 1000)
}

function pendingRateOf(turn) {
  if (!PENDING_RATE_PHASES.includes(turnPhaseOf(turn))) return ""
  const usage = turn && typeof turn.usage === "object" ? turn.usage : null
  if (!usage || !isTurnUsage(usage)) return ""
  const perSecond = Math.round(usage.outputTokens / (usage.generatingMs / 1000))
  if (!Number.isFinite(perSecond) || perSecond > PENDING_RATE_CEILING) return PENDING_RATE_UNKNOWN
  const rate = `${perSecond} ${PENDING_RATE_UNIT}`
  return usage.live === true ? `≈ ${rate}` : rate
}

function isTurnUsage(usage) {
  if (!usage || typeof usage !== "object") return false
  const tokens = usage.outputTokens
  const generatingMs = usage.generatingMs
  const steps = usage.steps
  const live = usage.live === true
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return false
  if (typeof generatingMs !== "number" || !Number.isFinite(generatingMs) || generatingMs <= 0) return false
  if (typeof steps !== "number" || !Number.isFinite(steps) || steps < (live ? 0 : 1)) return false
  return true
}

function stopPendingTicker() {
  if (pendingTickUnsubscribe) {
    pendingTickUnsubscribe()
    pendingTickUnsubscribe = null
  }
  if (pendingTickTimer) {
    if (typeof window.clearTimeout === "function") window.clearTimeout(pendingTickTimer)
    pendingTickTimer = 0
  }
  pendingTickKey = ""
  if (!pendingTicker) return
  window.clearInterval(pendingTicker)
  pendingTicker = 0
}

function tickPendingElapsed() {
  if (!(state.turn && state.turn.running)) {
    stopPendingTicker()
    state.turnStalled = false
    return
  }
  paintRunPanel(state.turn, nowSource())
}

function pendingTickDelay(turn, now) {
  const started = typeof turn.startedAt === "string" && turn.startedAt !== "" ? Date.parse(turn.startedAt) : Number.NaN
  if (!Number.isFinite(started)) return PENDING_TICK_MS
  const elapsed = now - started
  const remainder = ((elapsed % PENDING_TICK_MS) + PENDING_TICK_MS) % PENDING_TICK_MS
  return Math.max(16, PENDING_TICK_MS - remainder + PENDING_TICK_SLOP_MS)
}

function schedulePendingTick() {
  if (pendingTickTimer) return
  if (typeof window.setTimeout !== "function") return
  const turn = state.turn
  if (!(turn && turn.running)) return
  pendingTickTimer = window.setTimeout(() => {
    pendingTickTimer = 0
    tickPendingElapsed()
    if (state.turn && state.turn.running) schedulePendingTick()
  }, pendingTickDelay(turn, nowSource()))
}

function syncPendingTicker(running) {
  if (!running) {
    stopPendingTicker()
    return
  }
  const key = state.turn && typeof state.turn.startedAt === "string" ? state.turn.startedAt : ""
  if (key !== pendingTickKey) {
    if (pendingTickTimer) {
      if (typeof window.clearTimeout === "function") window.clearTimeout(pendingTickTimer)
      pendingTickTimer = 0
    }
    pendingTickKey = key
  }
  if (pendingTickSource && !pendingTickUnsubscribe) pendingTickUnsubscribe = pendingTickSource.subscribe(tickPendingElapsed, { fast: false })
  if (typeof window.setTimeout === "function") {
    schedulePendingTick()
    return
  }
  if (pendingTicker) return
  if (typeof window.setInterval !== "function") return
  pendingTicker = window.setInterval(tickPendingElapsed, PENDING_TICK_MS)
}

function paintRunPanel(turn, now) {
  const phase = turnPhaseOf(turn)
  const tool = typeof turn.tool === "string" ? turn.tool.trim() : ""
  els.runPanel.hidden = false
  if (els.runPanel.dataset.phase !== phase) els.runPanel.dataset.phase = phase
  if (tool === "") delete els.runPanel.dataset.tool
  else if (els.runPanel.dataset.tool !== tool) els.runPanel.dataset.tool = tool
  const idle = noteTurnSignal(turn, now)
  const lost = connectionLost()
  const stale = lost ? 0 : pendingStaleSeconds(turn, idle)
  state.turnStalled = lost || stale > 0
  const label = state.aborting === true ? t("run.stopping") : lost ? PENDING_LOST_TITLE : stale > 0 ? PENDING_STALE_TITLE : pendingLabelOf(phase, tool)
  if (els.statusTitle.textContent !== label) els.statusTitle.textContent = label
  if (els.statusTitle.title !== label) els.statusTitle.title = label
  renderPendingClock(turn, now, lost)
  renderPendingDetail(turn, now, stale, lost)
  renderPendingContext(turn, lost)
  const reading = lost || idle > PENDING_RATE_STALE_MS ? "" : pendingRateOf(turn)
  if (els.statusRate.textContent !== reading) els.statusRate.textContent = reading
  els.statusRate.hidden = reading === ""
  syncPartial()
  syncThinking()
}

function syncRunPanel() {
  const running = Boolean(state.turn && state.turn.running)
  if (!running) {
    stopPendingTicker()
    lastTurnSignal = ""
    lastTurnProgressAt = 0
    state.turnStalled = false
    els.runPanel.hidden = true
    delete els.runPanel.dataset.phase
    delete els.runPanel.dataset.tool
    els.statusClock.hidden = true
    if (els.statusTitle.textContent !== "") els.statusTitle.textContent = ""
    if (els.statusTitle.title !== "") els.statusTitle.title = ""
    if (els.timer.textContent !== "") els.timer.textContent = ""
    if (els.statusRate.textContent !== "") els.statusRate.textContent = ""
    els.statusRate.hidden = true
    if (els.statusDetail.textContent !== "") els.statusDetail.textContent = ""
    if (els.statusDetail.title !== "") els.statusDetail.title = ""
    els.statusDetail.hidden = true
    if (els.statusContext && els.statusContext.textContent !== "") els.statusContext.textContent = ""
    if (els.statusContext && els.statusContext.title !== "") els.statusContext.title = ""
    if (els.statusContext) els.statusContext.hidden = true
    syncPartial()
    syncThinking()
    return
  }
  paintRunPanel(state.turn, nowSource())
  syncPendingTicker(true)
}

export { TURN_PHASES, isTurnUsage, syncRunPanel }

export function wirePending(deps) {
  ({ syncPartial } = deps)
  if (deps && typeof deps.now === "function") nowSource = deps.now
  if (deps && deps.ticker && typeof deps.ticker.subscribe === "function") pendingTickSource = deps.ticker
}
