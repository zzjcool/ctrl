import { t } from "./i18n.js"
import { el, oneLine } from "./web-utils.js"
import { state } from "./store.js"
import { iconMarkup } from "./icons.js"
import { toDate, numberOf } from "./time-format.js"
import { attachmentDisplayName, attachmentMeta, fitImageBox, imageName, mediaUrl, videoName } from "./images.js"
import { previewParse } from "./markdown.js"
import { openPreview } from "./preview.js"
import { videoThumb } from "./video-media.js"
import { createToolDuration, formatToolDuration } from "./tool-duration.js"
import { syncedNow, timeTicker } from "./time-sync.js"
import { openToolDetail } from "./tool-card-detail.js"
import { applyToolMachine } from "./tool-machine.js"
import { ARG_PRIORITY, argsLine, fullArgText, valueText, byteLength, formatBytes } from "./tool-card-text.js"
import { copyText as copyPlainText } from "./clipboard.js"
import {
  elapsedSince,
  startCardTimer,
  restartCardTimer,
  finalToolDurationMs,
  rememberToolExecution,
  settleToolExecution,
  pendingToolExecution,
  forgetToolExecution,
  applyExecution,
} from "./tool-timing.js"
let invalidatePillAnchor = () => {}
let badgeText = () => ""
let scheduleJobRefresh = () => {}
const PREVIEW_TOOL = "preview"
const IMAGE_TOOL = "view_image"
const IMAGE_REQUEST = "/api/v1/image?path="
const IMAGE_SUFFIX = /\.(png|jpe?g|webp)$/i
const PREVIEW_RECEIPT = /\/api\/preview\?path=([A-Za-z0-9%._~-]+)/
const PREVIEW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/
const JOB_ID_RE = /\b\d{8}T\d{6}Z-[a-z0-9]{4,12}\b/i
function stateWord(value) {
  if (value === "streaming") return t("tools.streaming")
  if (value === "running") return t("tools.running")
  if (value === "ok") return t("tools.done")
  if (value === "fail") return t("tools.failed")
  return value || "—"
}
function jobStateWord(value) {
  if (value === "running") return t("tools.running")
  if (value === "queued") return t("tools.queued")
  if (value === "exited") return t("tools.done")
  if (value === "failed") return t("tools.failed")
  if (value === "killed") return t("tools.stopped")
  if (value === "lost") return t("tools.lost")
  return value || "—"
}
function jobRootState(value) {
  if (value === "running" || value === "queued") return "running"
  if (value === "exited") return "ok"
  if (value === "failed" || value === "killed" || value === "lost") return "fail"
  return "running"
}
function dotsMarkup() {
  return '<span class="tool-stream-dots" aria-hidden="true"><span class="tool-stream-dot"></span><span class="tool-stream-dot"></span><span class="tool-stream-dot"></span></span>'
}
function paintState(card, value) {
  card.state = value
  card.root.dataset.state = value
  card.root.setAttribute("aria-busy", value === "streaming" || value === "running" ? "true" : "false")
  if (value === "ok") card.markEl.innerHTML = iconMarkup("check")
  else if (value === "fail") card.markEl.innerHTML = iconMarkup("x")
  else card.markEl.innerHTML = dotsMarkup()
  if (card.previewBtn) card.previewBtn.disabled = value !== "ok"
}
function setCardState(card, value, label) {
  paintState(card, value)
  card.stateEl.textContent = label || stateWord(value)
}
function artifactNode(icon, name) {
  const host = el("span", "tool-artifact")
  host.innerHTML = iconMarkup(icon, "tool-artifact-icon")
  host.append(el("span", "tool-artifact-name", name))
  return host
}
function outputMeta(name, args, output) {
  const target = args && typeof args === "object" ? args : null
  if (name === PREVIEW_TOOL) {
    const hit = /\((\d+)\s+bytes\b/.exec(output)
    const bytes = hit ? Number(hit[1]) : NaN
    if (Number.isFinite(bytes)) return formatBytes(bytes)
  }
  if (name === "remember" && target) {
    const kind = valueText(target.kind)
    const salience = valueText(target.salience)
    if (kind && salience) return `${kind} · ${salience}`
    if (kind) return kind
  }
  const idHit = /\bfoc-[a-z0-9]{8}/.exec(`${output} ${valueText(args)}`)
  if (idHit) return idHit[0]
  if (name === "search_context" || name === "recall" || name === "timeline_search") {
    const hits = output.split("\n").filter((line) => line.trim() !== "").length
    if (hits > 0) return t("tools.0-matches-1", [hits, formatBytes(byteLength(output))])
  }
  if (output) return formatBytes(byteLength(output))
  return ""
}
function refreshMeta(card, args, output) {
  if (!card.metaEl) return
  card.metaEl.textContent = outputMeta(String(card.nameEl.textContent || ""), args, output)
}
function setCardStreaming(card, streaming, timing) {
  if (!card || card.kind !== "tool") return
  if (streaming) {
    card.root.classList.add("is-streaming")
    card.root.dataset.streamState = "streaming"
    card.root.dataset.phase = "streaming"
    card.phase = "streaming"
    setCardState(card, "streaming", t("tools.generating"))
    if (!card.timerStarted) startCardTimer(card, timing ? elapsedSince(timing.startedAt, timing.serverNow) : 0)
    return
  }
  card.root.classList.remove("is-streaming")
  delete card.root.dataset.streamState
}
function setExecutionRunning(card) {
  paintState(card, "running")
  card.root.dataset.phase = "execute"
  card.stateEl.textContent = t("tools.running")
  card.outStreamingEl.textContent = t("tools.running-2")
}
function startToolExecution(card, info) {
  if (!applyExecution(card, info)) return
  setExecutionRunning(card)
}
function resumePendingExecution(card) {
  if (!card || !card.callId) return false
  const info = pendingToolExecution(card.callId)
  if (!info || typeof info.startedAt !== "string") return false
  if (card.phase !== "execute") startToolExecution(card, info)
  return card.phase === "execute"
}
function applyToolExecutionFrame(data) {
  if (!data || typeof data !== "object") return
  const callId = String(data.callId ?? "")
  if (callId === "") return
  if (data.phase === "end") {
    settleToolExecution(data)
    return
  }
  const info = { callId, name: String(data.name ?? ""), startedAt: data.startedAt, serverNow: data.serverNow }
  rememberToolExecution(info)
  const card = state.tools instanceof Map ? state.tools.get(callId) : null
  if (card) startToolExecution(card, info)
}
const cardFlash = new WeakMap()
function flashLabel(button, label) {
  if (!button) return
  const win = typeof window === "undefined" ? null : window
  const previousEntry = cardFlash.get(button)
  if (previousEntry?.timer) previousEntry.win.clearTimeout(previousEntry.timer)
  const base = previousEntry ? previousEntry.base : button.textContent
  button.textContent = label
  if (!win || typeof win.setTimeout !== "function") return
  const entry = { base, win, timer: 0 }
  entry.timer = win.setTimeout(() => {
    if (cardFlash.get(button) !== entry) return
    cardFlash.delete(button)
    button.textContent = base
  }, 1200)
  cardFlash.set(button, entry)
}
function copyCard(card, button) {
  const text = `[${String(card.nameEl.textContent ?? "tool")}]\n${card.argsFullText}\n\n${card.outputFullText}`
  void copyPlainText(text).then((result) => {
    flashLabel(button, result.ok ? t("tools.copied") : t("focus.copy-failed"))
  })
}
function previewCard(card, button) {
  if (card.previewSource) {
    openPreview(card.previewSource, button)
    return
  }
  if (card.imageSource) {
    button.setAttribute("data-preview-image-url", card.imageSource)
    openPreview(card.imageFile || card.imageSource, button)
  }
}
function createActions() {
  const actions = el("span", "tool-actions")
  const previewBtn = el("button", "tool-act tool-act-primary", t("tools.preview"))
  previewBtn.type = "button"
  previewBtn.hidden = true
  previewBtn.disabled = true
  previewBtn.dataset.toolAct = "preview"
  const copyBtn = el("button", "tool-act", t("tools.copy"))
  copyBtn.type = "button"
  copyBtn.dataset.toolAct = "copy"
  const detailBtn = el("button", "tool-act", t("tools.details"))
  detailBtn.type = "button"
  detailBtn.dataset.toolAct = "detail"
  actions.append(previewBtn, copyBtn, detailBtn)
  return { actions, previewBtn, copyBtn, detailBtn }
}
function createShell(name, extraClass) {
  const root = el("div", extraClass ? `tool ${extraClass}` : "tool")
  root.dataset.state = "running"
  root.setAttribute("aria-label", t("tools.0-tool-card", [String(name || "tool")]))
  const head = el("div", "tool-head")
  const markEl = el("span", "tool-mark")
  markEl.innerHTML = dotsMarkup()
  const title = el("span", "tool-title")
  const nameEl = el("span", "tool-name", String(name || "tool"))
  const streamLabel = el("span", "tool-stream-label", "")
  title.append(nameEl, streamLabel)
  const headRight = el("span", "tool-head-right")
  const durEl = el("span", "tool-dur", "—")
  durEl.setAttribute("data-text", "—")
  const stateEl = el("span", "tool-state", t("tools.running"))
  headRight.append(durEl, stateEl)
  head.append(markEl, title, headRight)
  const body = el("div", "tool-body")
  const argsLabel = el("span", "tool-row-label", t("tools.args-label"))
  const argsLineEl = el("div", "tool-args-line")
  const argsValueEl = el("span", "tool-args-value", "")
  const argsStreamEl = el("div", "tool-stream-args thinking-viewport")
  argsStreamEl.setAttribute("aria-hidden", "true")
  argsLineEl.append(argsValueEl, argsStreamEl)
  const outLabel = el("span", "tool-row-label tool-row-label-out", t("tools.output"))
  const outRow = el("div", "tool-out-row")
  const outStreamingEl = el("span", "tool-out-streaming tool-stream-note", t("tools.generating-arguments"))
  const outDoneEl = el("span", "tool-out-done")
  const outTextEl = el("span", "tool-out-text", "")
  outDoneEl.append(outTextEl)
  const outFailEl = el("span", "tool-out-fail", "")
  outRow.append(outStreamingEl, outDoneEl, outFailEl)
  body.append(argsLabel, argsLineEl, outLabel, outRow)
  const foot = el("div", "tool-foot")
  const metaEl = el("span", "tool-meta", "")
  const { actions, previewBtn, copyBtn, detailBtn } = createActions()
  foot.append(metaEl, actions)
  root.append(head, body, foot)
  return {
    root,
    headEl: head,
    markEl,
    titleEl: title,
    nameEl,
    streamLabelEl: streamLabel,
    headRightEl: headRight,
    durEl,
    stateEl,
    bodyEl: body,
    argsLabelEl: argsLabel,
    argsLineEl,
    argsValueEl,
    argsStreamEl,
    outLabelEl: outLabel,
    outRowEl: outRow,
    outStreamingEl,
    outDoneEl,
    outTextEl,
    outFailEl,
    metaEl,
    footEl: foot,
    actionsEl: actions,
    previewBtn,
    copyBtn,
    detailBtn,
  }
}
function bindCardActions(card, shell) {
  shell.previewBtn.addEventListener("click", () => previewCard(card, shell.previewBtn))
  shell.copyBtn.addEventListener("click", () => copyCard(card, shell.copyBtn))
  shell.detailBtn.addEventListener("click", () => openToolDetail(card, shell.detailBtn))
}
function createCard(name) {
  const shell = createShell(name, "")
  const card = {
    kind: "tool",
    ...shell,
    argsEl: shell.argsValueEl,
    argsWrap: null,
    argsToggle: null,
    argsFull: null,
    argsDisclosure: null,
    argsExpanded: false,
    argsNeedsToggle: false,
    details: null,
    summary: null,
    outputDisclosure: null,
    pre: shell.outTextEl,
    outLine: shell.outTextEl,
    summaryEl: shell.outTextEl,
    previewHost: null,
    imageHost: null,
    previewSource: "",
    previewName: "",
    previewPath: "",
    imageSource: "",
    imageFile: "",
    imagePath: "",
    argsRaw: null,
    argsFullText: "",
    outputFullText: "",
    callId: "",
    callTs: null,
    resultTs: null,
    phase: "idle",
    execStartedAt: null,
    prepMs: null,
    state: "running",
    live: false,
    timerStarted: false,
    startedWall: null,
    duration: createToolDuration(shell.durEl, { now: syncedNow, ticker: timeTicker }),
  }
  bindCardActions(card, shell)
  cardOf.set(card.root, card)
  return card
}
const cardOf = new WeakMap()
function setToolOutputOpen(root, open) {
  const card = cardOf.get(root)
  if (!card) return false
  if (open === true) openToolDetail(card, card.root)
  return true
}
function appendTextWithJobLinks(parent, text) {
  const pattern = new RegExp(JOB_ID_RE.source, "gi")
  let last = 0
  let match = pattern.exec(text)
  while (match !== null) {
    if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)))
    const id = match[0]
    const span = el("button", "job-id is-link", id)
    span.type = "button"
    span.dataset.jobId = id
    span.title = t("tools.view-this-job")
    parent.appendChild(span)
    last = match.index + id.length
    match = pattern.exec(text)
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
}
function jobIdOf(data) {
  for (const candidate of [data?.id, data?.jobId, data?.job_id, data?.job]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  const text = String((data && data.output) ?? "")
  const hit = JOB_ID_RE.exec(text)
  if (hit) return hit[0]
  const loose = /\bjob[:\s#]+([A-Za-z0-9][A-Za-z0-9._-]{3,})/i.exec(text)
  return loose ? loose[1] : ""
}
function registerJob(card, id) {
  if (!id || !card.idEl) return
  card.jobId = id
  card.idEl.textContent = id
  card.idEl.title = id
  card.idEl.dataset.jobId = id
  card.idEl.classList.add("is-link")
  const cards = state.jobs.get(id)
  if (!cards) state.jobs.set(id, [card])
  else if (!cards.includes(card)) cards.push(card)
}
function measureJobTask() {}
function measureJobTasks() {
  for (const card of state.jobCards) measureJobTask(card)
}
let measureFrame = 0
function scheduleTaskMeasure() {
  if (measureFrame) return
  measureFrame = window.requestAnimationFrame(() => {
    measureFrame = 0
    measureJobTasks()
  })
}
function setJobTask(card, text) {
  card.taskEl.textContent = String(text ?? "")
  card.taskEl.title = oneLine(String(text ?? "")).slice(0, 300)
  invalidatePillAnchor()
}
function toggleJobTask(card, force) {
  if (!card) return
  openToolDetail(card, card.taskEl)
}
function outputIsTruncated(output) {
  return typeof output === "string" && output.trimStart().startsWith("…")
}
function jobDurationOf(card, job) {
  const elapsed = numberOf(job.elapsedMs)
  if (elapsed !== null && elapsed >= 0) return elapsed
  if (card.callTs !== null && card.resultTs !== null && card.resultTs >= card.callTs) return card.resultTs - card.callTs
  return null
}
function jobRunningElapsed(job) {
  const started = typeof job.startedAt === "string" && job.startedAt !== "" ? toDate(job.startedAt) : null
  const live = started ? syncedNow() - started.getTime() : Number.NaN, elapsed = numberOf(job.elapsedMs)
  return Number.isFinite(live) && live >= 0 ? live : elapsed !== null && elapsed >= 0 ? elapsed : null
}
function applyJobToCard(card, job) {
  if (!card || card.kind !== "job") return
  const jobState = job.state || "unknown"
  const mapped = jobRootState(jobState)
  paintState(card, mapped)
  card.stateEl.textContent = jobStateWord(jobState)
  if (jobState === "running" || jobState === "queued") {
    const elapsed = jobRunningElapsed(job)
    if (card.historical !== true || card.phase === "execute") {
      if (!card.timerStarted) startCardTimer(card, elapsed ?? 0)
      else if (elapsed !== null && card.duration.value !== null && Math.abs(card.duration.value - elapsed) > 1500) restartCardTimer(card, elapsed)
    } else if (elapsed !== null) {
      card.duration.set(elapsed)
    }
  } else {
    const finished = jobDurationOf(card, job)
    card.timerStarted = false
    card.phase = "done"
    card.root.dataset.phase = "done"
    if (finished !== null) {
      card.duration.finish(finished, { animate: card.historical !== true && card.live && card.duration.value !== null })
    }
    forgetToolExecution(card.callId)
  }
  if (job.task && !card.taskEl.textContent) setJobTask(card, job.task)
  if (card.truncatedEl) card.truncatedEl.hidden = !outputIsTruncated(job.output)
  if (typeof job.output === "string" && job.output.trim()) {
    card.outputFullText = job.output
    card.outTextEl.textContent = job.output.trim()
    card.outTextEl.title = oneLine(job.output).slice(0, 300)
  }
  registerJob(card, jobIdOf(job) || card.jobId)
  invalidatePillAnchor()
}
function fillJobCall(card, data, ts) {
  const args = data && data.args && typeof data.args === "object" ? data.args : null
  if (args && typeof args.task === "string" && args.task.trim()) setJobTask(card, args.task)
  const meta = []
  for (const key of ["cwd", "model", "thinking"]) {
    const value = args ? args[key] : null
    if (value === null || value === undefined || value === "") continue
    meta.push(`${key}: ${oneLine(valueText(value)).slice(0, 160)}`)
  }
  if (meta.length) card.metaEl.textContent = meta.join(" · ")
  card.argsRaw = args
  card.argsFullText = fullArgText(args && args.task ? { task: args.task } : args)
  if (data && data.callId) card.callId = String(data.callId)
  registerJob(card, jobIdOf(data))
  const callDate = toDate(ts)
  if (callDate) card.callTs = callDate.getTime()
  if (card.phase !== "execute") {
    card.phase = "prepare"
    card.root.dataset.phase = "prepare"
    setCardState(card, "streaming", t("tools.preparing"))
    card.outStreamingEl.textContent = t("tools.waiting-to-run")
    if (card.historical !== true && !card.timerStarted) startCardTimer(card)
    resumePendingExecution(card)
  }
}
function finishJobCall(card, data, ts) {
  registerJob(card, jobIdOf(data))
  if (data && data.callId) card.callId = String(data.callId)
  const end = toDate(ts)
  if (end) card.resultTs = end.getTime()
  const output = String((data && data.output) ?? "").replace(/\s+$/, "")
  card.outputFullText = output
  card.outTextEl.textContent = output.trim() ? output : t("tools.no-output")
  card.outTextEl.title = oneLine(output).slice(0, 300)
  if (card.truncatedEl) card.truncatedEl.hidden = !outputIsTruncated(output)
  if (!card.jobId) {
    const ok = !data || data.ok !== false
    const pending = pendingToolExecution(card.callId)
    const timing = pending && pending.durationMs !== undefined && (typeof data?.durationMs !== "number")
      ? { ...data, durationMs: pending.durationMs }
      : data
    setCardState(card, ok ? "ok" : "fail")
    card.phase = "done"
    card.root.dataset.phase = "done"
    card.outStreamingEl.textContent = ""
    const ms = finalToolDurationMs(card, timing, ts)
    card.timerStarted = false
    if (ms === null) card.duration.finish(null, { animate: false })
    else card.duration.finish(ms, { animate: card.historical !== true && card.live })
    forgetToolExecution(card.callId)
  }
  scheduleJobRefresh()
}
function createJobCard(name) {
  const shell = createShell(name, "job")
  const metaWrap = shell.metaEl
  const idEl = el("button", "job-id", "")
  idEl.type = "button"
  const metaEl = el("span", "job-meta", "")
  metaWrap.append(idEl, metaEl)
  shell.argsValueEl.className = "tool-args-value job-task"
  shell.outTextEl.className = "tool-out-text job-output"
  const truncatedEl = el("span", "job-truncated", t("tools.truncated"))
  truncatedEl.title = t("tools.showing-only-the-end-of-the-output-see-the-j")
  truncatedEl.hidden = true
  shell.outDoneEl.append(truncatedEl)
  const card = {
    kind: "job",
    ...shell,
    metaEl,
    metaWrap,
    idEl,
    taskEl: shell.argsValueEl,
    toggle: null,
    truncatedEl,
    pre: shell.outTextEl,
    outLine: shell.outTextEl,
    summaryEl: shell.outTextEl,
    argsEl: shell.argsValueEl,
    argsFullText: "",
    outputFullText: "",
    jobId: "",
    callId: "",
    callTs: null,
    resultTs: null,
    phase: "idle",
    execStartedAt: null,
    prepMs: null,
    taskOverflows: false,
    state: "running",
    live: false,
    timerStarted: false,
    startedWall: null,
    duration: createToolDuration(shell.durEl, { now: syncedNow, ticker: timeTicker }),
  }
  bindCardActions(card, shell)
  cardOf.set(card.root, card)
  state.jobCards.push(card)
  return card
}
function createCardFor(name) {
  return String(name || "") === "delegate" ? createJobCard(name) : createCard(name)
}
function markHistorical(card, options) {
  if (card && options && (options.historical === true || options.history === true)) card.historical = true
}
function callInto(card, data, ts, options) {
  markHistorical(card, options)
  if (card.kind === "job") fillJobCall(card, data, ts)
  else fillCall(card, data, ts)
}
function resultInto(card, data, ts, options) {
  markHistorical(card, options)
  if (card.kind === "job") finishJobCall(card, data, ts)
  else finishCard(card, data, ts)
}
function updateDuration(card) {
  if (!card || !card.duration) return
  if (card.callTs === null || card.resultTs === null) return
  card.duration.set(card.resultTs - card.callTs)
}
function fillCall(card, data, ts) {
  if (!card || card.kind !== "tool") return
  if (data && typeof data.name === "string" && data.name) {
    card.nameEl.textContent = data.name
    card.root.setAttribute("aria-label", t("tools.0-tool-card", [data.name]))
  }
  if (data && data.callId) card.callId = String(data.callId)
  const args = data ? data.args : null
  if (String(card.nameEl.textContent ?? "") === IMAGE_TOOL && args && typeof args.path === "string") {
    card.imageFile = args.path
  }
  card.argsRaw = args
  card.argsFullText = fullArgText(args)
  const line = argsLine(args)
  card.argsValueEl.textContent = line
  card.argsValueEl.title = line
  applyToolMachine(card, data)
  card.streamLabelEl.textContent = ""
  card.root.classList.remove("is-streaming")
  delete card.root.dataset.streamState
  const callDate = toDate(ts)
  if (callDate && card.callTs === null) card.callTs = callDate.getTime()
  if (card.phase === "execute") {
    setExecutionRunning(card)
  } else {
    card.phase = "prepare"
    card.root.dataset.phase = "prepare"
    setCardState(card, "streaming", t("tools.preparing"))
    card.outStreamingEl.textContent = t("tools.waiting-to-run")
    if (card.resultTs === null && card.historical !== true) startCardTimer(card)
    resumePendingExecution(card)
  }
  refreshMeta(card, args, "")
  updateDuration(card)
}

function previewToolSrc(data) {
  if (!data || typeof data !== "object") return ""
  if (data.ok === false) return ""
  const hit = PREVIEW_RECEIPT.exec(String(data.output ?? ""))
  if (hit === null) return ""
  let name = ""
  try {
    name = decodeURIComponent(hit[1])
  } catch {
    return ""
  }
  if (!PREVIEW_NAME.test(name)) return ""
  const source = `/${name}`
  return previewParse(source).ok ? source : ""
}

function previewToolPaint(card, data) {
  if (!card || card.kind !== "tool") return null
  if (String(card.nameEl.textContent ?? "") !== PREVIEW_TOOL) return null
  const source = previewToolSrc(data)
  if (source === "") return null
  const name = source.split("/").filter((part) => part !== "").pop() || source
  card.previewSource = source
  card.previewName = name
  card.previewPath = source
  card.outDoneEl.replaceChildren(artifactNode("file", name))
  card.previewBtn.hidden = false
  card.previewBtn.disabled = card.root.dataset.state !== "ok"
  card.previewBtn.setAttribute("aria-label", t("tools.preview-0", [name]))
  return card.outDoneEl
}

function imageToolReceipt(output) {
  const hit = /^attached (.+?) — you will see it/.exec(String(output ?? ""))
  return hit === null ? "" : hit[1].trim()
}

function imageToolPath(card, data) {
  const fromArgs = String(card.imageFile ?? card.imagePath ?? "").trim()
  const file = fromArgs !== "" ? fromArgs : imageToolReceipt(data && data.output)
  if (file === "" || file.length > 1024) return ""
  if (!file.startsWith("/")) return ""
  if (/[\r\n\0]/.test(file)) return ""
  return IMAGE_SUFFIX.test(file) ? file : ""
}

function imageToolSrc(file) {
  return `${IMAGE_REQUEST}${encodeURIComponent(file)}`
}

function imageToolPaint(card, data) {
  if (!card || card.kind !== "tool") return null
  if (String(card.nameEl.textContent ?? "") !== IMAGE_TOOL) return null
  if (data && data.ok === false) return null
  const file = imageToolPath(card, data)
  if (file === "") return null
  const source = imageToolSrc(file)
  card.imageSource = source
  card.imageFile = file
  card.previewName = fileLabel(file)
  card.previewPath = file
  card.outDoneEl.replaceChildren(artifactNode("image", fileLabel(file)))
  card.previewBtn.hidden = false
  card.previewBtn.disabled = card.root.dataset.state !== "ok"
  card.previewBtn.setAttribute("data-preview-image-url", source)
  card.previewBtn.setAttribute("aria-label", t("tools.preview-0", [fileLabel(file)]))
  return card.outDoneEl
}

function finishCard(card, data, ts) {
  if (!card || card.kind !== "tool") return
  if (data && data.callId && !card.callId) card.callId = String(data.callId)
  const ok = !data || data.ok !== false
  applyToolMachine(card, data)
  setCardState(card, ok ? "ok" : "fail")
  card.phase = "done"
  card.root.dataset.phase = "done"
  delete card.root.dataset.streamState
  card.outStreamingEl.textContent = ""
  const end = toDate(ts)
  if (end) card.resultTs = end.getTime()
  const output = String((data && data.output) ?? "").replace(/\s+$/, "")
  card.outputFullText = output
  const empty = output.trim() === ""
  card.outFailEl.textContent = empty ? t("tools.no-output") : output
  card.outTextEl.textContent = empty ? t("tools.no-output") : output
  card.outTextEl.title = oneLine(output).slice(0, 300)
  card.outDoneEl.replaceChildren(card.outTextEl)
  previewToolPaint(card, data)
  imageToolPaint(card, data)
  refreshMeta(card, card.argsRaw, output)
  const pending = pendingToolExecution(card.callId)
  const timing = pending && pending.durationMs !== undefined && (typeof data?.durationMs !== "number")
    ? { ...data, durationMs: pending.durationMs }
    : data
  const ms = finalToolDurationMs(card, timing, ts)
  const animated =
    card.historical !== true &&
    card.timerStarted === true &&
    card.live === true &&
    card.duration.value !== null &&
    card.startedWall !== null &&
    card.resultTs !== null &&
    card.resultTs >= card.startedWall
  card.timerStarted = false
  if (ms === null) card.duration.finish(null, { animate: false })
  else card.duration.finish(ms, { animate: animated })
  forgetToolExecution(card.callId)
  card.root.setAttribute("aria-busy", "false")
}

function fileLabel(file) {
  return (typeof attachmentDisplayName === "function" ? attachmentDisplayName(file) : "") || String(file).split("/").pop() || String(file)
}

function fileChip(file, bytes) {
  const label = fileLabel(file)
  const size = Number(bytes)
  const share =
    Number.isFinite(size) && size > 0
      ? size >= 1048576
        ? `${Math.round(size / 1048576)} MB`
        : size >= 1024
          ? `${Math.round(size / 1024)} KB`
          : `${Math.round(size)} B`
      : ""
  const chip = el("span", "user-file", share === "" ? label : `${label} · ${share}`)
  chip.title = label !== (String(file).split("/").pop() || String(file)) ? label : String(file)
  return chip
}

function invalidAttachmentChip(raw) {
  const chip = el("span", "user-file is-invalid", t("tools.invalid-attachment-marker"))
  chip.title = String(raw ?? "")
  return chip
}

function imageThumb(file, bytes, options) {
  const raw = String(file ?? "")
  if (raw.startsWith("[image:") || raw.startsWith("[file:")) return invalidAttachmentChip(raw)
  if (typeof videoName === "function" && videoName(file)) return videoThumb(file)
  if (!imageName(file)) return fileChip(file, bytes)
  const link = el("a", "user-image")
  link.href = mediaUrl(file)
  link.target = "_blank"
  link.rel = "noopener"
  link.title = fileLabel(file) !== (String(file).split("/").pop() || String(file)) ? fileLabel(file) : String(file)
  link.setAttribute("aria-label", fileLabel(file))
  const img = document.createElement("img")
  img.alt = t("tools.image")
  const lazy = Boolean(options && options.lazy === true)
  img.loading = lazy ? "lazy" : "eager"
  img.setAttribute("loading", lazy ? "lazy" : "eager")
  img.decoding = "async"
  img.setAttribute("decoding", "async")
  const meta = typeof attachmentMeta === "function" ? attachmentMeta(file) : undefined
  if (meta && meta.width > 0 && meta.height > 0) {
    img.width = meta.width
    img.height = meta.height
    img.setAttribute("width", String(meta.width))
    img.setAttribute("height", String(meta.height))
    const srcset = `${link.href}?w=386 386w, ${link.href}?w=772 772w`
    const sizes = "(max-width: 919px) calc(100vw - 48px), 320px"
    img.srcset = srcset
    img.setAttribute("srcset", srcset)
    img.sizes = sizes
    img.setAttribute("sizes", sizes)
    fitImageBox(link, meta)
  }
  img.addEventListener("load", () => link.classList.add("is-loaded"), { once: true })
  img.addEventListener("error", () => link.replaceWith(fileChip(file, bytes)), { once: true })
  img.src = link.href
  link.appendChild(img)
  return link
}

export {
  ARG_PRIORITY,
  argsLine,
  formatToolDuration,
  createCard,
  cardOf,
  setCardStreaming,
  setToolOutputOpen,
  appendTextWithJobLinks,
  createJobCard,
  registerJob,
  measureJobTask,
  measureJobTasks,
  scheduleTaskMeasure,
  setJobTask,
  toggleJobTask,
  outputIsTruncated,
  applyJobToCard,
  fillJobCall,
  createCardFor,
  callInto,
  resultInto,
  updateDuration,
  fillCall,
  finishCard,
  applyToolExecutionFrame,
  fileLabel,
  fileChip,
  invalidAttachmentChip,
  imageThumb,
  imageToolSrc,
  previewToolSrc,
}

export function wireCards(deps) {
  ({ invalidatePillAnchor, badgeText, scheduleJobRefresh } = deps)
}
