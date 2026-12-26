import { t, onLocaleChange } from "./i18n.js"
import { messageOf, request } from "./api.js"
import { callInto, createCard, createCardFor, resultInto, setToolOutputOpen } from "./cards.js"
import { chipToneOf } from "./chip.js"
import { clearJobTranscript, hasJobTranscript, jobTranscriptHasMore, jobTranscriptLatestSeq, jobTranscriptOf, loadEarlierJobTranscript, paintJobTranscript } from "./job-transcript.js"
import { renderProse } from "./prose.js"
import { clearLoading } from "./skeleton.js"
import { paintJobDetailSkeleton } from "./detail-skeleton.js"
import { THINKING_LABEL_SETTLED, thinkingBlock } from "./thinking.js"
import { absoluteTime, queueWaitLabel } from "./time-format.js"
import { el, retryButton, setBusy } from "./web-utils.js"
import { closeDetail, detailPage, openDetail } from "./work.js"

const JOB_API = "/api/v1/jobs/"
const JOB_CONTINUE_ACTION = "/continue"
let JOB_CONTINUE_EMPTY = t("job.please-enter-what-it-should-do-next-first")
onLocaleChange(() => { JOB_CONTINUE_EMPTY = t("job.please-enter-what-it-should-do-next-first") })
let JOB_CONTINUE_FAILED = t("job.continue-failed")
onLocaleChange(() => { JOB_CONTINUE_FAILED = t("job.continue-failed") })
const JOB_CONTINUE_BUSY_STATES = ["running", "queued"]
const JOB_DETAIL_POLL_MS = 2000
const JOB_DETAIL_RETRY_MS = 10000
const JOB_DETAIL_TRANSCRIPT_OVERLAP = 16
let JOB_DETAIL_LOG_ERROR = t("job.failed-to-load-job-log")
onLocaleChange(() => { JOB_DETAIL_LOG_ERROR = t("job.failed-to-load-job-log") })
const TOOL_CALL_MARK = "→ "
const TOOL_RESULT_MARK = "← "
const THINKING_MARK = "thinking: "
const ASSISTANT_MARK = "assistant: "
const STEER_MARK = "↪ "
const CTRL_MARK = "ctrl: "
let LOG_EMPTY = t("job.no-output-yet")
onLocaleChange(() => { LOG_EMPTY = t("job.no-output-yet") })
const ASSISTANT_CONT = "  "
const ASSISTANT_HEADING_CHARS = 120
let TASK_MORE_OPEN = t("focus.collapse")
onLocaleChange(() => { TASK_MORE_OPEN = t("focus.collapse") })
let TASK_MORE_CLOSED = t("job.expand-full-text")
onLocaleChange(() => { TASK_MORE_CLOSED = t("job.expand-full-text") })

let detailJobId = ""
let detailTimer = 0
let detailReturn = null
let detailTail = ""
let detailText = ""
let detailLoadedChars = 0
let detailOlder = false
let detailEarlierButton = null
let detailTaskOpen = false
let detailTaskOverflow = false
let detailRunning = false
let detailHeaderKey = ""

function detailEls() {
  return {
    badge: document.getElementById("job-detail-badge"),
    task: document.getElementById("job-detail-task"),
    taskMore: document.getElementById("job-detail-task-more"),
    meta: document.getElementById("job-detail-meta"),
    lines: document.getElementById("job-detail-lines"),
    hint: document.getElementById("job-detail-hint"),
    focus: document.getElementById("job-detail-focus"),
    log: document.getElementById("job-detail-log"),
    continueBox: document.getElementById("job-detail-continue"),
    continueInput: document.getElementById("job-detail-continue-input"),
    continueNote: document.getElementById("job-detail-continue-note"),
    continueSend: document.getElementById("job-detail-continue-send"),
  }
}

function clearDetailState() {
  detailJobId = ""
  detailReturn = null
  detailRunning = false
  detailHeaderKey = ""
  clearJobTranscript()
  window.clearTimeout(detailTimer)
  detailTimer = 0
}

function detailHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

export function isJobDetailOpen() {
  return detailPage() === "job"
}

export function closeJobDetail() {
  if (!isJobDetailOpen()) return false
  return closeDetail()
}

function showDetailFocus(els, returnTo) {
  if (!els.focus) return
  if (!returnTo || returnTo.kind !== "focus" || !returnTo.id) {
    els.focus.hidden = true
    els.focus.textContent = ""
    els.focus.dataset.id = ""
    return
  }
  els.focus.hidden = false
  els.focus.dataset.id = returnTo.id
  els.focus.textContent = t("job.belongs-to-focus-0", [returnTo.id])
}

function earlierButton() {
  if (detailEarlierButton !== null) return detailEarlierButton
  detailEarlierButton = el("button", "ui-retry", t("job.load-earlier"))
  detailEarlierButton.type = "button"
  detailEarlierButton.addEventListener("click", () => void loadEarlierJobLog())
  return detailEarlierButton
}

function paintLogHint(els, hasMore, note) {
  els.hint.replaceChildren()
  els.hint.textContent = note ? note : hasMore ? t("job.showing-end-only") : ""
  if (hasMore) els.hint.append(earlierButton())
}

function toolCallOf(line) {
  const body = line.trim()
  if (body === "") return null
  const split = body.indexOf(": ")
  const name = split < 0 ? body : body.slice(0, split).trim()
  if (name === "") return null
  return { name, summary: split < 0 ? "" : body.slice(split + 2).trim() }
}

function toolArgsOf(name, summary) {
  const raw = String(summary ?? "").trim()
  if (raw === "") return {}
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {
      return name === "bash" ? { command: raw } : raw
    }
  }
  return name === "bash" ? { command: raw } : raw
}

function toolCardOf(name) {
  return name === "delegate" ? createCard(name) : createCardFor(name)
}

function headingSplit(line) {
  const prefix = /^#{1,6}\s/.exec(line)
  if (prefix === null || line.length <= ASSISTANT_HEADING_CHARS) return line
  const rest = line.slice(prefix[0].length)
  const cut = /[）)。]/.exec(rest.slice(0, ASSISTANT_HEADING_CHARS))
  if (cut === null) return line
  const at = prefix[0].length + cut.index + 1
  return `${line.slice(0, at)}\n\n${line.slice(at).trim()}`
}

