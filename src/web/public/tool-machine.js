import { t } from "./i18n.js"
import { el } from "./web-utils.js"
import { fullArgText, argsLine } from "./tool-card-text.js"

const TOOL_CWD_CHARS = 64

function fieldText(value) {
  return typeof value === "string" ? value.trim() : ""
}

function toolLocationOf(data) {
  const source = data !== null && typeof data === "object" ? data : {}
  const nested = source.machine !== null && typeof source.machine === "object" ? source.machine : {}
  const id = fieldText(source.machineId) || fieldText(nested.id)
  const name = fieldText(source.machineName) || fieldText(nested.name)
  const cwd = fieldText(source.cwd) || fieldText(nested.cwd)
  if (id === "local" || name === "local" || name === t("focus.local-machine")) return null
  if (id === "" && name === "" && cwd === "") return null
  const device = name !== "" ? name : id
  return { id, device, cwd }
}

function shortToolCwd(cwd) {
  const raw = typeof cwd === "string" ? cwd : ""
  const max = TOOL_CWD_CHARS
  if (raw.length <= max) return raw
  const head = Math.max(4, Math.ceil((max - 1) / 2))
  const tail = Math.max(4, max - 1 - head)
  return `${raw.slice(0, head)}…${raw.slice(raw.length - tail)}`
}

function locationLine(loc) {
  if (loc === null || typeof loc !== "object") return ""
  if (loc.device !== "" && loc.cwd !== "") return `${loc.device} · ${loc.cwd}`
  return loc.device !== "" ? loc.device : loc.cwd
}

function removeNode(node) {
  if (!node) return
  if (typeof node.remove === "function") {
    node.remove()
    return
  }
  const parent = node.parentNode || node.parentElement
  if (parent && typeof parent.removeChild === "function") parent.removeChild(node)
}

function syncMachineChip(card, loc) {
  if (!card || !card.headRightEl) return null
  if (loc === null) {
    if (card.machineEl) removeNode(card.machineEl)
    card.machineEl = null
    return null
  }
  if (!card.machineEl) {
    const chip = el("span", "tool-machine", loc.device || shortToolCwd(loc.cwd))
    chip.dataset.machineId = loc.id
    card.headRightEl.insertBefore(chip, card.durEl || null)
    card.machineEl = chip
  }
  card.machineEl.textContent = loc.device || shortToolCwd(loc.cwd)
  card.machineEl.title = locationLine(loc)
  return card.machineEl
}

function applyBashLocation(card, loc) {
  if (!card || loc === null) return
  const name = String(card.nameEl && card.nameEl.textContent ? card.nameEl.textContent : "").trim()
  if (name !== "bash") return
  const prefix = locationLine(loc)
  if (prefix === "") return
  const line = argsLine(card.argsRaw)
  const shown = line === "" ? prefix : `${prefix}  ·  ${line}`
  if (card.argsValueEl) {
    card.argsValueEl.textContent = shown
    card.argsValueEl.title = shown
  }
  const full = fullArgText(card.argsRaw)
  card.argsFullText = full === "" ? prefix : `${prefix}\n${full}`
}

function applyToolMachine(card, data) {
  if (!card || card.kind !== "tool") return null
  const loc = toolLocationOf(data)
  if (loc === null && card.toolLocation) return card.toolLocation
  card.toolLocation = loc
  syncMachineChip(card, loc)
  applyBashLocation(card, loc)
  return loc
}

export { TOOL_CWD_CHARS, toolLocationOf, shortToolCwd, locationLine, applyToolMachine }
