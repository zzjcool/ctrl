import { markLoading, skeletonLine } from "./skeleton.js"
import { el, fill } from "./web-utils.js"

const SETTINGS_SKELETON_GROUPS = 2

const SETTINGS_SKELETON_ROWS = 4

const SETTINGS_LOADING_LABEL = "正在读取设置"

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function settingSkeletonRow() {
  const row = el("div", "setting-row is-skeleton")
  const line = el("div", "setting-label-line")
  const label = el("span", "setting-label")
  label.appendChild(skeletonLine())
  const help = el("span", "setting-help setting-more is-skeleton")
  help.appendChild(skeletonLine())
  line.append(label, help)
  const meta = el("div", "setting-meta")
  const key = el("span", "setting-key")
  key.appendChild(skeletonLine())
  const text = el("span", "setting-meta-text")
  text.appendChild(skeletonLine())
  meta.append(key, text)
  const control = el("div", "setting-control")
  const wrap = el("div", "setting-control-wrap")
  const input = el("div", "setting-input is-skeleton")
  input.appendChild(skeletonLine())
  wrap.appendChild(input)
  control.appendChild(wrap)
  row.append(line, meta, control)
  return row
}

function settingSkeletonGroup() {
  const section = el("section", "settings-group is-skeleton")
  const head = el("div", "settings-group-head")
  const title = el("h3", "settings-group-title")
  const name = el("span", "settings-group-name")
  name.appendChild(skeletonLine())
  const count = el("span", "settings-group-count")
  count.appendChild(skeletonLine())
  title.append(name, count)
  const fold = el("button", "settings-group-fold is-skeleton")
  fold.type = "button"
  fold.disabled = true
  const foldText = el("span", "settings-group-fold-text")
  foldText.appendChild(skeletonLine())
  const chev = el("span", "settings-fold-chev")
  chev.appendChild(skeletonLine())
  fold.append(foldText, chev)
  head.append(title, fold)
  const body = el("div", "settings-group-body")
  for (let index = 0; index < SETTINGS_SKELETON_ROWS; index += 1) body.appendChild(settingSkeletonRow())
  section.append(head, body)
  return section
}

function settingsSkeletonGroups() {
  const groups = []
  for (let index = 0; index < SETTINGS_SKELETON_GROUPS; index += 1) groups.push(settingSkeletonGroup())
  return groups
}

function settingsSkeletonTool() {
  const button = el("button", "settings-advanced is-skeleton", "显示高级配置")
  button.type = "button"
  button.disabled = true
  return button
}

function fillSettingsSkeleton() {
  const tools = byId("settings-tools")
  const body = byId("settings-body")
  if (tools) fill(tools, [settingsSkeletonTool()])
  if (body) {
    fill(body, settingsSkeletonGroups())
    markLoading(body, SETTINGS_LOADING_LABEL)
  }
  return Boolean(tools || body)
}

export { fillSettingsSkeleton, settingsSkeletonGroups }
