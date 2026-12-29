import { t } from "./i18n.js"
import { el } from "./web-utils.js"
import { decorateFocusTag } from "./focus-tag.js"

const CWD_MAX = 36

function focusMachineInfo(item) {
  const source = item !== null && typeof item === "object" ? item : {}
  const id = typeof source.machineId === "string" ? source.machineId.trim() : ""
  const name = typeof source.machineName === "string" ? source.machineName.trim() : ""
  const localName = name === t("focus.local-machine") || name === "local"
  if (id === "local" || (id === "" && (name === "" || localName))) {
    return { remote: false, id: "", name: "" }
  }
  return { remote: true, id, name: name !== "" && !localName ? name : id || name }
}

function focusCwdRaw(item) {
  const source = item !== null && typeof item === "object" ? item : {}
  return typeof source.cwd === "string" ? source.cwd.trim() : ""
}

function focusCwdShort(cwd, max = CWD_MAX) {
  const raw = typeof cwd === "string" ? cwd : ""
  const limit = Number.isFinite(max) && max > 8 ? Math.trunc(max) : CWD_MAX
  if (raw.length <= limit) return raw
  const head = Math.max(4, Math.ceil((limit - 1) / 2))
  const tail = Math.max(4, limit - 1 - head)
  return `${raw.slice(0, head)}…${raw.slice(raw.length - tail)}`
}

function focusCwdText(item, max = CWD_MAX) {
  const info = focusMachineInfo(item)
  if (!info.remote) return ""
  return focusCwdShort(focusCwdRaw(item), max)
}

function focusMachineNode(item, className) {
  const info = focusMachineInfo(item)
  if (!info.remote) return null
  const node = el("span", className || "focus-machine", info.name)
  node.dataset.machineId = info.id
  if (typeof decorateFocusTag === "function") decorateFocusTag(node, { kind: "machine", value: info.name, icon: "machine", label: t("focus.machine-tip-0", [info.name]) })
  return node
}

function focusCwdNode(item, className) {
  const info = focusMachineInfo(item)
  if (!info.remote) return null
  const raw = focusCwdRaw(item)
  if (raw === "") return null
  const node = el("span", className || "focus-cwd", focusCwdShort(raw))
  node.dataset.cwd = raw
  if (typeof decorateFocusTag === "function") decorateFocusTag(node, { kind: "cwd", value: raw, icon: "folder", label: t("focus.cwd-tip-0", [raw]) })
  return node
}

function focusMachineHeaderNodes(data) {
  const nodes = []
  const machine = focusMachineNode(data, "focus-detail-machine")
  if (machine !== null) nodes.push(machine)
  const cwd = focusCwdNode(data, "focus-detail-cwd")
  if (cwd !== null) nodes.push(cwd)
  return nodes
}

function focusMachineMetaRows(data) {
  const info = focusMachineInfo(data)
  if (!info.remote) return []
  const rows = [[t("focus.machine"), info.name, info.id === "" || info.id === info.name ? t("focus.machine-0", [info.name]) : t("focus.machine-0-1", [info.name, info.id])]]
  const raw = focusCwdRaw(data)
  if (raw !== "") rows.push([t("focus.directory"), focusCwdShort(raw), raw])
  return rows
}

export { CWD_MAX, focusMachineInfo, focusCwdRaw, focusCwdShort, focusCwdText, focusMachineNode, focusCwdNode, focusMachineHeaderNodes, focusMachineMetaRows }
