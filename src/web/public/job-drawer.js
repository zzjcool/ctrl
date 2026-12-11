import { messageOf, request } from "./api.js"
import { chipToneOf } from "./chip.js"
import { createOverlay } from "./overlay.js"
import { logSkeleton, skeletonBox } from "./skeleton.js"
import { absoluteTime, queueWaitLabel } from "./time-format.js"
import { el, retryButton, setBusy } from "./web-utils.js"

const JOB_DRAWER_API = "/api/v1/jobs/"
const JOB_CONTINUE_ACTION = "/continue"
const JOB_CONTINUE_EMPTY = "先写要它接着做什么"
const JOB_CONTINUE_FAILED = "继续失败"
const JOB_CONTINUE_BUSY_STATES = ["running", "queued"]
const JOB_DRAWER_POLL_MS = 2000
const JOB_DRAWER_RETRY_MS = 10000
const JOB_DRAWER_LOG_ERROR = "读不到这个 job 的日志"
const TOOL_LIST_MAX = 20
const TOOL_ARGS_CHARS = 64
const TOOL_LINE = /^→ (.+)$/gm

let drawerJobId = ""
let drawerTimer = 0
let drawerReturn = null
let drawerOverlay = null
let drawerTail = ""
let drawerLoadedChars = 0
let drawerOlder = false
let drawerEarlierButton = null

function drawerEls() {
  return {
    root: document.getElementById("job-drawer"),
    backdrop: document.getElementById("job-drawer-backdrop"),
    close: document.getElementById("job-drawer-close"),
    title: document.getElementById("job-drawer-title"),
    badge: document.getElementById("job-drawer-badge"),
    task: document.getElementById("job-drawer-task"),
    meta: document.getElementById("job-drawer-meta"),
    tools: document.getElementById("job-drawer-tools"),
    lines: document.getElementById("job-drawer-lines"),
    hint: document.getElementById("job-drawer-hint"),
    focus: document.getElementById("job-drawer-focus"),
    log: document.getElementById("job-drawer-log"),
    continueBox: document.getElementById("job-drawer-continue"),
    continueInput: document.getElementById("job-drawer-continue-input"),
    continueNote: document.getElementById("job-drawer-continue-note"),
    continueSend: document.getElementById("job-drawer-continue-send"),
  }
}

function jobDrawerOverlay() {
  if (drawerOverlay !== null) return drawerOverlay
  drawerOverlay = createOverlay({
    doc: typeof document === "undefined" ? null : document,
    surface: () => drawerEls().root,
    scrim: () => drawerEls().backdrop,
    onClose: () => {
      drawerJobId = ""
      drawerReturn = null
      window.clearTimeout(drawerTimer)
      drawerTimer = 0
    },
  })
  return drawerOverlay
}

export function isJobDrawerOpen() {
  return drawerOverlay !== null && drawerOverlay.isOpen()
}

export function closeJobDrawer() {
  if (drawerOverlay === null) return false
  return drawerOverlay.close()
}

function showDrawerFocus(els, returnTo) {
  if (!els.focus) return
  if (!returnTo || returnTo.kind !== "focus" || !returnTo.id) {
    els.focus.hidden = true
    els.focus.textContent = ""
    els.focus.dataset.id = ""
    return
  }
  els.focus.hidden = false
  els.focus.dataset.id = returnTo.id
  els.focus.textContent = `属于 focus ${returnTo.id}`
}

function earlierButton() {
  if (drawerEarlierButton !== null) return drawerEarlierButton
  drawerEarlierButton = el("button", "ui-retry", "加载更早")
  drawerEarlierButton.type = "button"
  drawerEarlierButton.addEventListener("click", () => void loadEarlierJobLog())
  return drawerEarlierButton
}

function paintLogHint(els, hasMore, note) {
  els.hint.replaceChildren()
  els.hint.textContent = note ? note : hasMore ? "只显示末尾" : ""
  if (hasMore) els.hint.append(earlierButton())
}

function paintJobLog(els, log) {
  drawerTail = log
  drawerLoadedChars = log.length
  drawerOlder = false
  els.log.replaceChildren()
  els.log.textContent = log === "" ? "(还没有输出)" : log
}

