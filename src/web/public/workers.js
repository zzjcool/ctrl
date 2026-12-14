import { state, els } from "./store.js"
import { el, oneLine, retryButton } from "./web-utils.js"
import { WORKER_TASK_CHARS, WORKER_FOCUS_CHARS } from "./constants.js"
import { DASH, tokenText } from "./format.js"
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
  if (line === "") return "（没写任务）"
  return line.length > WORKER_TASK_CHARS ? `${line.slice(0, WORKER_TASK_CHARS)}…` : line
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

function focusStateText(focusId) {
  const item = focusItemOf(focusId)
  if (item === null) return DASH
  const focusState = oneLine(item.state)
  const stage = oneLine(item.stage)
  if (focusState === "") return stage === "" ? DASH : stage
  return stage === "" ? focusState : `${focusState} · ${stage}`
}

function metaText(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : DASH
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
  if (String(job.state ?? "") === "queued") return span === "" ? "排队中" : `排队 ${span}`
  return span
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

function workerHeadEl(focusId) {
  const head = el("div", "worker-head")
  const title = el("button", "worker-focus", focusChipLabel(focusId))
  title.type = "button"
  title.dataset.focusId = focusId
  title.title = focusFullText(focusId) || focusId
  title.setAttribute("aria-label", `跳到 focus：${title.title}`)
  title.addEventListener("click", (event) => {
    event.stopPropagation()
    openFocus(focusId)
  })
  head.append(title, el("span", "worker-focus-state", focusStateText(focusId)))
  return head
}

function workerMetaEl(job) {
  const meta = el("div", "worker-meta")
  const idEl = el("span", "worker-id", shortJobId(job.id))
  idEl.title = job.id
  const tokens = job.tokens === null || job.tokens === undefined ? DASH : `${tokenText(job.tokens)} Token`
  meta.append(
    idEl,
    el("span", "worker-dur", jobElapsed(job)),
    el("span", "worker-model", metaText(job.model)),
    el("span", "worker-role", metaText(job.role)),
    el("span", "worker-branch", metaText(job.branch)),
    el("span", "worker-tokens", tokens),
  )
  return meta
}

function workerItemEl(job) {
  const card = el("li", "worker-item")
  card.dataset.id = job.id
  card.dataset.jobId = job.id
  const focusId = typeof job.focusId === "string" ? job.focusId.trim() : ""
  if (focusId !== "") card.append(workerHeadEl(focusId))
  const taskEl = el("p", "worker-task", shortTask(job.task))
  if (job.task) taskEl.title = oneLine(job.task)
  card.append(taskEl)
  const outLine = typeof job.lastLine === "string" ? job.lastLine : ""
  if (outLine !== "") {
    const outEl = el("p", "worker-out", clipLine(outLine, WORKER_OUTPUT_CHARS))
    outEl.title = outLine
    card.append(outEl)
  }
  const meta = workerMetaEl(job)
  const stop = el("button", "worker-stop", "停止")
  stop.type = "button"
  stop.setAttribute("aria-label", `停掉 worker ${shortJobId(job.id)}`)
  meta.append(stop)
  card.append(meta)
  return card
}

function workerSkeletonRow() {
  const row = el("li", "worker-item worker-skeleton")
  const head = el("div", "worker-head")
  const id = el("span", "worker-id")
  id.append(skeletonLine())
  head.append(id)
  const task = el("span", "worker-task")
  task.append(skeletonLine())
  row.append(head, task)
  return row
}

function workerSkeleton() {
  const rows = [workerSkeletonRow(), workerSkeletonRow(), workerSkeletonRow()]
  rows[0].appendChild(el("span", "skeleton-label", "正在读 worker"))
  return rows
}

function renderWorkers(jobs) {
  const list = jobs || []
  const focusActors = (Array.isArray(state.focusActors) ? state.focusActors : []).filter(
    (actor) => actor && typeof actor === "object" && typeof actor.focusId === "string" && actor.focusId.trim() !== "",
  )
  const failed = state.jobsError === true
  const loading = !state.workersLoaded && !failed
  state.workerJobs = list
  els.workerList.textContent = ""
  if (loading) els.workerList.append(...workerSkeleton())
  else {
    for (const actor of focusActors) {
      const focusId = actor.focusId.trim()
      const titleText = typeof actor.title === "string" && actor.title.trim() !== "" ? actor.title.trim() : focusId
      const card = el("li", "worker-item")
      card.dataset.focusId = focusId
      const head = el("div", "worker-head")
      const title = el("button", "worker-focus", titleText)
      title.type = "button"
      title.dataset.focusId = focusId
      title.title = titleText
      title.setAttribute("aria-label", `跳到 focus：${titleText}`)
      title.addEventListener("click", (event) => {
        event.stopPropagation()
        openFocus(focusId)
      })
      head.append(title, el("span", "worker-focus-state", "Focus Agent · 运行中"))
      const stage = oneLine(actor.stageSummary)
      const summary = stage !== "" ? stage : "正在推进中…"
      const task = el("p", "worker-task", summary)
      task.title = summary
      const meta = el("div", "worker-meta")
      const usage = actor.usage && typeof actor.usage === "object" ? actor.usage : {}
      const steps = typeof usage.steps === "number" && Number.isFinite(usage.steps) ? Math.max(0, Math.trunc(usage.steps)) : null
      const prompt = typeof usage.promptTokens === "number" && Number.isFinite(usage.promptTokens) ? usage.promptTokens : null
      const completion = typeof usage.completionTokens === "number" && Number.isFinite(usage.completionTokens) ? usage.completionTokens : null
      const tokens = prompt === null && completion === null ? null : (prompt ?? 0) + (completion ?? 0)
      const repo = typeof actor.repo === "string" && actor.repo.trim() !== "" ? actor.repo.trim() : DASH
      meta.append(
        el("span", "worker-steps", steps === null ? DASH : `${steps} 步`),
        el("span", "worker-tokens", tokens === null ? DASH : `${tokenText(tokens)} Token`),
        el("span", "worker-repo", repo),
      )
      card.append(head, task, meta)
      els.workerList.appendChild(card)
    }
    for (const job of list) els.workerList.appendChild(workerItemEl(job))
  }
  const empty = state.workersLoaded && !failed && list.length === 0 && focusActors.length === 0
  els.workerEmpty.hidden = !empty
  els.workerError.hidden = !failed
  if (failed) {
    workerRetryControl = workerRetryControl ?? retryButton(() => retryJobs())
    if (workerRetryControl.parentElement !== els.workerError) els.workerError.append(workerRetryControl)
  }
  syncWorkerTicker()
}

export { shortJobId, shortTask, clipLine, WORKER_OUTPUT_CHARS, focusItemOf, focusChipText, focusFullText, focusChipLabel, focusStateText, metaText, jobElapsed, startedAtOf, WORKER_TICK_MS, workerTicker, stopWorkerTicker, tickWorkerDurations, syncWorkerTicker, workerHeadEl, workerMetaEl, workerItemEl, workerSkeletonRow, workerSkeleton, renderWorkers }

export function wireWorkers(deps) {
  ({ openFocus } = deps)
}

export function wireJobsRetry(hook) {
  retryJobs = hook
}
