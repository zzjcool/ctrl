import { iconMarkup } from "./icons.js"

export const CHIP_TONES = ["neutral", "busy", "ok", "warn", "fail", "muted"]

export const CHIP_VARIANTS = ["pill", "dot", "count"]

export const CHIP_ATTR = "data-chip"

export const CHIP_VARIANT_ATTR = "data-chip-variant"

const TONE_BY_STATE = new Map([
  ["busy", "busy"],
  ["running", "busy"],
  ["doing", "busy"],
  ["pending", "busy"],
  ["queued", "busy"],
  ["open", "busy"],
  ["streaming", "busy"],
  ["ok", "ok"],
  ["done", "ok"],
  ["applied", "ok"],
  ["exited", "ok"],
  ["success", "ok"],
  ["accepted", "ok"],
  ["passed", "ok"],
  ["warn", "warn"],
  ["blocked", "warn"],
  ["stopped", "muted"],
  ["review", "warn"],
  ["waiting", "warn"],
  ["paused", "warn"],
  ["stale", "warn"],
  ["clamped", "warn"],
  ["fail", "fail"],
  ["failed", "fail"],
  ["error", "fail"],
  ["killed", "fail"],
  ["lost", "fail"],
  ["discarded", "fail"],
  ["dropped", "fail"],
  ["missing", "fail"],
  ["invalid", "fail"],
  ["muted", "muted"],
  ["archived", "muted"],
  ["idle", "neutral"],
  ["none", "neutral"],
  ["unknown", "neutral"],
  ["neutral", "neutral"],
])

export function chipToneOf(value) {
  const key = String(value === undefined || value === null ? "" : value)
    .trim()
    .toLowerCase()
  if (CHIP_TONES.includes(key)) return key
  return TONE_BY_STATE.get(key) ?? "neutral"
}

function variantOf(options) {
  return CHIP_VARIANTS.includes(options.variant) ? options.variant : "pill"
}

function toneOf(options) {
  if (typeof options.tone === "string" && options.tone !== "") return chipToneOf(options.tone)
  return chipToneOf(options.state)
}

function classOf(options) {
  const names = []
  if (typeof options.className === "string" && options.className.trim() !== "") names.push(options.className.trim())
  return names.join(" ")
}

function labelOf(options) {
  const value = options.label === undefined ? options.text : options.label
  return value === undefined || value === null ? "" : String(value)
}

function escapeText(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function escapeAttr(value) {
  return escapeText(value).replace(/"/g, "&quot;")
}

function coreOf(options) {
  const variant = variantOf(options)
  const classes = classOf(options)
  const tag = options.tag === undefined ? "span" : String(options.tag)
  const attributes = []
  if (classes !== "") attributes.push(["class", classes])
  attributes.push([CHIP_ATTR, toneOf(options)])
  if (variant !== "pill") attributes.push([CHIP_VARIANT_ATTR, variant])
  if (typeof options.title === "string" && options.title !== "") attributes.push(["title", options.title])
  if (typeof options.id === "string" && options.id !== "") attributes.push(["id", options.id])
  const extra = options.attrs === undefined || options.attrs === null ? {} : options.attrs
  for (const name of Object.keys(extra)) attributes.push([name, String(extra[name])])
  return { tag, variant, attributes, label: labelOf(options) }
}

function iconOf(options) {
  if (typeof options.icon !== "string" || options.icon === "") return ""
  return iconMarkup(options.icon, options.iconClassName === undefined ? "ui-chip-mark" : String(options.iconClassName))
}

export function chipMarkup(options) {
  const opts = options === undefined || options === null ? {} : options
  const core = coreOf(opts)
  const pieces = core.attributes.map(([name, value]) => `${name}="${escapeAttr(value)}"`)
  const dot = core.variant === "dot" ? '<span class="ui-chip-pip" aria-hidden="true"></span>' : ""
  return `<${core.tag} ${pieces.join(" ")}>${iconOf(opts)}${dot}${escapeText(core.label)}</${core.tag}>`
}

export function createChip(options) {
  const opts = options === undefined || options === null ? {} : options
  const doc = opts.doc ?? (typeof document === "undefined" ? null : document)
  if (!doc || typeof doc.createElement !== "function") return null
  const core = coreOf(opts)
  const chip = doc.createElement(core.tag)
  for (const [name, value] of core.attributes) {
    if (name === "class") chip.className = value
    else chip.setAttribute(name, String(value))
  }
  const icon = iconOf(opts)
  if (icon !== "") chip.innerHTML = icon
  if (core.variant === "dot") {
    const pip = doc.createElement("span")
    pip.className = "ui-chip-pip"
    pip.setAttribute("aria-hidden", "true")
    chip.appendChild(pip)
  }
  if (core.label === "") return chip
  if (icon === "" && core.variant !== "dot") chip.textContent = core.label
  else chip.appendChild(doc.createTextNode(core.label))
  return chip
}
