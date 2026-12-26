import { t } from "./i18n.js"
import { AGENT_SNAPSHOT_MS, AUTONOMY_API, DEV_MODE_API, JOBS_API, MEMORIES_API, MEMORY_LIMIT, POLL_CATCHUP_MS, POLL_IDLE_MS, POLL_RUNNING_MS, POLL_STUCK_MS, VERSION_API, VERSION_POLL_MS } from "./constants.js"
import { api, messageOf, request, setConnected, toast } from "./api.js"
import { applyVersion } from "./build-notice.js"
import { applyJobs, noteJobsFailure } from "./jobs.js"
import { refreshFocus } from "./focus.js"
import { syncRunPanel } from "./pending.js"
import { revealFlush } from "./reveal.js"
import { scheduleStickToBottom } from "./scroll.js"
import { state } from "./store.js"
import { numberOf } from "./time-format.js"
import { oneLine } from "./web-utils.js"

let refreshCounts = () => {}
let agentSnapshotAge = () => Number.POSITIVE_INFINITY
let noteAgentSnapshot = () => {}
let applyAgent = () => {}
let renderMemories = () => {}
let startStream = () => null
let applyTurn = () => {}
let appendEvents = () => {}
let trimTimeline = () => {}
let releasePartialHold = () => {}
let applyDevMode = () => {}
let applyAutonomy = () => {}
let refreshInbox = () => {}
let refreshHead = () => {}
let updateHead = () => {}
let updateEmpty = () => {}
let updateComposer = () => {}
let schedulePoll = () => {}

export function refreshPanel(force) {
  void refreshFocus({ answered: false })
  void refreshCounts()
  void refreshInbox()
  if (!force && agentSnapshotAge() < AGENT_SNAPSHOT_MS) return
  noteAgentSnapshot()
  void (async () => {
    try {
      applyAgent(await api(""))
      updateHead()
      updateEmpty()
      updateComposer()
      syncRunPanel()
    } catch {
    }
  })()
}

let memoriesBusy = false

let memoriesPending = false

function readMemories(data) {
  const list = data && Array.isArray(data.memories) ? data.memories : null
  if (!list) return null
  const memories = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const text = typeof entry.text === "string" ? entry.text : ""
    if (!id || !text.trim()) continue
    const pointer = entry.pointer === true || entry.kind === "pointer"
    const refs = Array.isArray(entry.refs)
      ? entry.refs.filter((ref) => typeof ref === "number" && Number.isInteger(ref) && ref >= 0)
      : undefined
    const tags = Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string") : []
    memories.push({
      id,
      text: text.trim(),
      kind: typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : "note",
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : String(entry.created_at ?? ""),
      importance: numberOf(entry.importance),
      state: typeof entry.state === "string" && entry.state.trim() !== "" ? entry.state.trim() : "raw",
      pinned: entry.pinned === true,
      intoId: typeof entry.intoId === "string" && entry.intoId.trim() !== "" ? entry.intoId.trim() : undefined,
      reason:
        entry.reason !== null && typeof entry.reason === "object" && !Array.isArray(entry.reason) ? entry.reason : undefined,
      ...(typeof entry.note === "string" ? { note: entry.note } : {}),
      ...(refs === undefined ? {} : { refs }),
      tags,
      pointer,
    })
  }
  return memories
}

export async function refreshMemories() {
  if (memoriesBusy) {
    memoriesPending = true
    return false
  }
  memoriesBusy = true
  state.memoriesLoading = true
  renderMemories()
  const params = new URLSearchParams()
  const query = oneLine(state.drawerQuery)
  if (query) params.set("query", query)
  params.set("limit", String(MEMORY_LIMIT))
  if (state.drawerAll) params.set("all", "1")
  if (state.memoryState) params.set("state", state.memoryState)
  try {
    const memories = readMemories(await request(`${MEMORIES_API}?${params}`))
    if (!memories) throw new Error(t("polling.invalid-response-format"))
    state.memories = memories
    state.memoriesLoaded = true
    state.memoriesLoading = false
    state.memoriesError = ""
    renderMemories()
    return true
  } catch (error) {
    state.memoriesLoading = false
    state.memoriesError = t("polling.failed-to-load-memory-list-0", [messageOf(error)])
    renderMemories()
    return false
  } finally {
    memoriesBusy = false
    if (memoriesPending) {
      memoriesPending = false
      void refreshMemories()
    }
  }
}

let polling = false
let pollCycle = 0
let pollingSince = 0

let surfacedTurnError = ""

let versionCheckedAt = 0

const PARTIAL_SETTLE_GRACE_MS = 15_000

