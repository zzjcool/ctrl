import { state, els } from "./store.js"
import { syncThinking } from "./thinking.js"

let syncPartial = () => {}

const TURN_PHASES = {
  waiting: { label: "等模型返回" },
  thinking: { label: "正在思考" },
  writing: { label: "正在写正文" },
  tool: { label: "正在调用工具" },
  compacting: { label: "正在压缩上下文" },
  retrying: { label: "正在重试模型" },
  done: { label: "这一轮已经跑完" },
}

const PENDING_TICK_MS = 1000

const PENDING_RATE_UNIT = "tok/s"

const PENDING_RATE_CEILING = 2000

const PENDING_RATE_UNKNOWN = "—"

const PENDING_RATE_PHASES = ["thinking", "writing"]

let pendingTicker = 0

function turnPhaseOf(turn) {
  const phase = turn && typeof turn.phase === "string" ? turn.phase : ""
  return typeof TURN_PHASES[phase] === "object" ? phase : "waiting"
}

function pendingLabelOf(phase, tool) {
  const entry = TURN_PHASES[phase]
  const name = typeof tool === "string" ? tool.trim() : ""
  if (phase !== "tool" || name === "") return entry.label
  return `正在调用 ${name}`
}

const PENDING_REQUEST_PHASES = ["waiting", "thinking", "writing", "retrying"]

const PENDING_DETAIL_JOINER = " · "

const PENDING_FIRST_TOKEN_WAIT_S = 10

const PENDING_STALE_MS = 15_000

const PENDING_RATE_STALE_MS = 2_500

const PENDING_LOST_ERRORS = 2

const PENDING_STALE_PHASES = ["waiting", "thinking", "writing"]

const PENDING_STALE_TITLE = "等待模型响应"

const PENDING_LOST_TITLE = "连接中断"

const PENDING_LOST_DETAIL = "正在重连…"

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

function pendingRequestElapsedOf(turn, now) {
  const started = elapsedSecondsOf(turn && turn.requestStartedAt, now)
  if (Number.isFinite(started)) return elapsedTextOf(started)
  return pendingElapsedOf(turn, now)
}

function renderPendingClock(turn, now, mute) {
  const turnElapsed = pendingElapsedOf(turn, now)
  const requestElapsed = !mute && PENDING_REQUEST_PHASES.includes(turnPhaseOf(turn)) ? pendingRequestElapsedOf(turn, now) : ""
  const clock = mute ? "" : requestElapsed === "" ? (turnElapsed === "" ? "" : `本轮 ${turnElapsed}`) : requestElapsed
  const turnText = mute ? "" : requestElapsed === "" || turnElapsed === "" || turnElapsed === requestElapsed ? "" : `本轮 ${turnElapsed}`
  els.statusClock.hidden = clock === ""
  if (els.timer.textContent !== clock) els.timer.textContent = clock
  els.turnClock.hidden = turnText === ""
  if (els.turnTimer.textContent !== turnText) els.turnTimer.textContent = turnText
}

function positiveIntegerOf(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0
}

function formatTokens(tokens) {
  if (tokens < 1000) return String(tokens)
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`
  return `${(tokens / 1_000_000).toFixed(1)}m`
}

function pendingDetailOf(turn, now, stale, lost) {
  if (lost) return PENDING_LOST_DETAIL
  const parts = []
  const detail = turn && typeof turn.detail === "string" ? turn.detail.trim() : ""
  if (stale > 0) parts.push(`已 ${stale} 秒无新输出`)
  else if (detail !== "") parts.push(detail)
  else if (turnPhaseOf(turn) === "waiting" && elapsedSecondsOf(turn && turn.requestStartedAt, now) >= PENDING_FIRST_TOKEN_WAIT_S) {
    parts.push("等首 token")
  }
  const step = positiveIntegerOf(turn && turn.step)
  if (step > 0) parts.push(`第 ${step} 步`)
  const contextTokens = positiveIntegerOf(turn && turn.contextTokens)
  if (contextTokens > 0) parts.push(`上下文 ${formatTokens(contextTokens)}`)
  return parts.join(PENDING_DETAIL_JOINER)
}

function renderPendingDetail(turn, now, stale, lost) {
  const text = turn && turn.running ? pendingDetailOf(turn, now, stale, lost) : ""
  if (els.statusDetail.textContent !== text) els.statusDetail.textContent = text
  if (els.statusDetail.title !== text) els.statusDetail.title = text
  els.statusDetail.hidden = text === ""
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
  paintRunPanel(state.turn, Date.now())
}

function syncPendingTicker(running) {
  if (!running) {
    stopPendingTicker()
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
  const label = lost ? PENDING_LOST_TITLE : stale > 0 ? PENDING_STALE_TITLE : pendingLabelOf(phase, tool)
  if (els.statusTitle.textContent !== label) els.statusTitle.textContent = label
  if (els.statusTitle.title !== label) els.statusTitle.title = label
  renderPendingClock(turn, now, lost)
  renderPendingDetail(turn, now, stale, lost)
  const reading = lost || idle > PENDING_RATE_STALE_MS ? "" : pendingRateOf(turn)
  const rate = reading === "" ? "" : `· ${reading}`
  if (els.statusRate.textContent !== rate) els.statusRate.textContent = rate
  els.statusRate.hidden = rate === ""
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
    els.turnClock.hidden = true
    if (els.turnTimer.textContent !== "") els.turnTimer.textContent = ""
    if (els.statusTitle.textContent !== "") els.statusTitle.textContent = ""
    if (els.statusTitle.title !== "") els.statusTitle.title = ""
    if (els.timer.textContent !== "") els.timer.textContent = ""
    if (els.statusRate.textContent !== "") els.statusRate.textContent = ""
    els.statusRate.hidden = true
    if (els.statusDetail.textContent !== "") els.statusDetail.textContent = ""
    if (els.statusDetail.title !== "") els.statusDetail.title = ""
    els.statusDetail.hidden = true
    syncPartial()
    syncThinking()
    return
  }
  paintRunPanel(state.turn, Date.now())
  syncPendingTicker(true)
}

export { TURN_PHASES, isTurnUsage, syncRunPanel }

export function wirePending(deps) {
  ({ syncPartial } = deps)
}
