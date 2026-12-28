import { fitSkeletonList } from "./skeleton.js"
import { el } from "./web-utils.js"

const SKELETON_ROWS = 3

function skeletonLine() {
  return el("span", "skeleton-line")
}

function machineSkeletonCard() {
  const card = el("div", "machine-card is-skeleton")
  const main = el("div", "machine-card-main")
  const top = el("span", "machine-card-top")
  const name = el("span", "machine-name")
  name.appendChild(skeletonLine())
  const kind = el("span", "machine-kind")
  kind.appendChild(skeletonLine())
  const state = el("span", "machine-state")
  state.appendChild(skeletonLine())
  top.append(name, kind, state)
  const desc = el("span", "machine-desc")
  desc.appendChild(skeletonLine())
  const meta = el("span", "machine-meta")
  meta.appendChild(skeletonLine())
  main.append(top, desc, meta)
  card.append(main)
  return card
}

function machineSkeletonRow() {
  const row = el("li", "machine-row")
  row.appendChild(machineSkeletonCard())
  return row
}

function machineSkeletonRows() {
  const rows = []
  for (let index = 0; index < SKELETON_ROWS; index += 1) rows.push(machineSkeletonRow())
  return rows
}

function fillMachineSkeletonList(list) {
  if (!list) return false
  list.replaceChildren(...machineSkeletonRows())
  fitSkeletonList(list, machineSkeletonRow, { min: SKELETON_ROWS, max: 24 })
  return true
}

function machineDetailSkeleton() {
  const wrap = el("div", "machine-detail machine-detail-skeleton")
  const head = el("div", "machine-detail-head")
  const line = skeletonLine()
  head.appendChild(line)
  wrap.appendChild(head)
  for (let index = 0; index < 3; index += 1) {
    const section = el("section", "machine-detail-section")
    const title = el("div", "machine-detail-section-title")
    title.appendChild(skeletonLine())
    const row = el("div", "machine-detail-row")
    row.appendChild(skeletonLine())
    section.append(title, row)
    wrap.appendChild(section)
  }
  return wrap
}

function fillMachinesSkeleton() {
  const list = typeof document === "undefined" ? null : document.getElementById("machines-list")
  const panel = typeof document === "undefined" ? null : document.getElementById("machines-panel")
  if (!list) return false
  fillMachineSkeletonList(list)
  const empty = document.getElementById("machines-empty")
  if (empty) empty.hidden = true
  if (panel) panel.setAttribute("aria-busy", "true")
  return true
}

function paintMachineDetailSkeleton() {
  const host = typeof document === "undefined" ? null : document.getElementById("machines-detail")
  if (!host) return false
  host.replaceChildren(machineDetailSkeleton())
  return true
}

export { machineSkeletonRows, machineSkeletonRow, machineSkeletonCard, machineDetailSkeleton, fillMachinesSkeleton, fillMachineSkeletonList, paintMachineDetailSkeleton }
