import { el } from "./web-utils.js"
import { registerSkeletonCleanup, skeletonLine, skeletonScrollParent, skeletonVisibleBottom, watchSkeletonResize } from "./skeleton.js"

const FOCUS_SKELETON_RUN_MIN = 1

const FOCUS_SKELETON_RUN_MAX = 12

const FOCUS_SKELETON_REVIEW_MIN = 1

function focusSkeletonWorkers() {
  const workers = el("div", "focus-workers focus-skeleton-workers")
  workers.dataset.open = "1"
  workers.dataset.ended = "0"
  workers.dataset.enter = "0"
  const strip = el("span", "focus-workers-strip focus-skeleton-strip")
  strip.setAttribute("aria-expanded", "true")
  const dots = el("span", "focus-workers-dots")
  for (let count = 0; count < 2; count += 1) dots.appendChild(el("span", "worker-dot focus-skeleton-dot"))
  const label = el("span", "focus-workers-count focus-skeleton-worker-count")
  label.appendChild(skeletonLine())
  const chev = el("span", "focus-workers-chev focus-skeleton-chev")
  chev.setAttribute("aria-hidden", "true")
  strip.append(dots, label, chev)
  const panel = el("div", "focus-workers-panel")
  const clip = el("div", "focus-workers-clip")
  const rows = el("div", "focus-worker-rows")
  for (let count = 0; count < 2; count += 1) {
    const item = el("div", "focus-worker-item")
    const worker = el("span", "focus-worker-row focus-skeleton-worker")
    const dot = el("span", "worker-dot focus-skeleton-dot")
    const id = el("span", "focus-worker-id focus-skeleton-worker-id")
    id.appendChild(skeletonLine())
    const state = el("span", "focus-worker-state focus-skeleton-worker-state")
    state.appendChild(skeletonLine())
    const task = el("span", "focus-worker-task focus-skeleton-worker-task")
    task.appendChild(skeletonLine())
    worker.append(dot, id, state, task)
    item.appendChild(worker)
    rows.appendChild(item)
  }
  clip.appendChild(rows)
  panel.appendChild(clip)
  workers.append(strip, panel)
  return workers
}

function focusSkeletonCardEl(index, options) {
  const i = Number.isFinite(Number(index)) ? Math.max(0, Math.trunc(Number(index))) : 0
  const config = options && typeof options === "object" ? options : {}
  const workers = config.workers === undefined ? i === 0 : config.workers === true
  const row = el("li", "focus-item is-skeleton focus-card-skeleton")
  row.dataset.card = "large"
  row.setAttribute("aria-hidden", "true")
  const head = el("div", "focus-head")
  const title = el("span", "focus-title")
  title.appendChild(skeletonLine(["sk-72", "sk-64", "sk-56"][i % 3]))
  head.append(title)
  row.appendChild(head)
  const summary = el("span", "focus-text")
  summary.appendChild(skeletonLine("sk-100"))
  summary.appendChild(skeletonLine(i % 2 === 0 ? "sk-72" : "sk-56"))
  row.appendChild(summary)
  const stage = el("div", "focus-stage focus-skeleton-stage")
  const stages = el("div", "focus-stages")
  for (let seg = 0; seg < 4; seg += 1) {
    const cell = el("span", seg < 2 ? "focus-stage-seg focus-skeleton-seg is-on" : "focus-stage-seg focus-skeleton-seg")
    const track = el("span", "focus-seg-track focus-skeleton-track")
    track.appendChild(skeletonLine())
    cell.appendChild(track)
    stages.appendChild(cell)
  }
  stage.appendChild(stages)
  row.appendChild(stage)
  if (workers) row.appendChild(focusSkeletonWorkers())
  const tags = el("span", "focus-head-tags")
  const role = el("span", "focus-role focus-skeleton-role")
  role.appendChild(skeletonLine())
  const chip = el("span", "focus-skeleton-chip")
  chip.appendChild(skeletonLine())
  tags.append(role, chip)
  row.appendChild(tags)
  const band = el("div", "focus-band")
  const stageLabel = el("span", "focus-stage-summary focus-skeleton-band-stage")
  stageLabel.appendChild(skeletonLine())
  const time = el("span", "focus-time focus-skeleton-band-time")
  time.appendChild(skeletonLine())
  const actions = el("span", "focus-actions focus-skeleton-actions")
  for (let count = 0; count < 2; count += 1) {
    const action = el("span", "focus-skeleton-action")
    action.appendChild(skeletonLine())
    actions.appendChild(action)
  }
  band.append(stageLabel, time, actions)
  row.appendChild(band)
  return row
}

