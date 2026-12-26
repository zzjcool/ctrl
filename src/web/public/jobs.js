import { JOBS_API } from "./constants.js"
import { state } from "./store.js"
import { numberOf, toDate } from "./time-format.js"
import { syncedNow } from "./time-sync.js"
import { request } from "./api.js"
import { applyJobToCard } from "./cards.js"

let updateHead = () => {}
let scheduleStickToBottom = () => {}
let renderFocusCards = () => {}

function badgeText(jobState, code) {
  if (jobState === "running") return "running"
  if (jobState === "lost") return "lost"
  if (jobState === "exited" || jobState === "failed") {
    return code === null ? jobState : `${jobState} ${code}`
  }
  return jobState || "—"
}

function readJobs(data) {
  const list = data && Array.isArray(data.jobs) ? data.jobs : null
  if (!list) return null
  const jobs = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (!id) continue
    const startedAt = typeof item.startedAt === "string" ? item.startedAt : ""
    const focusId = typeof item.focusId === "string" ? item.focusId.trim() : ""
    const elapsedMs = numberOf(item.elapsedMs)
    const started = startedAt ? toDate(startedAt) : null
    jobs.push({
      id,
      state: typeof item.state === "string" ? item.state : "",
      task: typeof item.task === "string" ? item.task : "",
      focusId: focusId === "" ? null : focusId,
      startedAt,
      elapsedMs,
      elapsedDrift: started && elapsedMs !== null ? (typeof syncedNow === "function" ? syncedNow() : Date.now()) - started.getTime() - elapsedMs : null,
      code: numberOf(item.code),
      model: typeof item.model === "string" ? item.model : "",
      role: typeof item.role === "string" ? item.role : "",
      branch: typeof item.branch === "string" ? item.branch : "",
      tokens: numberOf(item.tokens),

      output: typeof item.output === "string" ? item.output : "",
      lastLine: typeof item.lastLine === "string" ? item.lastLine : "",
    })
  }
  return jobs
}

function workerCardSignature(jobs, focusActors) {
  const workers = jobs.map((job) => [job.id, job.focusId, job.state, job.code, job.task])
  const actors = focusActors.map((actor) => [actor.focusId, actor.status, actor.title, actor.stageSummary, actor.updatedAt])
  return JSON.stringify([workers, actors])
}

let lastWorkerCardSig = ""

function applyJobs(data) {
  const jobs = readJobs(data)
  if (!jobs) return false
  const alive = []
  for (const job of jobs) {
    if (job.state === "running" || job.state === "queued") alive.push(job)
    const cards = state.jobs.get(job.id)
    if (!cards) continue
    for (const card of cards) applyJobToCard(card, job)
  }
  const rawActors = data && Array.isArray(data.focusActors) ? data.focusActors : []
  const focusActors = []
  for (const item of rawActors) {
    if (!item || typeof item !== "object") continue
    const focusId = typeof item.focusId === "string" ? item.focusId.trim() : ""
    if (focusId === "") continue
    focusActors.push({
      focusId,
      title: typeof item.title === "string" ? item.title : "",
      status: typeof item.status === "string" ? item.status : "running",
      stageSummary: typeof item.stageSummary === "string" ? item.stageSummary : "",
      repo: typeof item.repo === "string" ? item.repo : "",
      usage: item.usage && typeof item.usage === "object" ? item.usage : {},
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
      kind: typeof item.kind === "string" ? item.kind : "focus_actor",
    })
  }
  state.focusActors = focusActors
  state.workerCount = alive.length + focusActors.length
  state.workersLoaded = true
  state.jobsError = false

  state.workerJobs = jobs
  const cardSig = workerCardSignature(jobs, focusActors)
  if (cardSig !== lastWorkerCardSig) {
    lastWorkerCardSig = cardSig
    renderFocusCards()
  }
  updateHead()
  scheduleStickToBottom()
  return true
}

let jobRefreshTimer = 0

async function refreshJobs() {
  window.clearTimeout(jobRefreshTimer)
  jobRefreshTimer = 0
  try {
    return applyJobs(await request(JOBS_API))
  } catch {
    noteJobsFailure()
    return false
  }
}

function noteJobsFailure() {
  if (state.jobsError) return
  state.jobsError = true
  renderFocusCards()
}

function scheduleJobRefresh() {
  if (jobRefreshTimer) return
  jobRefreshTimer = window.setTimeout(() => {
    jobRefreshTimer = 0
    void refreshJobs()
  }, 120)
}

export { badgeText, applyJobs, refreshJobs, scheduleJobRefresh, noteJobsFailure }

export function wireJobs(deps) {
  ({ updateHead, scheduleStickToBottom, renderFocusCards = () => {} } = deps)
}