function toolCallsOf(log) {
  const text = String(log ?? "").replace(/\r\n?/g, "\n")
  const calls = []
  for (const match of text.matchAll(TOOL_LINE)) {
    const body = match[1].trim()
    const split = body.indexOf(": ")
    const name = split < 0 ? body : body.slice(0, split).trim()
    if (name === "") continue
    calls.push({ name, args: split < 0 ? "" : body.slice(split + 2).trim() })
  }
  return calls
}

function toolRowEl(call) {
  const row = el("div", "job-drawer-tool")
  const args = call.args.length > TOOL_ARGS_CHARS ? `${call.args.slice(0, TOOL_ARGS_CHARS)}…` : call.args
  row.append(el("span", "job-drawer-tool-name", call.name), el("span", "job-drawer-tool-args", args))
  if (call.args !== "") row.title = call.args
  return row
}

function fillJobDrawerTools(els, log) {
  const box = els.tools
  if (!box) return
  const calls = toolCallsOf(log).reverse()
  if (calls.length === 0) {
    box.replaceChildren()
    box.hidden = true
    return
  }
  box.hidden = false
  const shown = calls.slice(0, TOOL_LIST_MAX)
  const nodes = shown.map(toolRowEl)
  const more = calls.length - shown.length
  if (more > 0) nodes.push(el("p", "job-drawer-tool-more", `还有 ${more} 次调用`))
  box.replaceChildren(...nodes)
}

function isContinuableState(state) {
  return state !== "" && !JOB_CONTINUE_BUSY_STATES.includes(state)
}

function continueReasonOf(error) {
  const body = error && typeof error.data === "object" && error.data !== null ? error.data : {}
  const said = [body.error, body.reason].find((value) => typeof value === "string" && value.trim() !== "")
  if (said !== undefined) return said.trim()
  const message = messageOf(error).trim()
  return message === "" ? JOB_CONTINUE_FAILED : JOB_CONTINUE_FAILED + "：" + message
}

function paintJobContinueNote(note, text) {
  if (!note) return
  note.hidden = text === ""
  note.textContent = text
}

function fillJobDrawerContinue(els, state) {
  const box = els.continueBox
  if (!box) return
  const usable = isContinuableState(state)
  box.hidden = !usable
  if (!usable) paintJobContinueNote(els.continueNote, "")
}

async function submitJobContinue() {
  const jobId = drawerJobId
  if (jobId === "") return
  const els = drawerEls()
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
    reply = await request(JOB_DRAWER_API + encodeURIComponent(jobId) + JOB_CONTINUE_ACTION, {
      method: "POST",
      body: { message },
    })
  } catch (error) {
    setBusy(els.continueSend, false)
    if (drawerJobId !== jobId) return
    paintJobContinueNote(els.continueNote, continueReasonOf(error))
    return
  }
  setBusy(els.continueSend, false)
  if (drawerJobId !== jobId) return
  const next = reply && typeof reply.id === "string" ? reply.id : ""
  if (next === "") return
  openJobDrawer(next, drawerReturn)
}

function fillJobDrawer(els, detail) {
  const job = detail.job || {}
  els.title.textContent = job.id || drawerJobId
  showDrawerFocus(els, drawerReturn)
  const state = job.state || ""
  els.badge.textContent = job.code === undefined || job.code === null ? state : state + " " + job.code
  els.badge.dataset.state = state
  els.badge.dataset.chip = chipToneOf(state)
  els.task.textContent = job.task || ""
  els.meta.replaceChildren()
  const rows = [
    ["状态", state],
    ["排队", queueWaitLabel(job)],
    ["耗时", job.elapsedMs ? Math.round(job.elapsedMs / 1000) + "s" : "—"],
    ["开始", absoluteTime(job.startedAt) || "—"],
    ["退出码", job.code === undefined || job.code === null ? "—" : String(job.code)],
  ]
  for (const [key, value] of rows) {
    const dt = el("dt", "", key)
    const dd = el("dd", "", value)
    els.meta.append(dt, dd)
  }
  fillJobDrawerContinue(els, state)
  els.lines.textContent = detail.lines ? "日志 " + detail.lines + " 行" : "日志"
  const log = String(detail.log || "")
  fillJobDrawerTools(els, log)
  const stick = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 24
  const changed = drawerOlder && log !== drawerTail
  if (drawerOlder && !changed && !stick) return
  paintLogHint(els, detail.truncated === true, changed && !stick ? "日志有更新，已回到末尾" : "")
  paintJobLog(els, log)
  if (stick) els.log.scrollTop = els.log.scrollHeight
}

