import { t, onLocaleChange } from "./i18n.js"
export const IUI_FENCE_LANG = "intelligent-ui"
export const IUI_SOURCE_LIMIT = 32 * 1024
export const IUI_STATEMENT_LIMIT = 240
export const IUI_NODE_LIMIT = 400
export const IUI_DEPTH_LIMIT = 20
export const IUI_PARSE_DEPTH_LIMIT = 64
export const IUI_TABLE_ROW_LIMIT = 100
export const IUI_TABLE_COLUMN_LIMIT = 12
export const IUI_BAR_LIMIT = 20
export const IUI_OPTION_LIMIT = 30
export const IUI_TEXT_LIMIT = 4000
export const IUI_CELL_LIMIT = 1000
export const IUI_LABEL_LIMIT = 160
export const IUI_INPUT_LIMIT = 500
export const IUI_ACTION_TEXT_LIMIT = 8000
export const IUI_ACTION_RATE_WINDOW_MS = 10000
export const IUI_ACTION_RATE_LIMIT = 6
export let IUI_INVALID_NOTE = t("iui.this-interactive-ui-could-not-be-rendered-sh")
onLocaleChange(() => { IUI_INVALID_NOTE = t("iui.this-interactive-ui-could-not-be-rendered-sh") })
export let IUI_PENDING_TEXT = t("iui.generating-interactive-ui")
onLocaleChange(() => { IUI_PENDING_TEXT = t("iui.generating-interactive-ui") })
export let IUI_STREAM_TEXT = t("iui.generating")
onLocaleChange(() => { IUI_STREAM_TEXT = t("iui.generating") })
export const IUI_DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype", "call", "apply", "bind"])

export function iuiClip(value, limit) {
  const text = String(value ?? "")
  if (text.length <= limit) return text
  return text.slice(0, Math.max(0, limit - 1)) + "…"
}

export function iuiFormatNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function iuiFormatValue(value, limit = IUI_TEXT_LIMIT) {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return iuiClip(value, limit)
  if (typeof value === "number") return iuiFormatNumber(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  if (Array.isArray(value)) {
    const items = []
    for (const item of value.slice(0, 100)) items.push(iuiFormatValue(item, 200))
    return iuiClip(items.join(", "), limit)
  }
  if (typeof value === "object") {
    try {
      return iuiClip(JSON.stringify(value), limit)
    } catch {
      return ""
    }
  }
  return iuiClip(String(value), limit)
}

export function iuiClone(value, depth = 0) {
  if (value === null || typeof value !== "object") return value
  if (depth > 8) return null
  if (Array.isArray(value)) return value.map((item) => iuiClone(item, depth + 1))
  const out = {}
  for (const key of Object.keys(value)) {
    if (IUI_DANGEROUS_KEYS.has(key)) continue
    out[key] = iuiClone(value[key], depth + 1)
  }
  return out
}

export function iuiSafeUrl(url) {
  const raw = String(url ?? "")
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    if (code < 32 || code === 127) return false
  }
  const text = raw.trim()
  if (text === "" || text.length > 2048) return false
  if (text.includes("\\")) return false
  if (text.startsWith("//")) return false
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text)
  if (scheme === null) return false
  const name = scheme[1].toLowerCase()
  return name === "http" || name === "https"
}

export function iuiIsCallable(value) {
  return typeof value === "function" || (value !== null && typeof value === "object" && value.__iuiClosure === true)
}
