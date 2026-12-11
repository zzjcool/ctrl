import { iconMarkup } from "./icons.js"
import { byteText } from "./upload.js"

const MARKER = /\[(image|file):([^\]\n]*)\]/gu

const PLACEHOLDER = /^[\s.．。…·]*$/u

let held = []

let paint = () => {}

export function basenameOf(file) {
  const raw = String(file ?? "")
  return raw.split("/").pop() || raw
}

export function markerOf(attachment) {
  const kind = attachment && attachment.kind === "image" ? "image" : "file"
  return `[${kind}:${attachment.path}]`
}

export function chipText(file, bytes) {
  const label = basenameOf(file)
  const size = Number(bytes)
  return Number.isFinite(size) && size > 0 ? `${label} · ${byteText(size)}` : label
}

export function messageText(prose, attachments) {
  const markers = (attachments || []).map(markerOf).join(" ")
  const words = String(prose ?? "").trim()
  if (markers === "") return words
  if (words === "") return markers
  return `${markers} ${words}`
}

function tidy(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/gu, " ").trim())
    .join("\n")
    .trim()
}

export function readMarkers(text) {
  const attachments = []
  const prose = String(text ?? "").replace(MARKER, (whole, kind, payload) => {
    const path = String(payload).trim()
    if (path === "" || PLACEHOLDER.test(path)) return whole
    attachments.push({ kind, path })
    return " "
  })
  return { prose: tidy(prose), attachments }
}

function stripBox() {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById("composer-attach")
}

function chipOf(attachment) {
  const node = document.createElement("button")
  node.type = "button"
  node.className = "user-file composer-chip"
  node.title = String(attachment.path)
  node.setAttribute("aria-label", `移除 ${basenameOf(attachment.path)}`)
  if (node.dataset) node.dataset.path = String(attachment.path)
  const label = document.createElement("span")
  label.className = "composer-chip-text"
  label.textContent = chipText(attachment.path, attachment.bytes)
  const mark = document.createElement("span")
  mark.className = "composer-chip-x"
  mark.setAttribute("aria-hidden", "true")
  mark.innerHTML = iconMarkup("x")
  node.appendChild(label)
  node.appendChild(mark)
  node.addEventListener("click", () => {
    if (!dropAttachment(attachment.path)) return
    const field = typeof document === "undefined" ? null : document.getElementById("input")
    if (field && typeof field.focus === "function") field.focus()
  })
  return node
}

function render() {
  const box = stripBox()
  if (box !== null) {
    const nodes = held.map(chipOf)
    if (typeof box.replaceChildren === "function") box.replaceChildren(...nodes)
    else {
      while (box.firstChild) box.removeChild(box.firstChild)
      for (const node of nodes) box.appendChild(node)
    }
    box.hidden = held.length === 0
  }
  paint(held.length)
}

export function setAttachChange(run) {
  if (typeof run === "function") paint = run
}

export function attachmentList() {
  return held.slice()
}

export function addAttachment(attachment) {
  if (!attachment || typeof attachment.path !== "string" || attachment.path === "") return false
  const kind = attachment.kind === "image" ? "image" : "file"
  if (held.some((item) => item.path === attachment.path && item.kind === kind)) return false
  const bytes = Number(attachment.bytes)
  held = [...held, { path: attachment.path, kind, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0 }]
  render()
  return true
}

export function dropAttachment(path) {
  const before = held.length
  held = held.filter((item) => item.path !== path)
  if (held.length === before) return false
  render()
  return true
}

export function takeAttachments() {
  const taken = held
  held = []
  render()
  return taken
}

export function putAttachments(list) {
  for (const attachment of list || []) {
    const kind = attachment && attachment.kind === "image" ? "image" : "file"
    if (!attachment || typeof attachment.path !== "string" || attachment.path === "") continue
    if (held.some((item) => item.path === attachment.path && item.kind === kind)) continue
    const bytes = Number(attachment.bytes)
    held = [...held, { path: attachment.path, kind, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0 }]
  }
  render()
}

export function absorbMarkers(text) {
  const parsed = readMarkers(text)
  for (const attachment of parsed.attachments) addAttachment(attachment)
  return parsed.prose
}

export function composeMessage(prose) {
  return messageText(prose, held)
}

export function __resetAttachments() {
  held = []
  paint = () => {}
}
