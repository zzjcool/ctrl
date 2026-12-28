import { el } from "./web-utils.js"
import { skeletonLine } from "./skeleton.js"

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

function focusSkeletonCardEl(index) {
  const row = el("li", "focus-item is-skeleton focus-card-skeleton")
  row.dataset.card = "large"
  const head = el("div", "focus-head")
  const title = el("span", "focus-title")
  title.appendChild(skeletonLine("sk-72"))
  head.append(title)
  row.appendChild(head)
  const summary = el("span", "focus-text")
  summary.appendChild(skeletonLine("sk-100"))
  summary.appendChild(skeletonLine("sk-72"))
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
  if (index < 2) row.appendChild(focusSkeletonWorkers())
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

export { focusSkeletonCardEl }
