import { el, retryButton } from "./web-utils.js"
import { state, els } from "./store.js"
import { BOOT_ROW_MIN, bootRow, fillBootRows } from "./skeleton.js"
import { renderAuth } from "./api.js"
import { loadTail } from "./timeline.js"

const UNREACHABLE_NOTE = "会话还没读出来：ctrl 没有回应。"

let stopStream = () => {}

let clearPoll = () => {}

let problem = ""

let wake = () => {}

let noteText = null

function bootSkeletonRows(host) {
  const box = host.querySelector(".boot-skeleton")
  if (box) {
    let rows = box.querySelector(".boot-skeleton-rows")
    if (rows === null) {
      rows = el("div", "boot-skeleton-rows")
      box.insertBefore(rows, box.firstElementChild)
    }
    while (rows.childElementCount < BOOT_ROW_MIN) rows.appendChild(bootRow(rows.childElementCount))
    return rows
  }
  const created = el("div", "boot-skeleton")
  const rows = el("div", "boot-skeleton-rows")
  for (let index = 0; index < BOOT_ROW_MIN; index += 1) rows.appendChild(bootRow(index))
  created.appendChild(rows)
  created.appendChild(el("span", "skeleton-label", "正在读取会话"))
  host.insertBefore(created, els.timeline.nextSibling)
  return rows
}

function mountBootSkeleton() {
  const host = els.timeline ? els.timeline.parentElement : null
  if (!host) return
  const rows = bootSkeletonRows(host)
  fillBootRows(rows, els.timeline.clientHeight)
}

function clearBootSkeleton() {
  const host = els.timeline ? els.timeline.parentElement : null
  const box = host ? host.querySelector(".boot-skeleton") : null
  if (box) box.remove()
}

function bootNote() {
  return els.timeline ? els.timeline.querySelector(".boot-note") : null
}

function clearBootNote() {
  noteText = null
  const note = bootNote()
  if (note) note.remove()
}

function showBootNote() {
  if (!els.timeline) return
  const text = problem || UNREACHABLE_NOTE
  const found = bootNote()
  if (found) {
    if (noteText) noteText.textContent = text
    return
  }
  const line = el("p", "panel-note is-fail boot-note")
  line.setAttribute("role", "alert")
  noteText = document.createTextNode(text)
  line.appendChild(noteText)
  line.appendChild(retryButton(retryTimeline))
  els.timeline.insertBefore(line, els.timeline.firstElementChild)
}

function retryTimeline() {
  if (!state.loaded) {
    wake()
    return
  }
  void loadTail({ scroll: false })
}

function showTimelineProblem(text) {
  problem = String(text || UNREACHABLE_NOTE)
  showBootNote()
}

function clearTimelineProblem() {
  if (!problem) return
  problem = ""
  clearBootNote()
}

function revealTimelineStatus() {
  clearBootSkeleton()
  if (!els.timeline) return
  els.timeline.classList.remove("is-booting")
  if (problem || !state.loaded) {
    showBootNote()
    return
  }
  clearBootNote()
}

function bootPause(ms) {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms)
    wake = () => {
      wake = () => {}
      window.clearTimeout(timer)
      resolve()
    }
  })
}

function lockForAuth() {
  state.auth.required = true
  state.auth.authenticated = false
  if (state.auth.locked) {
    renderAuth()
    return
  }
  state.auth.locked = true
  clearPoll()
  stopStream()
  renderAuth()
}

function unlockForAuth() {
  state.auth.locked = false
  state.auth.authenticated = true
  renderAuth()
}

export { mountBootSkeleton, clearBootSkeleton, lockForAuth, unlockForAuth, bootPause, revealTimelineStatus, showTimelineProblem, clearTimelineProblem }

export function wireBootSkeleton(deps) {
  ({ stopStream, clearPoll } = deps)
}
