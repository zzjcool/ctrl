import { state } from "./store.js"
import { toDate, numberOf } from "./time-format.js"
import { syncedNow } from "./time-sync.js"

function parseTimeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value !== "") {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function elapsedSince(startedAt, serverNow) {
  const startMs = parseTimeMs(startedAt)
  if (startMs === null) return 0
  const nowMs = parseTimeMs(serverNow)
  return Math.max(0, (nowMs === null ? syncedNow() : nowMs) - startMs)
}

function startCardTimer(card, initialElapsed = 0) {
  if (!card || card.timerStarted) return
  const offset = numberOf(initialElapsed) ?? 0
  card.timerStarted = true
  card.live = true
  card.startedWall = syncedNow() - Math.max(0, offset)
  card.duration.start(Math.max(0, offset))
}

function restartCardTimer(card, initialElapsed = 0) {
  if (!card || !card.duration) return
  const offset = numberOf(initialElapsed) ?? 0
  card.timerStarted = true
  card.live = true
  card.startedWall = syncedNow() - Math.max(0, offset)
  card.duration.start(Math.max(0, offset))
}

function finalToolDurationMs(card, data, ts) {
  for (const value of [data?.durationMs, data?.elapsedMs]) {
    const ms = numberOf(value)
    if (ms !== null && ms >= 0) return ms
  }
  const endedAt = parseTimeMs(data?.endedAt) ?? toDate(ts)?.getTime() ?? null
  const startedAt = parseTimeMs(data?.startedAt)
  if (startedAt !== null && endedAt !== null && endedAt >= startedAt) return endedAt - startedAt
  if (card && card.execStartedAt !== null && endedAt !== null && endedAt >= card.execStartedAt) return endedAt - card.execStartedAt
  if (card && card.callTs !== null && endedAt !== null && endedAt >= card.callTs) return endedAt - card.callTs
  return null
}

function executionMap() {
  if (!(state.toolExecutions instanceof Map)) state.toolExecutions = new Map()
  return state.toolExecutions
}

function rememberToolExecution(info) {
  if (!info || typeof info !== "object") return
  const callId = String(info.callId ?? "")
  if (callId === "") return
  executionMap().set(callId, info)
}

function finishToolExecution(data) {
  const callId = String(data?.callId ?? "")
  if (callId === "") return
  const map = executionMap()
  const previous = map.get(callId)
  if (!previous) return
  map.set(callId, { ...previous, endedAt: data.endedAt, durationMs: data.durationMs })
}

function settleToolExecution(data) {
  finishToolExecution(data)
  const callId = String(data?.callId ?? "")
  if (callId === "") return
  const card = state.tools instanceof Map ? state.tools.get(callId) : null
  if (!card || card.kind !== "tool" || card.phase !== "execute" || !card.duration) return
  const endedAt = parseTimeMs(data?.endedAt)
  const startedAt = card.execStartedAt ?? parseTimeMs(data?.startedAt)
  let ms = numberOf(data?.durationMs)
  if (ms === null && startedAt !== null && endedAt !== null && endedAt >= startedAt) ms = endedAt - startedAt
  if (ms === null || ms < 0) return
  card.timerStarted = false
  card.duration.finish(ms, { animate: false })
}

function runningToolName() {
  const map = executionMap()
  let name = ""
  for (const info of map.values()) {
    if (!info || info.endedAt !== undefined) continue
    if (typeof info.name === "string" && info.name !== "") name = info.name
  }
  return name
}

function pendingToolExecution(callId) {
  if (!callId) return null
  return executionMap().get(String(callId)) ?? null
}

function forgetToolExecution(callId) {
  if (!callId) return
  executionMap().delete(String(callId))
}

function applyExecution(card, info) {
  if (!card || !card.duration || !info) return false
  if (card.phase === "done" || card.resultTs !== null) return false
  const startedMs = parseTimeMs(info.startedAt)
  const offset = elapsedSince(info.startedAt, info.serverNow)
  if (card.phase === "execute" && startedMs !== null && card.execStartedAt === startedMs) {
    const shown = numberOf(card.duration.value)
    if (shown !== null && Math.abs(offset - shown) > 1000) restartCardTimer(card, offset)
    return true
  }
  if (card.startedWall !== null) card.prepMs = Math.max(0, syncedNow() - card.startedWall)
  card.phase = "execute"
  card.execStartedAt = startedMs
  card.historical = false
  restartCardTimer(card, offset)
  return true
}

export {
  parseTimeMs,
  elapsedSince,
  startCardTimer,
  restartCardTimer,
  finalToolDurationMs,
  rememberToolExecution,
  finishToolExecution,
  settleToolExecution,
  runningToolName,
  pendingToolExecution,
  forgetToolExecution,
  applyExecution,
}
