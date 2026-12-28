import { t, onLocaleChange } from "./i18n.js"
import { fitSkeletonList, markLoading, skeletonLine } from "./skeleton.js"
import { el, fill } from "./web-utils.js"

const MEMORY_SKELETON_ROWS = [
  { pinned: true, lines: 2 },
  { pinned: false, lines: 1 },
  { pinned: false, lines: 2 },
  { pinned: false, lines: 1 },
]

const MEMORY_WRITES_SKELETON_ROWS = 3

let MEMORY_LOADING_LABEL = t("memory.loading-memory")
onLocaleChange(() => { MEMORY_LOADING_LABEL = t("memory.loading-memory") })

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function memorySkeletonRow(spec) {
  const row = el("li", "memory-item memory-skeleton")
  row.dataset.pinned = spec.pinned ? "true" : "false"
  const head = el("div", "memory-head")
  const kind = el("span", "memory-kind")
  kind.appendChild(skeletonLine())
  const state = el("span", "memory-flag memory-skeleton-flag")
  state.appendChild(skeletonLine())
  const time = el("span", "memory-time")
  time.appendChild(skeletonLine())
  const imp = el("span", "memory-imp memory-skeleton-imp")
  imp.appendChild(skeletonLine())
  const actions = el("span", "memory-skeleton-actions")
  for (let count = 0; count < 2; count += 1) {
    const action = el("span", "memory-skeleton-action")
    action.appendChild(skeletonLine())
    actions.appendChild(action)
  }
  head.append(kind, state, time, imp, actions)
  row.appendChild(head)
  for (let index = 0; index < spec.lines; index += 1) {
    const line = el("p", "memory-text")
    line.appendChild(skeletonLine())
    row.appendChild(line)
  }
  return row
}

function memorySkeletonRowAt(index) {
  const i = Number.isFinite(Number(index)) ? Math.max(0, Math.trunc(Number(index))) : 0
  return memorySkeletonRow(MEMORY_SKELETON_ROWS[i % MEMORY_SKELETON_ROWS.length])
}

function memorySkeletonRows() {
  return MEMORY_SKELETON_ROWS.map(memorySkeletonRow)
}

function fillMemoryListSkeleton(list) {
  if (!list) return false
  fill(list, memorySkeletonRows())
  fitSkeletonList(list, () => memorySkeletonRowAt(list.childElementCount), { min: MEMORY_SKELETON_ROWS.length, max: 24 })
  return true
}

function memoryWriteSkeletonRow() {
  const item = el("li", "memory-write memory-write-skeleton")
  const head = el("div", "memory-head")
  const kind = el("span", "memory-kind")
  kind.appendChild(skeletonLine())
  const time = el("span", "memory-time")
  time.appendChild(skeletonLine())
  const target = el("span", "memory-write-target")
  target.appendChild(skeletonLine())
  head.append(kind, time, target)
  item.appendChild(head)
  const note = el("p", "memory-note")
  note.appendChild(skeletonLine())
  item.appendChild(note)
  return item
}

function memoryWriteSkeletonNodes() {
  const title = el("p", "memory-writes-title", t("memory.recent-writes"))
  const list = el("ul", "memory-write-list is-skeleton")
  for (let index = 0; index < MEMORY_WRITES_SKELETON_ROWS; index += 1) list.appendChild(memoryWriteSkeletonRow())
  return [title, list]
}

function fillMemorySkeleton() {
  const list = byId("memory-list")
  const writes = byId("memory-writes")
  const empty = byId("memory-empty")
  const error = byId("memory-error")
  const panel = byId("memory-panel")
  if (list) fillMemoryListSkeleton(list)
  if (writes) {
    fill(writes, memoryWriteSkeletonNodes())
    writes.hidden = false
  }
  if (empty) empty.hidden = true
  if (error) error.hidden = true
  if (panel) markLoading(panel, MEMORY_LOADING_LABEL)
  return Boolean(list || writes)
}

export { fillMemorySkeleton, fillMemoryListSkeleton, memorySkeletonRows, memorySkeletonRowAt, memoryWriteSkeletonNodes }
