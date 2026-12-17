import { el } from "./web-utils.js"
import { skeletonLine } from "./skeleton.js"

const FOCUS_LOADING_LABEL = "正在读取 focus"

function focusSkeletonWorkers() {
  const workers = el("div", "focus-workers focus-skeleton-workers")
  const strip = el("div", "focus-workers-strip focus-skeleton-strip")
  strip.appendChild(skeletonLine())
  workers.appendChild(strip)
  const rows = el("div", "focus-worker-rows")
  for (let count = 0; count < 2; count += 1) {
    const worker = el("div", "focus-worker-row focus-skeleton-worker")
    worker.append(el("span", "focus-skeleton-dot"), skeletonLine(), skeletonLine())
    rows.appendChild(worker)
  }
  workers.appendChild(rows)
  return workers
}

function focusSkeletonCardEl(index) {
  const row = el("li", "focus-item is-skeleton focus-card-skeleton")
  row.dataset.card = "large"
  const head = el("div", "focus-head")
  const title = el("span", "focus-title")
  title.appendChild(skeletonLine())
  const chip = el("span", "focus-skeleton-chip")
  chip.appendChild(skeletonLine())
  head.append(title, chip)
  row.appendChild(head)
  const summary = el("span", "focus-text")
  for (let count = 0; count < 2; count += 1) summary.appendChild(skeletonLine())
  row.appendChild(summary)
  const stage = el("div", "focus-stage focus-skeleton-stage")
  const stages = el("div", "focus-stages")
  for (let seg = 0; seg < 4; seg += 1) {
    const cell = el("span", "focus-skeleton-seg")
    cell.appendChild(skeletonLine())
    stages.appendChild(cell)
  }
  stage.appendChild(stages)
  row.appendChild(stage)
  if (index < 2) row.appendChild(focusSkeletonWorkers())
  const band = el("div", "focus-band")
  const stageLabel = el("span", "focus-skeleton-band-stage")
  stageLabel.appendChild(skeletonLine())
  const time = el("span", "focus-skeleton-band-time")
  time.appendChild(skeletonLine())
  const actions = el("span", "focus-actions focus-skeleton-actions")
  for (let count = 0; count < 2; count += 1) {
    const action = el("span", "focus-skeleton-action")
    action.appendChild(skeletonLine())
    actions.appendChild(action)
  }
  band.append(stageLabel, time, actions)
  row.appendChild(band)
  if (index === 0) row.appendChild(el("span", "skeleton-label", FOCUS_LOADING_LABEL))
  return row
}

export { focusSkeletonCardEl, FOCUS_LOADING_LABEL }