let focusFit = null

function listHasSkeleton(list) {
  for (const child of Array.from(list.children || [])) {
    if (child && typeof child.className === "string" && child.className.split(/\s+/).includes("focus-card-skeleton")) return true
  }
  return false
}

function stopFocusSkeletonFit() {
  if (focusFit === null) return
  const state = focusFit
  focusFit = null
  if (typeof state.stop === "function") state.stop()
  if (typeof state.unregister === "function") state.unregister()
}

function fitFocusNow(state) {
  const run = state.run
  const review = state.review
  if (!run || !review) return
  if (!listHasSkeleton(run) && !listHasSkeleton(review)) {
    stopFocusSkeletonFit()
    return
  }
  while (review.childElementCount < FOCUS_SKELETON_REVIEW_MIN) review.appendChild(focusSkeletonCardEl(review.childElementCount, { workers: false }))
  while (run.childElementCount < FOCUS_SKELETON_RUN_MIN) run.appendChild(focusSkeletonCardEl(run.childElementCount, { workers: run.childElementCount === 0 }))
  const panelRect = state.panel.getBoundingClientRect ? state.panel.getBoundingClientRect() : null
  if (!panelRect || !(panelRect.width > 0) || !(panelRect.height > 0)) return
  const targetBottom = skeletonVisibleBottom(state.panel)
  const runRect = run.getBoundingClientRect()
  if (!(runRect.width > 0) || !(targetBottom > runRect.top)) return
  let guard = 0
  while (run.childElementCount > FOCUS_SKELETON_RUN_MIN && guard < 32) {
    if (review.getBoundingClientRect().bottom <= targetBottom) break
    const last = run.lastElementChild
    if (!last || typeof last.remove !== "function") break
    last.remove()
    guard += 1
  }
  guard = 0
  while (run.childElementCount < FOCUS_SKELETON_RUN_MAX && guard < 32) {
    const before = review.getBoundingClientRect().bottom
    if (before >= targetBottom) break
    const card = focusSkeletonCardEl(run.childElementCount, { workers: false })
    run.appendChild(card)
    const after = review.getBoundingClientRect().bottom
    if (!(after > before) || after > targetBottom) {
      if (typeof card.remove === "function") card.remove()
      break
    }
    guard += 1
  }
}

function ensureFocusFit(run, review, panel, scroll) {
  if (focusFit !== null && focusFit.run === run && focusFit.review === review && focusFit.panel === panel && focusFit.scroll === scroll) return focusFit
  stopFocusSkeletonFit()
  const state = { run, review, panel, scroll, stop: null, unregister: null, queued: 0 }
  const schedule = () => {
    if (focusFit !== state || state.queued !== 0) return
    const win = typeof window !== "undefined" ? window : null
    if (win && typeof win.requestAnimationFrame === "function") {
      let id = 0
      id = win.requestAnimationFrame(() => {
        if (state.queued === id) state.queued = 0
        if (focusFit === state) fitFocusNow(state)
      })
      state.queued = id
      return
    }
    fitFocusNow(state)
  }
  const targets = scroll && scroll !== panel ? [panel, scroll] : [panel]
  state.stop = watchSkeletonResize(targets, schedule)
  state.unregister = registerSkeletonCleanup(panel, () => {
    if (focusFit === state) stopFocusSkeletonFit()
  })
  focusFit = state
  return state
}

function fitFocusSkeleton(run, review, panel, loading) {
  if (loading !== true) {
    stopFocusSkeletonFit()
    return
  }
  if (!run || !review || !panel) return
  const scroll = skeletonScrollParent(panel)
  const state = ensureFocusFit(run, review, panel, scroll)
  fitFocusNow(state)
}

export { focusSkeletonCardEl, fitFocusSkeleton, stopFocusSkeletonFit, FOCUS_SKELETON_RUN_MIN, FOCUS_SKELETON_RUN_MAX }
