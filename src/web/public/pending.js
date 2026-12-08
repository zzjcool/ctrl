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

function pendingElapsedOf(turn, now) {
  const stamp = turn && typeof turn.startedAt === "string" ? turn.startedAt : ""
  const started = stamp === "" ? Number.NaN : Date.parse(stamp)
  if (!Number.isFinite(started)) return ""
  const seconds = Math.max(0, Math.floor((now - started) / 1000))
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return `${seconds}s`
  const rest = String(seconds % 60).padStart(2, "0")
  const hours = Math.floor(minutes / 60)
  if (hours < 1) return `${minutes}:${rest}`
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${rest}`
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
    return
  }
  const elapsed = pendingElapsedOf(state.turn, Date.now())
  els.statusClock.hidden = elapsed === ""
  if (els.timer.textContent !== elapsed) els.timer.textContent = elapsed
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

function syncRunPanel() {
  const running = Boolean(state.turn && state.turn.running)
  if (!running) {
    stopPendingTicker()
    els.runPanel.hidden = true
    delete els.runPanel.dataset.phase
    delete els.runPanel.dataset.tool
    els.statusClock.hidden = true
    if (els.statusTitle.textContent !== "") els.statusTitle.textContent = ""
    if (els.timer.textContent !== "") els.timer.textContent = ""
    if (els.statusRate.textContent !== "") els.statusRate.textContent = ""
    els.statusRate.hidden = true
    syncPartial()
    syncThinking()
    return
  }
  const turn = state.turn
  const phase = turnPhaseOf(turn)
  const tool = typeof turn.tool === "string" ? turn.tool.trim() : ""
  els.runPanel.hidden = false
  if (els.runPanel.dataset.phase !== phase) els.runPanel.dataset.phase = phase
  if (tool === "") delete els.runPanel.dataset.tool
  else if (els.runPanel.dataset.tool !== tool) els.runPanel.dataset.tool = tool
  const label = pendingLabelOf(phase, tool)
  if (els.statusTitle.textContent !== label) els.statusTitle.textContent = label
  const elapsed = pendingElapsedOf(turn, Date.now())
  els.statusClock.hidden = elapsed === ""
  if (els.timer.textContent !== elapsed) els.timer.textContent = elapsed
  const reading = pendingRateOf(turn)
  const rate = reading === "" ? "" : `· ${reading}`
  if (els.statusRate.textContent !== rate) els.statusRate.textContent = rate
  els.statusRate.hidden = rate === ""
  syncPendingTicker(true)
  syncPartial()
  syncThinking()
}

export { TURN_PHASES, isTurnUsage, syncRunPanel }

export function wirePending(deps) {
  ({ syncPartial } = deps)
}
