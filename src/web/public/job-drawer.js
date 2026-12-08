import { request } from "./api.js"
import { chipToneOf } from "./chip.js"
import { createOverlay } from "./overlay.js"
import { logSkeleton } from "./skeleton.js"
import { queueWaitLabel } from "./time-format.js"
import { el } from "./web-utils.js"

const JOB_DRAWER_API = "/api/jobs/"

let drawerJobId = ""
let drawerTimer = 0
let drawerReturn = null
let drawerOverlay = null

function drawerEls() {
  return {
    root: document.getElementById("job-drawer"),
    backdrop: document.getElementById("job-drawer-backdrop"),
    close: document.getElementById("job-drawer-close"),
    title: document.getElementById("job-drawer-title"),
    badge: document.getElementById("job-drawer-badge"),
    task: document.getElementById("job-drawer-task"),
    meta: document.getElementById("job-drawer-meta"),
    lines: document.getElementById("job-drawer-lines"),
    hint: document.getElementById("job-drawer-hint"),
    focus: document.getElementById("job-drawer-focus"),
    log: document.getElementById("job-drawer-log"),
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

function fillJobDrawer(els, detail) {
  const job = detail.job || {}
  els.title.textContent = job.id || drawerJobId
  showDrawerFocus(els, drawerReturn)
  const state = job.state || ""
  els.badge.textContent = job.code === undefined || job.code === null ? state : state + " " + job.code
  els.badge.dataset.state = state
  els.badge.dataset.chip = chipToneOf(state)
  els.task.textContent = job.task || ""
  els.meta.textContent = ""
  const rows = [
    ["状态", state],
    ["排队", queueWaitLabel(job)],
    ["耗时", job.elapsedMs ? Math.round(job.elapsedMs / 1000) + "s" : "—"],
    ["开始", job.startedAt ? new Date(job.startedAt).toLocaleString() : "—"],
    ["退出码", job.code === undefined || job.code === null ? "—" : String(job.code)],
  ]
  for (const [key, value] of rows) {
    const dt = el("dt", "", key)
    const dd = el("dd", "", value)
    els.meta.append(dt, dd)
  }
  els.lines.textContent = detail.lines ? "日志 " + detail.lines + " 行" : "日志"
  els.hint.textContent = detail.truncated ? "只显示末尾，完整日志在 job 目录" : ""
  const log = String(detail.log || "")
  const stick = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 24
  els.log.textContent = log === "" ? "(还没有输出)" : log
  if (stick) els.log.scrollTop = els.log.scrollHeight
}

async function refreshJobDrawer() {
  if (drawerJobId === "") return
  const els = drawerEls()
  try {
    const detail = await request(JOB_DRAWER_API + encodeURIComponent(drawerJobId))
    if (drawerJobId === "") return
    fillJobDrawer(els, detail)
    const state = detail.job && detail.job.state
    window.clearTimeout(drawerTimer)
    drawerTimer = state === "running" ? window.setTimeout(() => void refreshJobDrawer(), 2000) : 0
  } catch {
    els.log.textContent = "读不到这个 job 的日志"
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
  showDrawerFocus(els, drawerReturn)
  jobDrawerOverlay().open()
  void refreshJobDrawer()
}

for (const [name, handler] of [
  ["job-drawer-close", closeJobDrawer],
  ["job-drawer-backdrop", closeJobDrawer],
]) {
  const node = document.getElementById(name)
  if (node) node.addEventListener("click", handler)
}
