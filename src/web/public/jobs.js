import { JOBS_API } from "./constants.js"
import { state } from "./store.js"
import { numberOf, toDate } from "./time-format.js"
import { request } from "./api.js"
import { renderWorkers, wireJobsRetry } from "./workers.js"
import { renderRecentJobs } from "./job-history.js"
import { applyJobToCard } from "./cards.js"

let updateHead = () => {}
let scheduleStickToBottom = () => {}

function normalizeJobState(value, code) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  if (raw === "exited" && code !== null && code !== 0) return "failed"
  if (raw === "running" || raw === "exited" || raw === "failed" || raw === "lost") return raw
  return raw || ""
}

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
      state: normalizeJobState(item.state, numberOf(item.code)),
      task: typeof item.task === "string" ? item.task : "",
      focusId: focusId === "" ? null : focusId,
      startedAt,
      elapsedMs,
      elapsedDrift: started && elapsedMs !== null ? Date.now() - started.getTime() - elapsedMs : null,
      code: numberOf(item.code),

      output: typeof item.output === "string" ? item.output : "",
    })
  }
  return jobs
}

function applyJobs(data) {
  const jobs = readJobs(data)
  if (!jobs) return false
  let running = 0
  const alive = []
  for (const job of jobs) {
    if (job.state === "running") {
      running += 1
      alive.push(job)
    }
    const cards = state.jobs.get(job.id)
    if (!cards) continue
    for (const card of cards) applyJobToCard(card, job)
  }
  state.workerCount = running
  state.workersLoaded = true
  state.jobsError = false

  renderWorkers(alive)
  renderRecentJobs(jobs)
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
  renderWorkers(state.workerJobs)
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
  ({ updateHead, scheduleStickToBottom } = deps)
}

wireJobsRetry(() => void refreshJobs())
