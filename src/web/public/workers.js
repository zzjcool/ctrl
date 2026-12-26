import { t, onLocaleChange } from "./i18n.js"
import { state } from "./store.js"
import { el, oneLine } from "./web-utils.js"
import { WORKER_TASK_CHARS } from "./constants.js"
import { DASH } from "./format.js"
import { toDate, formatDuration } from "./time-format.js"
import { iconMarkup } from "./icons.js"

const WORKER_DOT_LIMIT = 5
const WORKER_ROW_LIMIT = 5
let WORKER_ROWS_ALL_LABEL = t("focus.collapse")
onLocaleChange(() => { WORKER_ROWS_ALL_LABEL = t("focus.collapse") })
const WORKER_ENDED_STATES = ["exited", "done", "killed", "lost"]
const WORKER_STATE_RANK = { running: 0, queued: 1, failed: 2, lost: 2, exited: 3, done: 3, killed: 3 }
const WORKER_DOT_STATE = { running: "running", queued: "queued", failed: "failed", lost: "failed" }

function shortJobId(id) {
  const raw = String(id ?? "").trim()
  const dash = raw.lastIndexOf("-")
  const tail = dash >= 0 ? raw.slice(dash + 1) : raw
  if (tail.length >= 3 && tail.length <= 12) return tail
  return raw.length > 10 ? `${raw.slice(0, 9)}…` : raw
}

function shortTask(text) {
  const lines = String(text ?? "")
    .split(/\n+/)
    .map(oneLine)
    .filter((line) => line !== "")
  let line = ""
  for (const candidate of lines) {
    const asked = /^要做什么[:：]\s*(.+)$/.exec(candidate)
    if (asked === null) continue
    line = asked[1]
    break
  }
  if (line === "") {
    line =
      lines.find(
        (candidate) =>
          !/^\[工作目录\]/.test(candidate) && !/^自动派单[:：]/.test(candidate) && !/^计划[:：]/.test(candidate),
      ) ?? ""
  }
  if (line === "") return t("workers.no-task-provided")
  return line.length > WORKER_TASK_CHARS ? `${line.slice(0, WORKER_TASK_CHARS)}…` : line
}

function startedAtOf(job) {
  return job.startedAt ? toDate(job.startedAt) : null
}

function jobElapsed(job, now = Date.now()) {
  const started = startedAtOf(job)
  let span = formatDuration(job.elapsedMs)
  if (started) {
    const local = Math.max(0, now - started.getTime())
    const drift = job.elapsedDrift
    const corrected = typeof drift === "number" && Number.isFinite(drift) ? Math.max(0, local - drift) : local
    span = formatDuration(corrected)
  }
  if (String(job.state ?? "") === "queued") return span === "" ? t("tools.queued") : t("time.queued-0", [span])
  return span
}

function liveJob(job) {
  return job.state === "running" || job.state === "queued"
}

function focusWorkerStateText(job) {
  const stateValue = String(job.state ?? "")
  if (stateValue === "running") return "running"
  if (stateValue === "queued") return "queued"
  const code = job.code === null || job.code === undefined ? "" : ` ${job.code}`
  return `${stateValue === "" ? DASH : stateValue}${code}`
}

function dotState(stateValue) {
  return WORKER_DOT_STATE[stateValue] || (WORKER_ENDED_STATES.includes(stateValue) ? "done" : "exited")
}

function workerRank(job) {
  const stateValue = String(job.state ?? "")
  return Object.hasOwn(WORKER_STATE_RANK, stateValue) ? WORKER_STATE_RANK[stateValue] : 3
}

