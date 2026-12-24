import { oneLine } from "./web-utils.js"

const ARG_PRIORITY = ["cmd", "command", "path", "query", "task", "pattern", "text", "id", "url", "name"]

function rankKey(key) {
  const index = ARG_PRIORITY.indexOf(key)
  return index === -1 ? ARG_PRIORITY.length : index
}
function valueText(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
function argsLine(args) {
  if (args === null || args === undefined) return ""
  if (typeof args !== "object") return oneLine(valueText(args)).slice(0, 300)
  const keys = Object.keys(args)
  if (!keys.length) return ""
  const ordered = keys.slice().sort((a, b) => rankKey(a) - rankKey(b) || a.localeCompare(b))
  const parts = []
  for (const key of ordered.slice(0, 5)) {
    parts.push(`${key}: ${oneLine(valueText(args[key])).slice(0, 220)}`)
  }
  if (ordered.length > 5) parts.push(`+${ordered.length - 5}`)
  return parts.join("  ·  ")
}
function fullArgText(args) {
  if (args === null || args === undefined) return ""
  if (typeof args === "string") return args
  if (typeof args === "number" || typeof args === "boolean") return String(args)
  try {
    return JSON.stringify(args, null, 2)
  } catch {
    return String(args)
  }
}
function byteLength(text) {
  const source = String(text ?? "")
  if (typeof TextEncoder === "function") return new TextEncoder().encode(source).length
  return source.length
}
function formatBytes(bytes) {
  const size = Number(bytes)
  if (!Number.isFinite(size) || size < 0) return ""
  if (size < 1024) return `${Math.round(size)} B`
  if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1048576).toFixed(1)} MB`
}

export { ARG_PRIORITY, valueText, argsLine, fullArgText, byteLength, formatBytes }
