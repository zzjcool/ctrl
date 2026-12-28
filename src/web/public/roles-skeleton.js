import { t, onLocaleChange } from "./i18n.js"
import { fitSkeletonList, markLoading, skeletonLine } from "./skeleton.js"
import { el, fill } from "./web-utils.js"

const ROLE_SKELETON_ROWS = 3

let ROLE_LOADING_LABEL = t("roles.loading-roles")
onLocaleChange(() => { ROLE_LOADING_LABEL = t("roles.loading-roles") })

const ROLE_OPTION_GROUPS = [
  { count: 0, empty: true },
  { count: 0, empty: true },
  { count: 0, empty: true },
]

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function roleSkeletonCard() {
  const card = el("div", "role-card is-skeleton")
  const top = el("span", "role-card-top")
  const name = el("span", "role-name")
  name.appendChild(skeletonLine())
  const edit = el("span", "role-edit")
  edit.appendChild(skeletonLine())
  top.append(name, edit)
  const desc = el("span", "role-desc")
  desc.appendChild(skeletonLine())
  const prompt = el("span", "role-prompt")
  prompt.appendChild(skeletonLine())
  const chips = el("span", "role-chips")
  for (let index = 0; index < 3; index += 1) {
    const chip = el("span", "role-chip")
    chip.appendChild(skeletonLine())
    chips.append(chip)
  }
  card.append(top, desc, prompt, chips)
  return card
}

function roleSkeletonRow() {
  const row = el("li", "role-row")
  row.appendChild(roleSkeletonCard())
  return row
}

function roleSkeletonRows() {
  const rows = []
  for (let index = 0; index < ROLE_SKELETON_ROWS; index += 1) rows.push(roleSkeletonRow())
  return rows
}

function fillRoleSkeletonList(list) {
  if (!list) return false
  fill(list, roleSkeletonRows())
  fitSkeletonList(list, roleSkeletonRow, { min: ROLE_SKELETON_ROWS, max: 24 })
  return true
}

function roleDetailField(controlClass) {
  const field = el("label", "role-field")
  const label = el("span", "role-label")
  label.appendChild(skeletonLine())
  const input = el("div", controlClass ? `roles-input ${controlClass} is-skeleton` : "roles-input is-skeleton")
  input.appendChild(skeletonLine())
  field.append(label, input)
  return field
}

function roleDetailGroup(spec) {
  const group = el("section", "role-group")
  const head = el("div", "role-group-head")
  const title = el("h3", "role-group-title")
  title.appendChild(skeletonLine())
  const meta = el("span", "role-group-meta")
  const count = el("span", "role-group-count")
  count.appendChild(skeletonLine())
  meta.appendChild(count)
  head.append(title, meta)
  const body = el("div", "role-group-body")
  if (spec.empty) {
    const empty = el("p", "panel-empty role-group-empty")
    empty.appendChild(skeletonLine())
    body.appendChild(empty)
  }
  for (let index = 0; index < spec.count; index += 1) {
    const option = el("div", "role-option is-skeleton")
    const check = el("span", "role-check")
    check.appendChild(skeletonLine())
    const text = el("span", "role-option-text")
    const name = el("span", "role-option-name")
    name.appendChild(skeletonLine())
    const desc = el("span", "role-option-desc")
    desc.appendChild(skeletonLine())
    text.append(name, desc)
    option.append(check, text)
    body.appendChild(option)
  }
  group.append(head, body)
  return group
}

function roleRecentSkeleton() {
  const section = el("section", "role-recent")
  const head = el("div", "role-recent-head")
  const title = el("h3", "role-recent-title")
  title.appendChild(skeletonLine())
  const count = el("span", "role-recent-count")
  count.appendChild(skeletonLine())
  head.append(title, count)
  const body = el("div", "role-recent-body")
  const loading = el("div", "role-recent-loading")
  for (let index = 0; index < 3; index += 1) {
    const row = el("div", "role-recent-skeleton")
    row.append(skeletonLine(), skeletonLine())
    loading.appendChild(row)
  }
  body.appendChild(loading)
  section.append(head, body)
  return section
}

function roleFooterSkeleton() {
  const foot = el("div", "role-foot")
  const error = el("p", "role-form-error")
  error.hidden = true
  const actions = el("div", "role-actions")
  const remove = el("span", "role-btn role-btn-delete is-skeleton")
  remove.appendChild(skeletonLine())
  const spacer = el("span", "role-actions-spacer")
  const cancel = el("span", "role-btn role-btn-quiet is-skeleton")
  cancel.appendChild(skeletonLine())
  const save = el("span", "role-btn role-btn-primary is-skeleton")
  save.appendChild(skeletonLine())
  actions.append(remove, spacer, cancel, save)
  foot.append(error, actions)
  return foot
}

function roleConfigSkeleton() {
  const section = el("section", "role-config")
  const title = el("h3", "role-config-title")
  title.appendChild(skeletonLine())
  section.appendChild(title)
  section.append(roleDetailField(), roleDetailField(), roleDetailField(), roleDetailField("role-prompt-input"))
  const groups = el("div", "role-groups")
  for (const group of ROLE_OPTION_GROUPS) groups.appendChild(roleDetailGroup(group))
  section.appendChild(groups)
  return section
}

function roleDetailSkeletonView(options) {
  const spec = options !== null && typeof options === "object" ? options : {}
  const form = el("form", "role-form role-form-skeleton")
  form.setAttribute("novalidate", "")
  const body = el("div", "role-form-body")
  body.appendChild(roleConfigSkeleton())
  if (spec.recent !== false) body.appendChild(roleRecentSkeleton())
  form.append(body, roleFooterSkeleton())
  return form
}

function paintRoleDetailSkeleton(host, options) {
  const target = host || byId("roles-detail")
  if (!target) return false
  fill(target, [roleDetailSkeletonView(options)])
  markLoading(target, ROLE_LOADING_LABEL)
  return true
}

function fillRolesSkeleton() {
  const list = byId("roles-list")
  const panel = byId("roles-panel")
  const empty = byId("roles-empty")
  const error = byId("roles-error")
  if (!list) return false
  fillRoleSkeletonList(list)
  if (empty) empty.hidden = true
  if (error) error.hidden = true
  if (panel) markLoading(panel, ROLE_LOADING_LABEL)
  return true
}

export { fillRolesSkeleton, fillRoleSkeletonList, roleSkeletonRow, roleSkeletonRows, roleDetailSkeletonView, paintRoleDetailSkeleton }