function legacyBreaks(part) {
  return part
    .replace(/\s+(FOCUS_OUTCOME(?:_JSON)?:)/g, "\n\n$1")
    .replace(/。(?=[^\s\"）)])/g, "。\n")
    .replace(/；(?=\S)/g, "；\n")
    .replace(/(exit=\d+|http=\d+)、/g, "$1、\n")
    .replace(/\",\"/g, '\",\n\"')
}

function assistantProse(text) {
  const source = String(text ?? "")
  if (source.includes("\n")) return source
  if (source.length < 160) return source
  const headed = /^#{1,6}\s/.test(source)
  const body = headed
    ? source.replace(/\s+(#{1,6}\s)/g, "\n\n$1").replace(/\s+-\s+/g, "\n- ")
    : source
  return body
    .split("\n")
    .map(headingSplit)
    .join("\n")
    .split("`")
    .map((part, index) => (index % 2 === 1 ? part : legacyBreaks(part)))
    .join("`")
}

function assistantNode(text) {
  const row = el("div", "row-body row-agent job-detail-entry")
  const prose = el("div", "prose")
  renderProse(prose, assistantProse(text))
  row.appendChild(prose)
  return row
}

function thinkingNode(text) {
  const row = el("div", "row-body row-agent job-detail-entry")
  row.appendChild(thinkingBlock(text, THINKING_LABEL_SETTLED).block)
  return row
}

function steerNode(text) {
  const row = el("div", "row-system job-detail-entry")
  const line = el("p", "system-text")
  line.append(el("span", "system-mark"), el("span", null, text))
  row.appendChild(line)
  return row
}

function ctrlNode(text) {
  const row = el("div", "err-line job-detail-entry")
  row.append(el("span", "err-mark", "!"), el("span", "err-text", text))
  return row
}

function timelineNodes(log) {
  const text = String(log ?? "").replace(/\r\n?/g, "\n")
  const nodes = []
  const pending = []
  let block = null
  const flush = () => {
    if (block === null) return
    const body = block.join("\n").trim()
    block = null
    if (body !== "") nodes.push(assistantNode(body))
  }
  for (const line of text.split("\n")) {
    if (block !== null) {
      if (line.startsWith(ASSISTANT_CONT)) {
        block.push(line.slice(ASSISTANT_CONT.length))
        continue
      }
      flush()
    }
    if (line.startsWith(TOOL_CALL_MARK)) {
      const call = toolCallOf(line.slice(TOOL_CALL_MARK.length))
      if (call !== null) {
        const card = toolCardOf(call.name)
        callInto(card, { name: call.name, args: toolArgsOf(call.name, call.summary) }, undefined)
        pending.push(card)
        nodes.push(card.root)
        continue
      }
    }
    if (line.startsWith(TOOL_RESULT_MARK)) {
      const output = line.slice(TOOL_RESULT_MARK.length).trim()
      const card = pending.shift()
      if (card !== undefined) {
        resultInto(card, { ok: true, output }, undefined)
      } else {
        const orphan = createCard("tool")
        resultInto(orphan, { name: "tool", ok: true, output }, undefined)
        nodes.push(orphan.root)
      }
      continue
    }
    if (line.startsWith(THINKING_MARK)) {
      const body = line.slice(THINKING_MARK.length).trim()
      if (body !== "") nodes.push(thinkingNode(body))
      continue
    }
    if (line.startsWith(ASSISTANT_MARK)) {
      const body = line.slice(ASSISTANT_MARK.length).trim()
      if (body !== "") block = [body]
      continue
    }
    if (line.startsWith(STEER_MARK)) {
      const body = line.slice(STEER_MARK.length).trim()
      if (body !== "") nodes.push(steerNode(body))
      continue
    }
    if (line.startsWith(CTRL_MARK)) {
      const body = line.slice(CTRL_MARK.length).trim()
      if (body !== "") nodes.push(ctrlNode(body))
      continue
    }
    if (line.trim() === "") continue
    nodes.push(el("p", "job-detail-line", line))
  }
  flush()
  if (nodes.length === 0) nodes.push(el("p", "job-detail-line is-empty", LOG_EMPTY))
  return nodes
}

function openToolIndexes(root) {
  const open = new Set()
  if (!root || typeof root.querySelectorAll !== "function") return open
  const cards = root.querySelectorAll(".tool")
  for (let index = 0; index < cards.length; index += 1) {
    const details = cards[index].querySelector(".tool-out")
    if (details !== null && details !== undefined && details.getAttribute("data-disclosure-open") === "true") open.add(index)
  }
  return open
}

function restoreToolOpen(root, open) {
  if (!open || open.size === 0) return
  const cards = root.querySelectorAll(".tool")
  for (let index = 0; index < cards.length; index += 1) {
    const shouldOpen = open.has(index)
    if (!shouldOpen) continue
    setToolOutputOpen(cards[index], true)
  }
}

function renderTimeline(els, text, keepOpen) {
  const open = keepOpen === true ? openToolIndexes(els.log) : null
  els.log.replaceChildren(...timelineNodes(text))
  if (open !== null) restoreToolOpen(els.log, open)
}

function paintJobLog(els, log) {
  detailTail = log
  detailText = log
  detailLoadedChars = log.length
  detailOlder = false
  renderTimeline(els, log, true)
}

function isContinuableState(state) {
  return state !== "" && !JOB_CONTINUE_BUSY_STATES.includes(state)
}

function continueReasonOf(error) {
  const body = error && typeof error.data === "object" && error.data !== null ? error.data : {}
  const said = [body.error, body.reason].find((value) => typeof value === "string" && value.trim() !== "")
  if (said !== undefined) return said.trim()
  const message = messageOf(error).trim()
  return message === "" ? JOB_CONTINUE_FAILED : t("format.colon", [JOB_CONTINUE_FAILED, message])
}

function paintJobContinueNote(note, text) {
  if (!note) return
  note.hidden = text === ""
  note.textContent = text
}

function fillJobDetailContinue(els, state) {
  const box = els.continueBox
  if (!box) return
  const usable = isContinuableState(state)
  box.hidden = !usable
  if (!usable) paintJobContinueNote(els.continueNote, "")
}

async function submitJobContinue() {
  const jobId = detailJobId
  if (jobId === "") return
  const els = detailEls()
  const input = els.continueInput
  const message = input ? String(input.value || "").trim() : ""
  if (message === "") {
    paintJobContinueNote(els.continueNote, JOB_CONTINUE_EMPTY)
    return
  }
  paintJobContinueNote(els.continueNote, "")
  setBusy(els.continueSend, true)
  let reply
  try {
    reply = await request(JOB_API + encodeURIComponent(jobId) + JOB_CONTINUE_ACTION, {
      method: "POST",
      body: { message },
    })
  } catch (error) {
    setBusy(els.continueSend, false)
    if (detailJobId !== jobId) return
    paintJobContinueNote(els.continueNote, continueReasonOf(error))
    return
  }
  setBusy(els.continueSend, false)
  if (detailJobId !== jobId) return
  const next = reply && typeof reply.id === "string" ? reply.id : ""
  if (next === "") return
  openJobDetail(next, detailReturn)
}

function taskOverflows(task) {
  const client = Number(task.clientHeight) || 0
  const scroll = Number(task.scrollHeight) || 0
  return client > 0 && scroll > client + 1
}

function paintTaskMore(els) {
  const more = els.taskMore
  if (!more) return
  more.textContent = detailTaskOpen ? TASK_MORE_OPEN : TASK_MORE_CLOSED
  more.hidden = !detailTaskOverflow
}

function paintJobTask(els, text) {
  const task = els.task
  if (!task) return
  if (task.classList) task.classList.remove("is-skeleton")
  if (typeof task.replaceChildren === "function") task.replaceChildren()
  task.textContent = text
  if (task.classList) task.classList.toggle("is-expanded", detailTaskOpen)
  if (!detailTaskOpen) detailTaskOverflow = taskOverflows(task)
  paintTaskMore(els)
}

function toggleJobTask() {
  const els = detailEls()
  if (!els.task) return
  detailTaskOpen = !detailTaskOpen
  if (els.task.classList) els.task.classList.toggle("is-expanded", detailTaskOpen)
  if (!detailTaskOpen) detailTaskOverflow = taskOverflows(els.task)
  paintTaskMore(els)
}

function jobDetailHost() {
  return typeof document === "undefined" ? null : document.getElementById("job-detail")
}

function clearJobDetailSkeletonShapes(els) {
  if (els.badge && els.badge.classList) els.badge.classList.remove("is-skeleton")
  if (els.task && els.task.classList && els.task.classList.contains("is-skeleton")) {
    els.task.classList.remove("is-skeleton")
    els.task.replaceChildren()
    els.task.textContent = ""
  }
  if (els.meta && els.meta.querySelectorAll) {
    if (els.meta.querySelectorAll(".skeleton-line").length > 0) els.meta.replaceChildren()
  }
}

function jobHeaderKeyOf(job, detail, hasTranscript) {
  const lines = detail.lines ? t("job.log") + detail.lines + t("job.lines") : t("detail-skeleton.logs")
  const elapsed = job.elapsedMs ? Math.round(job.elapsedMs / 1000) + "s" : "—"
  return [
    job.id ?? "",
    job.state ?? "",
    job.code === undefined || job.code === null ? "" : String(job.code),
    job.task ?? "",
    queueWaitLabel(job),
    elapsed,
    absoluteTime(job.startedAt) || "—",
    lines,
    hasTranscript
      ? "t"
      : ["l", detail.truncated === true ? "1" : "0", detail.hasMore === true ? "1" : "0"].join(":"),
  ].join("\u001f")
}

function fillJobDetail(els, detail) {
  const job = detail.job || {}
  const state = job.state || ""
  const transcript = jobTranscriptOf(detail)
  const headerKey = jobHeaderKeyOf(job, detail, transcript !== null)
  if (headerKey !== detailHeaderKey) {
    clearLoading(jobDetailHost())
    if (els.badge.classList) els.badge.classList.remove("is-skeleton")
    els.badge.textContent = job.code === undefined || job.code === null ? state : state + " " + job.code
    els.badge.dataset.state = state
    els.badge.dataset.chip = chipToneOf(state)
    paintJobTask(els, job.task || "")
    els.meta.replaceChildren()
    const rows = [
      [t("focus.status"), state],
      [t("job.queue"), queueWaitLabel(job)],
      [t("focus.duration"), job.elapsedMs ? Math.round(job.elapsedMs / 1000) + "s" : "—"],
      [t("job.started"), absoluteTime(job.startedAt) || "—"],
      [t("job.exit-code"), job.code === undefined || job.code === null ? "—" : String(job.code)],
    ]
    for (const [key, value] of rows) {
      const dt = el("dt", "", key)
      const dd = el("dd", "", value)
      els.meta.append(dt, dd)
    }
    fillJobDetailContinue(els, state)
    els.lines.textContent = detail.lines ? t("job.log") + detail.lines + t("job.lines") : t("detail-skeleton.logs")
    detailHeaderKey = headerKey
  }
  if (transcript !== null) {
    const stick = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 24
    const outcome = paintJobTranscript(els, typeof job.id === "string" && job.id !== "" ? job.id : detailJobId, transcript, stick)
    if (outcome !== "skip") {
      const stale = outcome === "stale"
      const hasMore = jobTranscriptHasMore()
      paintLogHint(els, hasMore, stale && !stick ? t("job.chat-updated-jumped-to-the-bottom") : hasMore ? t("job.showing-recent-chat-only") : "")
      if (stick || stale) els.log.scrollTop = els.log.scrollHeight
    }
    return
  }
  clearJobTranscript()
  const log = String(detail.log || "")
  const stick = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 24
  const changed = log !== detailTail
  if (detailOlder && !changed) {
    if (stick) els.log.scrollTop = els.log.scrollHeight
    return
  }
  if (!detailOlder && !changed && detailTail !== "") {
    if (stick) els.log.scrollTop = els.log.scrollHeight
    return
  }
  const stale = detailOlder && changed
  paintLogHint(els, detail.truncated === true, stale && !stick ? t("job.log-updated-jumped-to-end") : "")
  paintJobLog(els, log)
  if (stick || stale) els.log.scrollTop = els.log.scrollHeight
}

async function loadEarlierJobLog() {
  const jobId = detailJobId
  if (jobId === "") return
  const els = detailEls()
  if (hasJobTranscript()) {
    try {
      await loadEarlierJobTranscript(els, jobId, (hasMore, note) => paintLogHint(els, hasMore, note))
    } catch {
      if (detailJobId === jobId) showJobDetailLogError(els)
    }
    return
  }
  let tail
  let older
  try {
    tail = await request(JOB_API + encodeURIComponent(jobId))
    if (detailJobId !== jobId) return
    if (String(tail.log || "") !== detailTail) {
      fillJobDetail(els, tail)
      return
    }
    older = await request(JOB_API + encodeURIComponent(jobId) + "?offset=" + detailLoadedChars)
  } catch {
    if (detailJobId === jobId) showJobDetailLogError(els)
    return
  }
  if (detailJobId !== jobId) return
  const chunk = String(older.log || "")
  paintLogHint(els, older.hasMore === true)
  if (chunk === "") return
  const height = els.log.scrollHeight
  const top = els.log.scrollTop
  detailText = chunk + detailText
  detailLoadedChars = detailText.length
  detailOlder = true
  renderTimeline(els, detailText, false)
  els.log.scrollTop = els.log.scrollHeight - height + top
}

function armJobDetailPoll(delay) {
  window.clearTimeout(detailTimer)
  const armed = detailJobId !== "" && delay > 0 && isJobDetailOpen() && !detailHidden()
  detailTimer = armed ? window.setTimeout(() => void refreshJobDetail(), delay) : 0
}

function showJobDetailLogError(els) {
  clearLoading(jobDetailHost())
  clearJobDetailSkeletonShapes(els)
  if (els.log.querySelector(".ui-retry") !== null) return
  clearJobTranscript()
  detailHeaderKey = ""
  detailTail = ""
  detailText = ""
  detailLoadedChars = 0
  detailOlder = false
  els.log.replaceChildren(el("span", null, JOB_DETAIL_LOG_ERROR), retryButton(() => void refreshJobDetail()))
}

async function refreshJobDetail() {
  if (detailJobId === "") return false
  if (detailHidden() || !isJobDetailOpen()) {
    window.clearTimeout(detailTimer)
    detailTimer = 0
    return false
  }
  const jobId = detailJobId
  const els = detailEls()
  let delay = 0
  let ok = false
  try {
    const query = hasJobTranscript() ? `?transcriptSince=${Math.max(0, (jobTranscriptLatestSeq() ?? 0) - JOB_DETAIL_TRANSCRIPT_OVERLAP)}` : ""
    const detail = await request(JOB_API + encodeURIComponent(jobId) + query)
    if (detailJobId !== jobId) return false
    fillJobDetail(els, detail)
    const state = detail.job && detail.job.state
    detailRunning = state === "running"
    delay = detailRunning ? JOB_DETAIL_POLL_MS : 0
    ok = true
  } catch (error) {
    if (detailJobId !== jobId) return false
    if (error && error.status === 304) {
      delay = detailRunning ? JOB_DETAIL_POLL_MS : 0
      ok = true
    } else {
      detailRunning = false
      showJobDetailLogError(els)
      delay = JOB_DETAIL_RETRY_MS
    }
  } finally {
    if (detailJobId === jobId) armJobDetailPoll(delay)
  }
  return ok
}

export function openJobDetail(id, returnTo) {
  const jobId = String(id || "").trim()
  if (jobId === "") return false
  detailJobId = jobId
  detailReturn = returnTo && returnTo.kind === "focus" && returnTo.id ? { kind: "focus", id: String(returnTo.id) } : null
  const els = detailEls()
  if (!els.log) return false
  if (!paintJobDetailSkeleton()) return false
  detailTaskOpen = false
  detailTaskOverflow = false
  showDetailFocus(els, detailReturn)
  if (els.continueBox) els.continueBox.hidden = true
  if (els.continueNote) {
    els.continueNote.hidden = true
    els.continueNote.textContent = ""
  }
  if (els.continueInput) els.continueInput.value = ""
  detailTail = ""
  detailText = ""
  detailLoadedChars = 0
  detailOlder = false
  detailRunning = false
  detailHeaderKey = ""
  clearJobTranscript()
  window.clearTimeout(detailTimer)
  detailTimer = 0
  openDetail("job", jobId, clearDetailState)
  return refreshJobDetail()
}

function onJobDetailVisibilityChange() {
  if (detailHidden()) {
    window.clearTimeout(detailTimer)
    detailTimer = 0
    return
  }
  if (detailJobId !== "" && isJobDetailOpen()) void refreshJobDetail()
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", onJobDetailVisibilityChange)
}

const continueSend = document.getElementById("job-detail-continue-send")
if (continueSend) continueSend.addEventListener("click", () => void submitJobContinue())

const taskMore = document.getElementById("job-detail-task-more")
if (taskMore) taskMore.addEventListener("click", toggleJobTask)
