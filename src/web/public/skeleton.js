import { el } from "./web-utils.js"

function skeletonLine() {
  return el("span", "skeleton-line")
}

function logSkeleton(label) {
  const box = el("span", "skeleton-lines")
  for (let index = 0; index < 4; index += 1) box.appendChild(skeletonLine())
  box.appendChild(el("span", "skeleton-label", label))
  return box
}

function skeletonBox(count, label, className) {
  const box = el("div", className === undefined ? "skeleton-lines" : `skeleton-lines ${className}`)
  for (let index = 0; index < count; index += 1) box.appendChild(skeletonLine())
  if (label !== undefined && label !== "") box.appendChild(el("span", "skeleton-label", label))
  return box
}

function noteSkeleton(label) {
  const box = el("p", "fence-note disclosure-label")
  box.appendChild(skeletonLine())
  box.appendChild(el("span", "skeleton-label", label))
  return box
}

const BOOT_ROW_MIN = 3

const BOOT_ROW_MAX = 16

function bootRow(index) {
  const row = el("div", "boot-row")
  const body = el("div", "skeleton-lines")
  const bars = 3 + (index % 3)
  for (let count = 0; count < bars; count += 1) body.appendChild(skeletonLine())
  row.append(body, el("span", "skeleton-line"))
  return row
}

function fillBootRows(rows, height) {
  const total = rows.getBoundingClientRect().height
  const count = rows.childElementCount
  const height0 = total / count
  if (!(height0 > 0) || !(height > 0)) return
  const wanted = Math.min(BOOT_ROW_MAX, Math.max(BOOT_ROW_MIN, Math.ceil(height / height0)))
  while (rows.childElementCount < wanted) rows.appendChild(bootRow(rows.childElementCount))
}

function skeletonRow(tag, className, bodyClass) {
  const row = el(tag, className)
  const body = el("div", bodyClass)
  body.append(skeletonLine())
  row.append(body)
  return row
}

function skeletonRows(tag, className, bodyClass, count, label) {
  const rows = []
  for (let index = 0; index < count; index += 1) rows.push(skeletonRow(tag, className, bodyClass))
  rows.push(el(tag, "skeleton-label", label))
  return rows
}

function focusDetailSkeleton() {
  const meta = el("dl", "focus-detail-meta")
  for (let index = 0; index < 3; index += 1) {
    const key = el("dt", "focus-detail-key")
    key.appendChild(skeletonLine())
    const value = el("dd", "focus-detail-value")
    value.appendChild(skeletonLine())
    meta.append(key, value)
  }
  const sections = []
  for (let index = 0; index < 3; index += 1) {
    const section = el("section", "focus-detail-section")
    section.appendChild(skeletonBox(2 + (index % 2)))
    sections.push(section)
  }
  return [meta, ...sections, el("span", "skeleton-label", "正在读取 focus")]
}

export { skeletonLine, skeletonBox, logSkeleton, noteSkeleton, BOOT_ROW_MIN, BOOT_ROW_MAX, bootRow, fillBootRows, skeletonRow, skeletonRows, focusDetailSkeleton }
