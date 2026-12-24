import { markLoading, skeletonLine } from "./skeleton.js"
import { el, fill } from "./web-utils.js"

const ROLE_SKELETON_ROWS = 3

const ROLE_LOADING_LABEL = "正在读取角色"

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

function roleSkeletonRows() {
  const rows = []
  for (let index = 0; index < ROLE_SKELETON_ROWS; index += 1) {
    const row = el("li", "role-row")
    row.appendChild(roleSkeletonCard())
    rows.push(row)
  }
  return rows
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

function roleDetailGroup() {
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
  for (let index = 0; index < 2; index += 1) {
    const option = el("div", "role-option is-skeleton")
    const check = el("span", "role-check")
    check.appendChild(skeletonLine())
    const text = el("span", "role-option-text")
    const name = el("span", "role-option-name")
    name.appendChild(skeletonLine())
    text.appendChild(name)
    option.append(check, text)
    body.appendChild(option)
  }
  group.append(head, body)
  return group
}

function roleDetailSkeletonView() {
  const form = el("form", "role-form role-form-skeleton")
  form.setAttribute("novalidate", "")
  const body = el("div", "role-form-body")
  body.append(roleDetailField(), roleDetailField(), roleDetailField(), roleDetailField("role-prompt-input"))
  const groups = el("div", "role-groups")
  for (let index = 0; index < 3; index += 1) groups.appendChild(roleDetailGroup())
  body.appendChild(groups)
  form.appendChild(body)
  return form
}

function paintRoleDetailSkeleton(host) {
  const target = host || byId("roles-detail")
  if (!target) return false
  fill(target, [roleDetailSkeletonView()])
  markLoading(target, ROLE_LOADING_LABEL)
  return true
}

function fillRolesSkeleton() {
  const list = byId("roles-list")
  const panel = byId("roles-panel")
  const empty = byId("roles-empty")
  const error = byId("roles-error")
  if (!list) return false
  fill(list, roleSkeletonRows())
  if (empty) empty.hidden = true
  if (error) error.hidden = true
  if (panel) markLoading(panel, ROLE_LOADING_LABEL)
  return true
}

export { fillRolesSkeleton, roleSkeletonRows, roleDetailSkeletonView, paintRoleDetailSkeleton }