function sortWorkerJobs(jobs) {
  return jobs
    .map((job, index) => ({ job, index, rank: workerRank(job) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.job)
}

function focusWorkerJobs(item) {
  const focusId = item && item.id !== undefined && item.id !== null ? String(item.id).trim() : ""
  const byId = new Map()
  for (const job of Array.isArray(item && item.jobs) ? item.jobs : []) {
    if (!job || typeof job !== "object") continue
    const id = job.id === undefined || job.id === null ? "" : String(job.id).trim()
    if (id === "") continue
    byId.set(id, { ...job, id, focusId })
  }
  const pool = Array.isArray(state.workerJobs) ? state.workerJobs : []
  for (const job of pool) {
    if (!job || typeof job !== "object") continue
    const owner = typeof job.focusId === "string" ? job.focusId.trim() : ""
    if (owner === "" || owner !== focusId) continue
    const id = job.id === undefined || job.id === null ? "" : String(job.id).trim()
    if (id === "") continue
    byId.set(id, job)
  }
  return [...byId.values()]
}

const closedWorkerStrips = new Set()
const openWorkerStrips = new Set()
const openWorkerRowsAll = new Set()

function hasRunningWorker(sorted) {
  return sorted.some((job) => String(job.state ?? "") === "running")
}

function toggleWorkerRowsAll(focusId, rerender) {
  if (openWorkerRowsAll.has(focusId)) openWorkerRowsAll.delete(focusId)
  else openWorkerRowsAll.add(focusId)
  if (typeof rerender === "function") rerender()
}

function resetWorkerFolds() {
  closedWorkerStrips.clear()
  openWorkerStrips.clear()
  openWorkerRowsAll.clear()
}

function workerAggregateText(sorted) {
  const counts = { running: 0, queued: 0, failed: 0, ended: 0 }
  for (const job of sorted) {
    const stateValue = String(job.state ?? "")
    if (stateValue === "running") counts.running += 1
    else if (stateValue === "queued") counts.queued += 1
    else if (stateValue === "failed" || stateValue === "lost") counts.failed += 1
    else counts.ended += 1
  }
  const parts = []
  if (counts.running > 0) parts.push(t("workers.0-running", [counts.running]))
  if (counts.queued > 0) parts.push(t("workers.0-queued", [counts.queued]))
  if (counts.failed > 0) parts.push(t("workers.0-failed", [counts.failed]))
  if (counts.ended > 0) parts.push(t("workers.0-ended", [counts.ended]))
  return parts.join(" · ")
}

function focusWorkersLabel(sorted) {
  const total = sorted.length
  const ended = total > 0 && sorted.every((job) => !liveJob(job))
  const base = t("workers.0-worker-agents", [total])
  return `${base} · ${ended ? t("focus.ended") : t("tools.running")}`
}

function workerDotEl(stateValue) {
  const dot = el("span", "worker-dot")
  dot.dataset.state = dotState(stateValue)
  dot.setAttribute("aria-hidden", "true")
  return dot
}

function workerRowButtonEl(job, focusId) {
  const stateValue = String(job.state ?? "")
  const live = liveJob(job)
  const button = el("button", "focus-worker-row")
  button.type = "button"
  button.dataset.jobId = String(job.id)
  if (focusId !== "") button.dataset.focusId = focusId
  button.dataset.state = stateValue
  button.dataset.live = live ? "1" : "0"
  const task = shortTask(job.task)
  button.setAttribute("aria-label", `${job.id} · ${task}`)
  const idEl = el("span", "focus-worker-id", shortJobId(job.id))
  const stateEl = el("span", live ? "focus-worker-state focus-worker-elapsed" : "focus-worker-state", focusWorkerStateText(job))
  const taskEl = el("span", "focus-worker-task", task)
  button.append(workerDotEl(stateValue), idEl, stateEl, taskEl)
  return button
}

function focusWorkerRowEl(job, focusId) {
  const row = el("li", "focus-worker-item")
  row.append(workerRowButtonEl(job, focusId))
  return row
}

function focusWorkerListEl(item, options) {
  const focusId = item && item.id !== undefined && item.id !== null ? String(item.id).trim() : ""
  const sorted = sortWorkerJobs(focusWorkerJobs(item))
  if (sorted.length === 0) return null
  const showAll = options !== null && typeof options === "object" && options.showAll === true
  const limit = options !== null && typeof options === "object" && typeof options.limit === "number" ? options.limit : WORKER_ROW_LIMIT
  const visible = showAll ? sorted : sorted.slice(0, limit)
  const list = el("ul", "focus-worker-rows")
  for (const job of visible) list.append(focusWorkerRowEl(job, focusId))
  return list
}

function focusWorkersEl(item, rerender, prev) {
  const focusId = item && item.id !== undefined && item.id !== null ? String(item.id).trim() : ""
  const sorted = sortWorkerJobs(focusWorkerJobs(item))
  if (sorted.length === 0) return null
  const running = hasRunningWorker(sorted)
  const open = running ? !closedWorkerStrips.has(focusId) : openWorkerStrips.has(focusId)
  const ended = sorted.every((job) => !liveJob(job))
  const label = focusWorkersLabel(sorted)
  const mix = workerAggregateText(sorted)
  const full = mix === "" ? label : `${label} · ${mix}`
  const wrap = el("div", "focus-workers")
  wrap.dataset.focusId = focusId
  wrap.dataset.open = open ? "1" : "0"
  wrap.dataset.ended = ended ? "1" : "0"
  const prevOpen = prev !== undefined && prev !== null && typeof prev.open === "string" ? prev.open : ""
  const enter = prev === undefined || prev === null ? open : open && prevOpen === "0"
  wrap.dataset.enter = enter ? "1" : "0"
  const strip = el("button", "focus-workers-strip")
  strip.type = "button"
  strip.dataset.focusId = focusId
  strip.setAttribute("aria-expanded", open ? "true" : "false")
  strip.setAttribute("aria-label", `${open ? t("focus.collapse") : t("focus.expand")} ${full}`)
  const dots = el("span", "focus-workers-dots")
  dots.setAttribute("aria-hidden", "true")
  for (const job of sorted.slice(0, WORKER_DOT_LIMIT)) dots.append(workerDotEl(job.state))
  strip.append(dots)
  if (sorted.length > WORKER_DOT_LIMIT) strip.append(el("span", "focus-workers-plus", `+${sorted.length - WORKER_DOT_LIMIT}`))
  strip.append(el("span", "focus-workers-count", label))
  const chev = el("span", "focus-workers-chev")
  chev.setAttribute("aria-hidden", "true")
  chev.innerHTML = iconMarkup("chevron-down")
  strip.append(chev)
  strip.addEventListener("click", (event) => {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    const nextOpen = wrap.dataset.open !== "1"
    if (focusId !== "") {
      if (nextOpen) {
        closedWorkerStrips.delete(focusId)
        if (!running) openWorkerStrips.add(focusId)
      } else {
        openWorkerStrips.delete(focusId)
        closedWorkerStrips.add(focusId)
      }
    }
    wrap.dataset.open = nextOpen ? "1" : "0"
    wrap.dataset.enter = nextOpen ? "1" : "0"
    strip.setAttribute("aria-expanded", nextOpen ? "true" : "false")
    strip.setAttribute("aria-label", `${nextOpen ? t("focus.collapse") : t("focus.expand")} ${full}`)
  })
  wrap.append(strip)
  const panel = el("div", "focus-workers-panel")
  const clip = el("div", "focus-workers-clip")
  if (sorted.length > WORKER_ROW_LIMIT && mix !== "") clip.append(el("p", "focus-workers-mix", mix))
  const list = focusWorkerListEl(item, { showAll: openWorkerRowsAll.has(focusId) })
  if (list !== null) clip.append(list)
  if (sorted.length > WORKER_ROW_LIMIT) {
    const showAll = openWorkerRowsAll.has(focusId)
    const more = el("button", "focus-workers-more")
    more.type = "button"
    more.dataset.focusId = focusId
    more.setAttribute("aria-expanded", showAll ? "true" : "false")
    more.textContent = showAll ? WORKER_ROWS_ALL_LABEL : t("workers.view-all-0", [sorted.length])
    more.addEventListener("click", (event) => {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
      toggleWorkerRowsAll(focusId, rerender)
    })
    clip.append(more)
  }
  panel.append(clip)
  wrap.append(panel)
  return wrap
}

function focusWorkersSignature(item) {
  const focusId = item && item.id !== undefined && item.id !== null ? String(item.id).trim() : ""
  const jobs = sortWorkerJobs(focusWorkerJobs(item)).map((job) => [job.id, job.state, job.code ?? "", job.task ?? ""])
  return JSON.stringify([
    jobs,
    closedWorkerStrips.has(focusId),
    openWorkerStrips.has(focusId),
    openWorkerRowsAll.has(focusId),
  ])
}

focusWorkersEl.signature = focusWorkersSignature

export { shortJobId, shortTask, jobElapsed, startedAtOf, focusWorkerJobs, focusWorkersEl, focusWorkerListEl, focusWorkersSignature, resetWorkerFolds, WORKER_DOT_LIMIT, WORKER_ROW_LIMIT }
