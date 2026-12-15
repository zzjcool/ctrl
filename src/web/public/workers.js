import { state, els } from "./store.js"
import { el, oneLine, retryButton } from "./web-utils.js"
import { WORKER_TASK_CHARS } from "./constants.js"
import { DASH, tokenText } from "./format.js"
import { skeletonLine } from "./skeleton.js"
import { toDate, formatDuration } from "./time-format.js"
import { iconMarkup } from "./icons.js"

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
  const rows = els.workerList.querySelectorAll(".worker-item")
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

function liveJob(job) {
  return job.state === "running" || job.state === "queued"
}

function syncWorkerTicker() {
  if (!state.workerJobs.some(liveJob)) {
    stopWorkerTicker()
    return
  }
  if (workerTicker) return
  workerTicker = window.setInterval(tickWorkerDurations, WORKER_TICK_MS)
}

function focusIdOf(job) {
  return typeof job.focusId === "string" ? job.focusId.trim() : ""
}

const branchOpen = new Map()

const branchLive = new Map()

function groupKey(group) {
  return group.orphan ? "" : group.entry.id
}

function groupLive(group) {
  if (group.orphan) return group.jobs.some(liveJob)
  return entryLive(group.entry) || group.jobs.some(liveJob)
}

function groupOpen(group) {
  const key = groupKey(group)
  const live = groupLive(group)
  if (live && branchLive.get(key) !== true) branchOpen.delete(key)
  branchLive.set(key, live)
  const chosen = branchOpen.get(key)
  return chosen === undefined ? live : chosen
}

function toggleBranch(group, open) {
  branchOpen.set(groupKey(group), open)
  renderWorkers(state.workerJobs)
}

function resetBranchFolds() {
  branchOpen.clear()
  branchLive.clear()
}

function focusTitleOf(item, actor) {
  const text = oneLine(typeof item.title === "string" && item.title.trim() !== "" ? item.title : item.text)
  if (text !== "") return text
  const fromActor = oneLine(actor && actor.title)
  if (fromActor !== "") return fromActor
  return shortJobId(item.id)
}

function actorMap() {
  const map = new Map()
  const actors = Array.isArray(state.focusActors) ? state.focusActors : []
  for (const actor of actors) {
    if (!actor || typeof actor !== "object") continue
    const id = typeof actor.focusId === "string" ? actor.focusId.trim() : ""
    if (id !== "") map.set(id, actor)
  }
  return map
}

function focusEntryOf(item, actor) {
  const id = typeof item.id === "string" ? item.id.trim() : ""
  return {
    id,
    title: focusTitleOf(item, actor),
    state: oneLine(item.state),
    stage: oneLine(item.stage),
    stageSummary: oneLine(item.stageSummary) || oneLine(actor && actor.stageSummary),
    actor: actor ?? null,
  }
}

function focusEntries() {
  const actors = actorMap()
  const entries = []
  const seen = new Set()
  const pool = Array.isArray(state.focus) ? state.focus : []
  for (const item of pool) {
    if (!item || typeof item !== "object") continue
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (id === "" || seen.has(id)) continue
    entries.push(focusEntryOf(item, actors.get(id) ?? null))
    seen.add(id)
  }
  const lead = []
  for (const [id, actor] of actors) {
    if (seen.has(id)) continue
    lead.push(focusEntryOf({ id, title: actor.title, text: "", state: "doing", stage: "", stageSummary: "" }, actor))
  }
  return [...lead, ...entries]
}

function entryLive(entry) {
  if (entry.actor !== null) return true
  return entry.state === "doing" || entry.state === "open" || entry.state === "blocked" || entry.state === "review"
}

function jobGroups(entries, jobs) {
  const buckets = new Map(entries.map((entry) => [entry.id, []]))
  const orphans = []
  for (const job of jobs) {
    const focusId = focusIdOf(job)
    const bucket = focusId === "" ? undefined : buckets.get(focusId)
    if (bucket === undefined) orphans.push(job)
    else bucket.push(job)
  }
  const groups = []
  for (const entry of entries) {
    const owned = buckets.get(entry.id)
    if (owned.length === 0 && !entryLive(entry)) continue
    groups.push({ entry, jobs: owned, orphan: false })
  }
  if (orphans.some(liveJob)) {
    groups.push({
      entry: { id: "", title: "未归属 focus 的 worker agent", state: "", stage: "", stageSummary: "", actor: null },
      jobs: orphans,
      orphan: true,
    })
  }
  return groups
}

