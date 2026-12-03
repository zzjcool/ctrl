import { AGENT_SNAPSHOT_MS, AUTONOMY_API, DEV_MODE_API, JOBS_API, MEMORIES_API, MEMORY_LIMIT, POLL_CATCHUP_MS, POLL_IDLE_MS, POLL_RUNNING_MS, PROPOSALS_API, QUESTIONS_API } from "./constants.js"
import { api, messageOf, request, setConnected, toast } from "./api.js"
import { applyJobs } from "./jobs.js"
import { refreshFocus } from "./focus.js"
import { syncRunPanel } from "./pending.js"
import { renderDream } from "./workers.js"
import { revealFlush } from "./reveal.js"
import { scheduleStickToBottom } from "./scroll.js"
import { state } from "./store.js"
import { numberOf } from "./time-format.js"
import { oneLine } from "./web-utils.js"

let renderQuestions = () => {}
let readQuestions = () => null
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
let applyProposals = () => {}
let noteProposalsFailure = () => {}
let flushQueue = () => {}
let refreshHead = () => {}
let updateHead = () => {}
let updateEmpty = () => {}
let updateLoadEarlier = () => {}
let updateComposer = () => {}
let schedulePoll = () => {}

let questionsPending = false

export async function refreshQuestions() {
  if (state.questionsBusy) {
    questionsPending = true
    return false
  }
  state.questionsBusy = true
  try {
    const items = readQuestions(await request(QUESTIONS_API))
    if (!items) return false
    state.questions = items
    state.questionsLoaded = true
    state.questionsError = false
    renderQuestions()
    return true
  } catch {
    state.questionsError = true
    renderQuestions()
    return false
  } finally {
    state.questionsBusy = false
    if (questionsPending) {
      questionsPending = false
      void refreshQuestions()
    }
  }
}

export function refreshPanel(force) {
  void refreshFocus()
  void refreshCounts()
  void refreshQuestions()
  if (!force && agentSnapshotAge() < AGENT_SNAPSHOT_MS) return
  noteAgentSnapshot()
  void (async () => {
    try {
      applyAgent(await api(""))
      renderDream()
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
    const supersededBy = entry.supersededBy ?? entry.superseded_by ?? entry.superseded ?? null
    memories.push({
      id,
      text: text.trim(),
      kind: typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : "note",
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : String(entry.created_at ?? ""),
      importance: numberOf(entry.importance),
      superseded: Boolean(supersededBy),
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
  const params = new URLSearchParams()
  const query = oneLine(state.drawerQuery)
  if (query) params.set("query", query)
  params.set("limit", String(MEMORY_LIMIT))
  if (state.drawerAll) params.set("all", "1")
  try {
    const memories = readMemories(await request(`${MEMORIES_API}?${params}`))
    if (!memories) throw new Error("返回里没有 memories")
    state.memories = memories
    state.memoriesLoaded = true
    state.memoriesError = ""
    renderMemories()
    return true
  } catch (error) {
    state.memoriesError = messageOf(error)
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

let surfacedTurnError = ""

export async function pollOnce() {
  if (polling) return
  if (state.auth.locked) return
  polling = true
  const since = state.since
  const wasRunning = Boolean(state.turn && state.turn.running)
  let next = POLL_IDLE_MS
  try {
    const [data, jobsData, proposalsData, devModeData, autonomyData] = await Promise.all([
      api(`/events?since=${since}&view=conversation`),
      request(JOBS_API).catch(() => null),
      request(PROPOSALS_API).catch(() => null),
      request(DEV_MODE_API).catch(() => null),
      request(AUTONOMY_API).catch(() => null),
    ])
    state.errors = 0
    setConnected(true)
    startStream()

    if (data && data.turn !== undefined) applyTurn(data.turn)
    const events = Array.isArray(data && data.events) ? data.events : []
    if (events.length) {
      appendEvents(events, { arrive: true })
      trimTimeline()
      if (state.stickToBottom) scheduleStickToBottom()
    }
    releasePartialHold()
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total, state.since)

    applyJobs(jobsData)

    applyDevMode(devModeData)

    applyAutonomy(autonomyData)

    if (proposalsData) applyProposals(proposalsData)
    else noteProposalsFailure()

    refreshPanel()

    const running = Boolean(state.turn && state.turn.running)
    const turnError = state.turn && typeof state.turn.error === "string" ? state.turn.error : ""
    if (turnError && turnError !== surfacedTurnError) {
      surfacedTurnError = turnError
      toast(`这一轮出错：${turnError}`)
    }
    const busy = running || state.workerCount > 0
    next = events.length >= 200 ? POLL_CATCHUP_MS : busy ? POLL_RUNNING_MS : POLL_IDLE_MS
    if (wasRunning && !running) {
      revealFlush()
      flushQueue()
      void refreshHead()
    }

    updateHead()
    updateEmpty()
    updateLoadEarlier()
    syncRunPanel()
    updateComposer()
  } catch {
    state.errors += 1
    setConnected(false)
    next = Math.min(1000 * state.errors, 6000)
  } finally {
    polling = false
    schedulePoll(next)
  }
}

export function wirePolling(deps) {
  ({
    renderQuestions,
    readQuestions,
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
    applyProposals,
    noteProposalsFailure,
    flushQueue,
    refreshHead,
    updateHead,
    updateEmpty,
    updateLoadEarlier,
    updateComposer,
    schedulePoll,
  } = deps)
}