async function loadEarlierJobLog() {
  const jobId = drawerJobId
  if (jobId === "") return
  const els = drawerEls()
  let tail
  let older
  try {
    tail = await request(JOB_DRAWER_API + encodeURIComponent(jobId))
    if (drawerJobId !== jobId) return
    if (String(tail.log || "") !== drawerTail) {
      fillJobDrawer(els, tail)
      return
    }
    older = await request(JOB_DRAWER_API + encodeURIComponent(jobId) + "?offset=" + drawerLoadedChars)
  } catch {
    if (drawerJobId === jobId) showJobDrawerLogError(els)
    return
  }
  if (drawerJobId !== jobId) return
  const chunk = String(older.log || "")
  paintLogHint(els, older.hasMore === true)
  if (chunk === "") return
  const height = els.log.scrollHeight
  const top = els.log.scrollTop
  const joined = chunk + String(els.log.textContent)
  drawerLoadedChars = joined.length
  drawerOlder = true
  els.log.textContent = joined
  els.log.scrollTop = els.log.scrollHeight - height + top
}

function armJobDrawerPoll(delay) {
  window.clearTimeout(drawerTimer)
  drawerTimer = drawerJobId !== "" && delay > 0 ? window.setTimeout(() => void refreshJobDrawer(), delay) : 0
}

function showJobDrawerLogError(els) {
  if (els.log.querySelector(".ui-retry") !== null) return
  drawerTail = ""
  drawerLoadedChars = 0
  drawerOlder = false
  els.log.replaceChildren(el("span", null, JOB_DRAWER_LOG_ERROR), retryButton(() => void refreshJobDrawer()))
}

async function refreshJobDrawer() {
  if (drawerJobId === "") return
  const jobId = drawerJobId
  const els = drawerEls()
  let delay = 0
  try {
    const detail = await request(JOB_DRAWER_API + encodeURIComponent(jobId))
    if (drawerJobId !== jobId) return
    fillJobDrawer(els, detail)
    const state = detail.job && detail.job.state
    delay = state === "running" ? JOB_DRAWER_POLL_MS : 0
  } catch {
    if (drawerJobId !== jobId) return
    showJobDrawerLogError(els)
    delay = JOB_DRAWER_RETRY_MS
  } finally {
    if (drawerJobId === jobId) armJobDrawerPoll(delay)
  }
}

export function openJobDrawer(id, returnTo) {
  const jobId = String(id || "").trim()
  if (jobId === "") return
  drawerJobId = jobId
  drawerReturn = returnTo && returnTo.kind === "focus" && returnTo.id ? { kind: "focus", id: String(returnTo.id) } : null
  const els = drawerEls()
  if (!els.root) return
  els.log.replaceChildren(logSkeleton("读取中…"))
  els.title.textContent = jobId
  els.badge.textContent = ""
  els.badge.dataset.state = ""
  els.badge.dataset.chip = ""
  els.task.textContent = ""
  els.meta.replaceChildren(skeletonBox(3))
  els.tools.replaceChildren(skeletonBox(2))
  els.tools.hidden = false
  els.lines.textContent = "日志"
  showDrawerFocus(els, drawerReturn)
  if (els.continueBox) els.continueBox.hidden = true
  if (els.continueNote) {
    els.continueNote.hidden = true
    els.continueNote.textContent = ""
  }
  if (els.continueInput) els.continueInput.value = ""
  drawerTail = ""
  drawerLoadedChars = 0
  drawerOlder = false
  window.clearTimeout(drawerTimer)
  drawerTimer = 0
  jobDrawerOverlay().open()
  void refreshJobDrawer()
}

for (const [name, handler] of [
  ["job-drawer-close", closeJobDrawer],
  ["job-drawer-backdrop", closeJobDrawer],
  ["job-drawer-continue-send", () => void submitJobContinue()],
]) {
  const node = document.getElementById(name)
  if (node) node.addEventListener("click", handler)
}
