import { el } from "./web-utils.js"
import { state, els } from "./store.js"
import { BOOT_ROW_MIN, bootRow, fillBootRows } from "./skeleton.js"
import { renderAuth } from "./api.js"

let stopStream = () => {}

let clearPoll = () => {}

function mountBootSkeleton() {
  const host = els.timeline ? els.timeline.parentElement : null
  if (!host || host.querySelector(".boot-skeleton")) return
  const box = el("div", "boot-skeleton")
  const rows = el("div", "boot-skeleton-rows")
  for (let index = 0; index < BOOT_ROW_MIN; index += 1) rows.appendChild(bootRow(index))
  box.appendChild(rows)
  box.appendChild(el("span", "skeleton-label", "正在读取会话"))
  host.insertBefore(box, els.timeline.nextSibling)
  fillBootRows(rows, els.timeline.clientHeight)
}

function clearBootSkeleton() {
  const host = els.timeline ? els.timeline.parentElement : null
  const box = host ? host.querySelector(".boot-skeleton") : null
  if (box) box.remove()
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

export { mountBootSkeleton, clearBootSkeleton, lockForAuth, unlockForAuth }

export function wireBootSkeleton(deps) {
  ({ stopStream, clearPoll } = deps)
}