function dotEl(stateValue) {
  const dot = el("span", "worker-dot")
  dot.dataset.state = stateValue
  dot.setAttribute("aria-hidden", "true")
  return dot
}

function focusStateLabel(entry) {
  const stateText = entry.state === "" ? "doing" : entry.state
  return entry.stage === "" ? stateText : `${stateText} · ${entry.stage}`
}

function usageEl(actor) {
  const usage = actor && typeof actor.usage === "object" ? actor.usage : {}
  const steps = typeof usage.steps === "number" && Number.isFinite(usage.steps) ? Math.max(0, Math.trunc(usage.steps)) : null
  const prompt = typeof usage.promptTokens === "number" && Number.isFinite(usage.promptTokens) ? usage.promptTokens : null
  const completion = typeof usage.completionTokens === "number" && Number.isFinite(usage.completionTokens) ? usage.completionTokens : null
  const tokens = prompt === null && completion === null ? null : (prompt ?? 0) + (completion ?? 0)
  const repo = actor && typeof actor.repo === "string" && actor.repo.trim() !== "" ? actor.repo.trim() : DASH
  const meta = el("span", "worker-root-usage")
  meta.append(
    el("span", "worker-steps", steps === null ? DASH : `${steps} 步`),
    el("span", "worker-tokens", tokens === null ? DASH : `${tokenText(tokens)} Token`),
    el("span", "worker-repo", repo),
  )
  return meta
}

function workerRootEl(group, open) {
  const entry = group.entry
  const root = el("div", "worker-root")
  root.dataset.orphan = group.orphan ? "1" : "0"
  root.dataset.open = open ? "1" : "0"
  if (group.orphan) {
    root.dataset.state = "none"
    root.title = entry.title
    root.addEventListener("click", (event) => {
      event.stopPropagation()
      toggleBranch(group, !open)
    })
  } else {
    root.dataset.focusId = entry.id
    root.dataset.state = entry.state || "doing"
    root.title = entry.title
    root.addEventListener("click", (event) => {
      event.stopPropagation()
      openFocus(entry.id)
    })
  }
  const main = el(group.orphan ? "div" : "button", "worker-root-main")
  if (!group.orphan) {
    main.type = "button"
    main.setAttribute("aria-label", `打开 focus：${entry.title}`)
    main.addEventListener("click", (event) => {
      event.stopPropagation()
      openFocus(entry.id)
    })
  }
  const meta = el("span", "worker-root-meta")
  meta.append(el("span", "worker-root-label", group.orphan ? "无 focus agent" : "focus agent"))
  if (!group.orphan) {
    const stateEl = el("span", "worker-focus-state")
    stateEl.append(dotEl(entry.state || "doing"), el("span", "worker-root-state", focusStateLabel(entry)))
    meta.append(stateEl)
  }
  meta.append(el("span", "worker-root-count", `${group.jobs.length} 个 worker agent`))
  const title = el("span", "worker-root-title", entry.title)
  title.title = entry.title
  main.append(meta, title)
  if (open) {
    if (entry.stageSummary !== "") {
      const summary = el("span", "worker-root-summary", entry.stageSummary)
      summary.title = entry.stageSummary
      main.append(summary)
    }
    if (entry.actor !== null) main.append(usageEl(entry.actor))
  }
  const toggle = el("button", "worker-root-toggle")
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", open ? "true" : "false")
  toggle.setAttribute("aria-label", group.orphan ? `展开或折叠：${entry.title}` : `展开或折叠 focus：${entry.title}`)
  toggle.innerHTML = iconMarkup(open ? "chevron-down" : "chevron-right")
  toggle.addEventListener("click", (event) => {
    event.stopPropagation()
    toggleBranch(group, !open)
  })
  root.append(main, toggle)
  return root
}

function workerBranchEl(group) {
  const open = groupOpen(group)
  const live = groupLive(group)
  const branch = el("li", "worker-branch")
  branch.dataset.orphan = group.orphan ? "1" : "0"
  branch.dataset.open = open ? "1" : "0"
  branch.dataset.ended = live ? "0" : "1"
  if (!group.orphan) branch.dataset.focusId = group.entry.id
  branch.append(workerRootEl(group, open))
  if (!open) return branch
  if (group.jobs.length === 0) return branch
  const twigs = el("ul", "worker-twigs")
  for (const job of group.jobs) {
    const fid = focusIdOf(job)
    const orphanNote = group.orphan ? (fid === "" ? "focusId 为空" : `focus 已删除 · ${fid}`) : undefined
    twigs.append(workerItemEl(job, orphanNote))
  }
  branch.append(twigs)
  return branch
}