let partialSettleSince = 0

let partialSettlePolls = 0

function turnAborted(turn) {
  return Boolean(turn && (turn.aborted === true || typeof turn.error === "string"))
}

function awaitingDurableMessage() {
  const turn = state.turn && typeof state.turn === "object" ? state.turn : null
  if (turn && turn.running === true) return false
  if (turnAborted(turn)) return false
  return Boolean(state.partialEl)
}

function settlePendingNow() {
  const pending = awaitingDurableMessage()
  if (!pending) {
    partialSettleSince = 0
    partialSettlePolls = 0
    return false
  }
  const now = Date.now()
  if (partialSettleSince === 0) partialSettleSince = now
  if (now - partialSettleSince < PARTIAL_SETTLE_GRACE_MS) return true
  partialSettleSince = 0
  partialSettlePolls = 0
  return false
}

function pollStep(events, running, settlePending) {
  if (events.length >= 200) return { next: POLL_CATCHUP_MS, urgent: false }
  if (settlePending) {
    partialSettlePolls += 1
    const next = partialSettlePolls <= 2 ? POLL_CATCHUP_MS : partialSettlePolls <= 6 ? 120 : partialSettlePolls <= 12 ? 250 : 500
    return { next, urgent: true }
  }
  return { next: running || state.workerCount > 0 ? POLL_RUNNING_MS : POLL_IDLE_MS, urgent: false }
}

export async function pollOnce() {
  if (polling && Date.now() - pollingSince < POLL_STUCK_MS) {
    schedulePoll(state.turn && state.turn.running ? POLL_RUNNING_MS : POLL_IDLE_MS)
    return
  }
  if (state.auth.locked) return
  polling = true
  const cycle = ++pollCycle
  pollingSince = Date.now()
  startStream()
  const since = state.since
  const wasRunning = Boolean(state.turn && state.turn.running)
  let next = POLL_IDLE_MS
  let settleUrgent = false
  try {
    const now = Date.now()
    const checkVersion = now - versionCheckedAt >= VERSION_POLL_MS
    if (checkVersion) versionCheckedAt = now
    const [data, jobsData, devModeData, autonomyData, versionData] = await Promise.all([
      api(`/events?since=${since}&view=conversation`),
      request(JOBS_API).catch(() => null),
      request(DEV_MODE_API).catch(() => null),
      request(AUTONOMY_API).catch(() => null),
      checkVersion ? request(VERSION_API).catch(() => null) : Promise.resolve(null),
    ])
    state.errors = 0
    setConnected(true)

    if (data && data.turn !== undefined) applyTurn(data.turn)
    const events = Array.isArray(data && data.events) ? data.events : []
    if (events.length) {
      appendEvents(events, { arrive: true })
      trimTimeline()
      if (state.stickToBottom) scheduleStickToBottom()
    }
    const settlePending = settlePendingNow()
    if (!(state.turn && state.turn.running) && !settlePending) releasePartialHold()
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total, state.since)

    if (!applyJobs(jobsData)) noteJobsFailure()

    applyDevMode(devModeData)

    applyAutonomy(autonomyData)

    if (versionData) applyVersion(versionData)

    refreshPanel()

    const running = Boolean(state.turn && state.turn.running)
    const turnError = state.turn && typeof state.turn.error === "string" ? state.turn.error : ""
    if (turnError && turnError !== surfacedTurnError) {
      surfacedTurnError = turnError
      toast(t("polling.this-turn-failed-0", [turnError]))
    }
    const step = pollStep(events, running, settlePending)
    next = step.next
    settleUrgent = step.urgent
    if (wasRunning && !running) {
      revealFlush()
      void refreshInbox()
      void refreshHead()
    }

    updateHead()
    updateEmpty()
    syncRunPanel()
    updateComposer()
  } catch (error) {
    if (pollCycle === cycle) {
      state.errors += 1
      setConnected(false, undefined, error)
      next = Math.min(1000 * 2 ** Math.min(Math.max(state.errors - 1, 0), 3), 8000)
    }
  } finally {
    if (pollCycle === cycle) polling = false, pollingSince = 0, schedulePoll(next, settleUrgent)
  }
}

export function wirePolling(deps) {
  ({
    refreshCounts,
    agentSnapshotAge,
    noteAgentSnapshot,
    applyAgent,
    renderMemories,
    startStream,
    applyTurn,
    appendEvents,
    trimTimeline,
    releasePartialHold,
    applyDevMode,
    applyAutonomy,
    refreshInbox,
    refreshHead,
    updateHead,
    updateEmpty,
    updateComposer,
    schedulePoll,
  } = deps)
}
