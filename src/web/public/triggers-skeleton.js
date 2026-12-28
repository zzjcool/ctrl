import { t, onLocaleChange } from "./i18n.js"
import { fitSkeletonList, markLoading, skeletonLine } from "./skeleton.js"
import { el, fill } from "./web-utils.js"

const TRIGGER_SKELETON_ROWS = 3

let TRIGGER_LOADING_LABEL = t("triggers.loading-triggers")
onLocaleChange(() => { TRIGGER_LOADING_LABEL = t("triggers.loading-triggers") })

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function skeletonText(tag, className, width) {
  const node = el(tag, className)
  node.appendChild(skeletonLine(width))
  return node
}

function triggerSkeletonCard() {
  const card = el("div", "trig-card is-skeleton")
  const main = el("div", "trig-card-main")
  const top = el("span", "trig-card-top")
  top.append(skeletonText("span", "trig-name", "sk-56"), skeletonText("span", "trig-kind", "sk-24"), skeletonText("span", "trig-state", "sk-24"))
  const desc = skeletonText("span", "trig-desc", "sk-88")
  const schedule = el("span", "trig-schedule")
  schedule.append(skeletonText("code", "trig-expr", "sk-40"), skeletonText("span", "trig-schedule-text", "sk-32"))
  const meta = el("span", "trig-meta")
  for (const width of ["sk-32", "sk-40", "sk-32"]) meta.append(skeletonText("span", "trig-meta-item", width))
  main.append(top, desc, schedule, meta)
  const actions = el("div", "trig-actions")
  actions.append(skeletonText("span", "trig-btn", "sk-24"), skeletonText("span", "trig-btn", "sk-24"))
  card.append(main, actions)
  return card
}

function triggerSkeletonRow() {
  const row = el("li", "trig-row")
  row.appendChild(triggerSkeletonCard())
  return row
}

function triggerSkeletonRows() {
  const rows = []
  for (let index = 0; index < TRIGGER_SKELETON_ROWS; index += 1) rows.push(triggerSkeletonRow())
  return rows
}

function fillTriggerSkeletonList(list) {
  if (!list) return false
  fill(list, triggerSkeletonRows())
  fitSkeletonList(list, triggerSkeletonRow, { min: TRIGGER_SKELETON_ROWS, max: 24 })
  return true
}

function triggerDetailField(controlClass) {
  const field = el("div", "trig-field")
  field.append(skeletonText("span", "trig-label", "sk-32"), skeletonText("div", controlClass ? `trig-input ${controlClass} is-skeleton` : "trig-input is-skeleton", "sk-64"))
  return field
}

function triggerDetailSkeletonView() {
  const form = el("form", "trig-form trig-form-skeleton")
  form.setAttribute("novalidate", "")
  const body = el("div", "trig-form-body")
  body.append(triggerDetailField(), triggerDetailField(), triggerDetailField("trig-textarea"), triggerDetailField())
  const section = el("section", "trig-preview")
  section.append(skeletonText("span", "trig-preview-title", "sk-40"), skeletonText("span", "trig-preview-note", "sk-72"))
  body.append(section)
  form.appendChild(body)
  return form
}

function paintTriggerDetailSkeleton(host) {
  const target = host || byId("triggers-detail")
  if (!target) return false
  fill(target, [triggerDetailSkeletonView()])
  markLoading(target, TRIGGER_LOADING_LABEL)
  return true
}

function fillTriggersSkeleton() {
  const list = byId("triggers-list")
  const panel = byId("triggers-panel")
  const empty = byId("triggers-empty")
  const error = byId("triggers-error")
  if (!list) return false
  fillTriggerSkeletonList(list)
  if (empty) empty.hidden = true
  if (error) error.hidden = true
  if (panel) markLoading(panel, TRIGGER_LOADING_LABEL)
  return true
}

export { fillTriggersSkeleton, fillTriggerSkeletonList, triggerSkeletonRow, triggerSkeletonRows, triggerDetailSkeletonView, paintTriggerDetailSkeleton, TRIGGER_SKELETON_ROWS, TRIGGER_LOADING_LABEL }