function jobStateText(job) {
  if (liveJob(job)) return { live: true, text: jobElapsed(job) }
  const code = job.code === null || job.code === undefined ? "" : ` ${job.code}`
  return { live: false, text: `${job.state === "" ? DASH : job.state}${code}` }
}

function workerHeadEl(job) {
  const head = el("div", "worker-head")
  const idEl = el("span", "worker-id", shortJobId(job.id))
  idEl.title = job.id
  const stateEl = el("span", "worker-state")
  const stateText = jobStateText(job)
  stateEl.append(dotEl(job.state === "" ? "exited" : job.state))
  if (stateText.live) stateEl.append(el("span", "worker-dur", stateText.text))
  else stateEl.append(el("span", "worker-state-value", stateText.text))
  head.append(el("span", "worker-layer", "worker agent"), idEl, stateEl)
  return head
}

function workerMetaEl(job, orphanNote) {
  const meta = el("div", "worker-meta")
  if (orphanNote !== undefined && orphanNote !== null) {
    const note = el("span", "worker-orphan", orphanNote)
    const focusId = focusIdOf(job)
    if (focusId !== "") note.title = focusId
    meta.append(note)
  }
  const tokens = job.tokens === null || job.tokens === undefined ? DASH : `${tokenText(job.tokens)} Token`
  meta.append(
    el("span", "worker-model", metaText(job.model)),
    el("span", "worker-role", metaText(job.role)),
    el("span", "worker-branch", metaText(job.branch)),
    el("span", "worker-tokens", tokens),
  )
  return meta
}

function workerItemEl(job, orphanNote) {
  const card = el("li", "worker-item")
  card.dataset.id = job.id
  card.dataset.jobId = job.id
  const focusId = focusIdOf(job)
  if (focusId !== "") card.dataset.focusId = focusId
  card.dataset.state = job.state || ""
  const live = liveJob(job)
  card.dataset.live = live ? "1" : "0"
  card.append(workerHeadEl(job))
  const taskEl = el("p", "worker-task", shortTask(job.task))
  if (job.task) taskEl.title = oneLine(job.task)
  card.append(taskEl)
  const outLine = typeof job.lastLine === "string" ? job.lastLine : ""
  if (outLine !== "") {
    const outEl = el("p", "worker-out", clipLine(outLine, WORKER_OUTPUT_CHARS))
    outEl.title = outLine
    card.append(outEl)
  }
  card.append(workerMetaEl(job, orphanNote))
  if (live) {
    const stop = el("button", "worker-stop", "停止")
    stop.type = "button"
    stop.setAttribute("aria-label", `停掉 agent ${shortJobId(job.id)}`)
    stop.title = `停掉 agent ${shortJobId(job.id)}`
    card.append(stop)
  }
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
  rows[0].appendChild(el("span", "skeleton-label", "正在读 agent"))
  return rows
}

function renderWorkers(jobs) {
  const list = jobs || []
  const failed = state.jobsError === true
  const loading = !state.workersLoaded && !failed
  state.workerJobs = list
  const groups = jobGroups(focusEntries(), list)
  els.workerList.textContent = ""
  if (loading) els.workerList.append(...workerSkeleton())
  else for (const group of groups) els.workerList.appendChild(workerBranchEl(group))
  const empty = state.workersLoaded && !failed && groups.length === 0
  els.workerEmpty.hidden = !empty
  els.workerError.hidden = !failed
  if (failed) {
    workerRetryControl = workerRetryControl ?? retryButton(() => retryJobs())
    if (workerRetryControl.parentElement !== els.workerError) els.workerError.append(workerRetryControl)
  }
  syncWorkerTicker()
}

export { shortJobId, shortTask, clipLine, WORKER_OUTPUT_CHARS, metaText, jobElapsed, startedAtOf, WORKER_TICK_MS, workerTicker, stopWorkerTicker, tickWorkerDurations, syncWorkerTicker, workerHeadEl, workerMetaEl, workerItemEl, workerSkeletonRow, workerSkeleton, renderWorkers, resetBranchFolds }

export function wireWorkers(deps) {
  ({ openFocus } = deps)
}

export function wireJobsRetry(hook) {
  retryJobs = hook
}
