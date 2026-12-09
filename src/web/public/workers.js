import { state, els } from "./store.js"
import { el, oneLine, retryButton } from "./web-utils.js"
import { WORKER_TASK_CHARS, WORKER_FOCUS_CHARS } from "./constants.js"
import { skeletonLine } from "./skeleton.js"
import { toDate, formatDuration } from "./time-format.js"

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

function lastOutputLine(output) {
  const lines = String(output ?? "").replace(/\r\n?/g, "\n").split("\n")
  const prefix = "assistant:"
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = oneLine(lines[index])
    if (!line.startsWith(prefix)) continue
    const said = line.slice(prefix.length).trim()
    if (said !== "") return said
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = oneLine(lines[index])
    if (line !== "" && line !== prefix) return line
  }
  return ""
}

function clipLine(line, max) {
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function focusItemOf(focusId) {
  const pool = Array.isArray(state.focus) ? state.focus : []
  return pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === focusId) ?? null
}

function focusChipText(focusId) {
  const item = focusItemOf(focusId)
  if (item === null) return ""
  return oneLine(typeof item.title === "string" && item.title !== "" ? item.title : item.text)
}

function focusFullText(focusId) {
  const item = focusItemOf(focusId)
  if (item === null) return ""
  return oneLine(item.text) || oneLine(item.title)
}

function focusChipLabel(focusId) {
  const line = focusChipText(focusId)
  if (line === "") return shortJobId(focusId)
  return line.length > WORKER_FOCUS_CHARS ? `${line.slice(0, WORKER_FOCUS_CHARS - 1)}…` : line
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

const WORKER_OUTPUT_CHARS = 60

let openFocus = () => {}

let retryJobs = () => {}

let workerRetryControl = null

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
  row.dataset.jobId = job.id
  const idEl = el("span", "worker-id", shortJobId(job.id))
  idEl.title = job.id
  const taskEl = el("span", "worker-task", shortTask(job.task))
  if (job.task) taskEl.title = oneLine(job.task)
  const stop = el("button", "worker-stop", "停止")
  stop.type = "button"
  stop.setAttribute("aria-label", `停掉 worker ${shortJobId(job.id)}`)
  const outLine = lastOutputLine(job.output)
  const outEl = outLine === "" ? null : el("span", "worker-out", clipLine(outLine, WORKER_OUTPUT_CHARS))
  if (outEl !== null) outEl.title = outLine
  const durEl = el("span", "worker-dur", jobElapsed(job))
  const focusId = typeof job.focusId === "string" ? job.focusId.trim() : ""
  if (focusId === "") {
    row.append(...[idEl, taskEl, outEl, durEl, stop].filter((cell) => cell !== null))
    return row
  }
  const chip = el("button", "worker-focus", focusChipLabel(focusId))
  chip.type = "button"
  chip.dataset.focusId = focusId
  chip.title = focusFullText(focusId) || focusId
  chip.setAttribute("aria-label", `跳到 focus：${chip.title}`)
  chip.addEventListener("click", (event) => {
    event.stopPropagation()
    openFocus(focusId)
  })
  row.append(...[idEl, chip, taskEl, outEl, durEl, stop].filter((cell) => cell !== null))
  return row
}

function workerSkeletonRow() {
  const row = el("li", "worker-item worker-skeleton")
  const id = el("span", "worker-id")
  id.appendChild(skeletonLine())
  const task = el("span", "worker-task")
  task.appendChild(skeletonLine())
  row.append(id, task)
  return row
}

function workerSkeleton() {
  const rows = [workerSkeletonRow(), workerSkeletonRow(), workerSkeletonRow()]
  rows[0].appendChild(el("span", "skeleton-label", "正在读 worker"))
  return rows
}

function renderWorkers(jobs) {
  const list = jobs || []
  const failed = state.jobsError === true
  const loading = !state.workersLoaded && !failed
  state.workerJobs = list
  els.workerList.textContent = ""
  if (loading) els.workerList.append(...workerSkeleton())
  else for (const job of list) els.workerList.appendChild(workerItemEl(job))
  els.workerEmpty.hidden = !(state.workersLoaded && !failed && list.length === 0)
  els.workerError.hidden = !failed
  if (failed) {
    workerRetryControl = workerRetryControl ?? retryButton(() => retryJobs())
    if (workerRetryControl.parentElement !== els.workerError) els.workerError.append(workerRetryControl)
  }
  syncWorkerTicker()
}

export { shortJobId, shortTask, lastOutputLine, clipLine, WORKER_OUTPUT_CHARS, focusItemOf, focusChipText, focusFullText, focusChipLabel, jobElapsed, startedAtOf, WORKER_TICK_MS, workerTicker, stopWorkerTicker, tickWorkerDurations, syncWorkerTicker, workerItemEl, workerSkeletonRow, workerSkeleton, renderWorkers }

export function wireWorkers(deps) {
  ({ openFocus } = deps)
}

export function wireJobsRetry(hook) {
  retryJobs = hook
}
