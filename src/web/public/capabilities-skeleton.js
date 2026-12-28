import { t, onLocaleChange } from "./i18n.js"
import { fitSkeletonList, markLoading, skeletonLine } from "./skeleton.js"
import { el, fill } from "./web-utils.js"

const CAPABILITY_SKELETON_ROWS = 3

let CAPABILITY_LOADING_LABEL = t("capabilities.loading-capabilities")
onLocaleChange(() => { CAPABILITY_LOADING_LABEL = t("capabilities.loading-capabilities") })

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function capabilitySkeletonCard() {
  const card = el("div", "cap-card is-skeleton")
  const top = el("span", "cap-card-top")
  const name = el("span", "cap-name")
  name.appendChild(skeletonLine())
  const kind = el("span", "cap-kind")
  kind.appendChild(skeletonLine())
  const health = el("span", "cap-health")
  const dot = el("span", "cap-dot is-unchecked")
  const healthText = el("span", "cap-health-text")
  healthText.appendChild(skeletonLine())
  health.append(dot, healthText)
  top.append(name, kind, health)
  const desc = el("span", "cap-desc")
  desc.appendChild(skeletonLine())
  const meta = el("span", "cap-meta")
  const source = el("span", "cap-source")
  source.appendChild(skeletonLine())
  const refs = el("span", "cap-refs")
  refs.appendChild(skeletonLine())
  meta.append(source, refs)
  card.append(top, desc, meta)
  return card
}

function capabilitySkeletonRow() {
  const row = el("li", "cap-row")
  row.appendChild(capabilitySkeletonCard())
  return row
}

function capabilitySkeletonRows() {
  const rows = []
  for (let index = 0; index < CAPABILITY_SKELETON_ROWS; index += 1) rows.push(capabilitySkeletonRow())
  return rows
}

function fillCapabilitySkeletonList(list) {
  if (!list) return false
  fill(list, capabilitySkeletonRows())
  fitSkeletonList(list, capabilitySkeletonRow, { min: CAPABILITY_SKELETON_ROWS, max: 24 })
  return true
}

function capDetailField(controlClass) {
  const field = el("div", "cap-field")
  const label = el("span", "cap-label")
  label.appendChild(skeletonLine())
  const input = el("div", controlClass ? `cap-input ${controlClass} is-skeleton` : "cap-input is-skeleton")
  input.appendChild(skeletonLine())
  field.append(label, input)
  return field
}

function capabilityDetailSkeletonView() {
  const form = el("form", "cap-form cap-form-skeleton")
  form.setAttribute("novalidate", "")
  const body = el("div", "cap-form-body")
  body.append(capDetailField(), capDetailField(), capDetailField("cap-content-input"), capDetailField())
  form.appendChild(body)
  return form
}

function paintCapabilityDetailSkeleton(host) {
  const target = host || byId("capabilities-detail")
  if (!target) return false
  fill(target, [capabilityDetailSkeletonView()])
  markLoading(target, CAPABILITY_LOADING_LABEL)
  return true
}

function fillCapabilitiesSkeleton() {
  const list = byId("capabilities-list")
  const panel = byId("capabilities-panel")
  const empty = byId("capabilities-empty")
  const error = byId("capabilities-error")
  if (!list) return false
  fillCapabilitySkeletonList(list)
  if (empty) empty.hidden = true
  if (error) error.hidden = true
  if (panel) markLoading(panel, CAPABILITY_LOADING_LABEL)
  return true
}

export { fillCapabilitiesSkeleton, fillCapabilitySkeletonList, capabilitySkeletonRow, capabilitySkeletonRows, capabilityDetailSkeletonView, paintCapabilityDetailSkeleton }
