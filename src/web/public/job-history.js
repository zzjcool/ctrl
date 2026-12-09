import { createDisclosure } from "./disclosure.js"
import { el, oneLine } from "./web-utils.js"
import { timeLabel, toDate } from "./time-format.js"
import { iconMarkup } from "./icons.js"
import { shortJobId, shortTask } from "./workers.js"

const RECENT_JOBS_LIMIT = 6

const RECENT_JOBS_LABEL = "最近结束"

const RECENT_ROOT_ID = "recent-jobs"

const RECENT_HEAD_ID = "recent-jobs-toggle"

const RECENT_LIST_ID = "recent-jobs-list"

const ENDED_STATES = ["exited", "failed", "killed", "lost"]

let recentFold = null

function endedAtOf(job) {
  const started = toDate(job.startedAt)
  const elapsed = typeof job.elapsedMs === "number" && Number.isFinite(job.elapsedMs) ? job.elapsedMs : null
  if (started === null || elapsed === null) return null
  return new Date(started.getTime() + Math.max(0, elapsed))
}

function endedEntries(list) {
  const entries = []
  for (const job of Array.isArray(list) ? list : []) {
    if (!job || typeof job !== "object") continue
    if (!ENDED_STATES.includes(String(job.state ?? ""))) continue
    const id = typeof job.id === "string" ? job.id.trim() : ""
    if (id === "") continue
    entries.push({ id, job, at: endedAtOf(job) })
  }
  entries.sort((left, right) => (right.at === null ? 0 : right.at.getTime()) - (left.at === null ? 0 : left.at.getTime()))
  return entries.slice(0, RECENT_JOBS_LIMIT)
}

function stateText(job) {
  const state = String(job.state ?? "").trim()
  const code = typeof job.code === "number" && Number.isFinite(job.code) ? job.code : null
  if (state === "") return "—"
  return state === "failed" && code !== null ? `${state} ${code}` : state
}

function recentRow(entry) {
  const row = el("li", "recent-job")
  row.dataset.jobId = entry.id
  row.setAttribute("data-job-id", entry.id)
  const idEl = el("button", "recent-job-id", shortJobId(entry.id))
  idEl.type = "button"
  idEl.title = entry.id
  const stateEl = el("span", "recent-job-state", stateText(entry.job))
  const taskEl = el("span", "recent-job-task", shortTask(entry.job.task))
  if (entry.job.task) taskEl.title = oneLine(entry.job.task)
  const timeEl = el("span", "recent-job-time", entry.at === null ? "—" : timeLabel(entry.at))
  if (entry.at !== null) timeEl.title = entry.at.toISOString()
  row.append(idEl, stateEl, taskEl, timeEl)
  return row
}

function recentNodes() {
  const root = document.getElementById(RECENT_ROOT_ID)
  const head = document.getElementById(RECENT_HEAD_ID)
  const list = document.getElementById(RECENT_LIST_ID)
  if (!root || !head || !list) return null
  return { root, head, list }
}

function recentFoldOf(nodes) {
  if (recentFold !== null) return recentFold
  recentFold = createDisclosure({
    mode: "hidden",
    nodes: { root: nodes.root, head: nodes.head, content: nodes.list },
    open: false,
    stopPropagation: true,
  })
  return recentFold
}

function recentMark(head) {
  if (typeof head.querySelector === "function" && head.querySelector(".disclosure-mark")) return
  const mark = el("span", "disclosure-mark")
  mark.innerHTML = iconMarkup("chevron-down")
  mark.setAttribute("aria-hidden", "true")
  head.appendChild(mark)
}

function renderRecentJobs(jobs) {
  const nodes = recentNodes()
  if (nodes === null) return 0
  const entries = endedEntries(jobs)
  const fold = recentFoldOf(nodes)
  nodes.head.textContent = `${RECENT_JOBS_LABEL} · ${entries.length}`
  recentMark(nodes.head)
  nodes.list.replaceChildren(...entries.map(recentRow))
  nodes.root.hidden = entries.length === 0
  if (entries.length === 0) fold.setOpen(false)
  return entries.length
}

export { RECENT_JOBS_LIMIT, RECENT_JOBS_LABEL, RECENT_ROOT_ID, RECENT_HEAD_ID, RECENT_LIST_ID, ENDED_STATES, endedAtOf, endedEntries, stateText, recentRow, recentNodes, recentFoldOf, renderRecentJobs }
