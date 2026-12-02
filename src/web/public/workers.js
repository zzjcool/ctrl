import { state, els } from "./store.js"
import { el, oneLine } from "./web-utils.js"
import { WORKER_TASK_CHARS } from "./constants.js"
import { toDate, formatDuration, timeAgo, absoluteTime } from "./time-format.js"

function shortJobId(id) {
  const raw = String(id ?? "").trim()
  const dash = raw.lastIndexOf("-")
  const tail = dash >= 0 ? raw.slice(dash + 1) : raw
  if (tail.length >= 3 && tail.length <= 12) return tail
  return raw.length > 10 ? `${raw.slice(0, 9)}…` : raw
}

function shortTask(text) {
  const line = oneLine(text)
  if (!line) return "（没写任务）"
  return line.length > WORKER_TASK_CHARS ? `${line.slice(0, WORKER_TASK_CHARS)}…` : line
}

function jobElapsed(job, now = Date.now()) {
  const started = startedAtOf(job)
  if (started) {
    const local = Math.max(0, now - started.getTime())
    const drift = job.elapsedDrift
    const corrected = typeof drift === "number" && Number.isFinite(drift) ? Math.max(0, local - drift) : local
    return formatDuration(corrected)
  }
  return formatDuration(job.elapsedMs)
}

function startedAtOf(job) {
  return job.startedAt ? toDate(job.startedAt) : null
}

const WORKER_TICK_MS = 1000

let workerTicker = 0

function stopWorkerTicker() {
  if (!workerTicker) return
  window.clearInterval(workerTicker)
  workerTicker = 0
}

function tickWorkerDurations() {
  const rows = els.workerList.children
  if (!rows || rows.length === 0) {
    stopWorkerTicker()
    return
  }
  const now = Date.now()
  const byId = new Map(state.workerJobs.map((job) => [String(job.id), job]))
  for (const row of rows) {
    const dur = row.querySelector(".worker-dur")
    if (!dur) continue
    const job = byId.get(row.dataset.id)
    if (!job) continue
    const text = jobElapsed(job, now)
    if (dur.textContent !== text) dur.textContent = text
  }
}

function syncWorkerTicker() {
  if (state.workerJobs.length === 0) {
    stopWorkerTicker()
    return
  }
  if (workerTicker) return
  workerTicker = window.setInterval(tickWorkerDurations, WORKER_TICK_MS)
}

function workerItemEl(job) {
  const row = el("li", "worker-item")
  row.dataset.id = job.id
  const idEl = el("span", "worker-id", shortJobId(job.id))
  idEl.title = job.id
  const taskEl = el("span", "worker-task", shortTask(job.task))
  if (job.task) taskEl.title = oneLine(job.task)
  const stop = el("button", "worker-stop", "停止")
  stop.type = "button"
  stop.setAttribute("aria-label", `停掉 worker ${shortJobId(job.id)}`)
  row.append(idEl, taskEl, el("span", "worker-dur", jobElapsed(job)), stop)
  return row
}

function renderWorkers(jobs) {
  const list = jobs || []
  state.workerJobs = list
  els.workerList.textContent = ""
  for (const job of list) els.workerList.appendChild(workerItemEl(job))
  els.workerEmpty.hidden = list.length > 0
  syncWorkerTicker()
}

function renderDream() {
  const when = state.lastDreamAt
  els.dreamLine.textContent = when ? `上次做梦 ${timeAgo(when)}` : "还没做过梦"
  els.dreamLine.title = when ? absoluteTime(when) : "空闲十分钟、又有新事件时它会自己整理一遍"
}

export { shortJobId, shortTask, jobElapsed, startedAtOf, WORKER_TICK_MS, workerTicker, stopWorkerTicker, tickWorkerDurations, syncWorkerTicker, workerItemEl, renderWorkers, renderDream }
