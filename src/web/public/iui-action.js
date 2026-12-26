import { t, onLocaleChange } from "./i18n.js"
let IUI_ACTION_LABELS = {
  workers: t("iui.concurrency"),
  cache: t("focus.cache"),
  mode: t("iui.mode"),
  note: t("iui.note"),
  height: t("iui.height"),
  weight: t("iui.weight"),
  gender: t("iui.gender"),
  bmi: "BMI",
  range: t("iui.time-range"),
  level: t("iui.level"),
  enabled: t("capabilities.enable"),
  title: t("iui.title"),
  threshold: t("charts.threshold"),
}
onLocaleChange(() => { IUI_ACTION_LABELS = {
  workers: t("iui.concurrency"),
  cache: t("focus.cache"),
  mode: t("iui.mode"),
  note: t("iui.note"),
  height: t("iui.height"),
  weight: t("iui.weight"),
  gender: t("iui.gender"),
  bmi: "BMI",
  range: t("iui.time-range"),
  level: t("iui.level"),
  enabled: t("capabilities.enable"),
  title: t("iui.title"),
  threshold: t("charts.threshold"),
} })

const IUI_ACTION_DEPTH = 4

const IUI_ACTION_EMPTY = "—"

function actionLabel(key) {
  const text = String(key)
  return Object.prototype.hasOwnProperty.call(IUI_ACTION_LABELS, text) ? IUI_ACTION_LABELS[text] : text
}

function actionEmpty() {
  return { text: IUI_ACTION_EMPTY, kind: "empty" }
}

function isActionObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function safeStringify(value) {
  try {
    const json = JSON.stringify(value)
    if (typeof json === "string") return json
  } catch {}
  try {
    return String(value)
  } catch {
    return IUI_ACTION_EMPTY
  }
}

function nestedActionValue(value) {
  const text = safeStringify(value)
  return text === "" || text === IUI_ACTION_EMPTY ? actionEmpty() : { text, kind: "nested" }
}

export function iuiActionValue(value, depth = 0) {
  if (value === null || value === undefined) return actionEmpty()
  if (typeof value === "boolean") return { text: value ? t("iui.on") : t("focus.closed"), kind: "boolean", bool: value }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { text: String(value), kind: "number" } : actionEmpty()
  }
  if (typeof value === "bigint") return { text: String(value), kind: "number" }
  if (typeof value === "string") {
    return value.trim() === "" ? actionEmpty() : { text: value, kind: "string" }
  }
  if (Array.isArray(value)) {
    if (depth >= IUI_ACTION_DEPTH) return nestedActionValue(value)
    const parts = []
    for (const item of value) {
      const formatted = iuiActionValue(item, depth + 1)
      if (formatted.text !== IUI_ACTION_EMPTY) parts.push(formatted.text)
    }
    return parts.length === 0 ? actionEmpty() : { text: parts.join(t("format.listSeparator")), kind: "list" }
  }
  if (isActionObject(value)) {
    const keys = Object.keys(value)
    if (keys.length === 0) return actionEmpty()
    if (depth >= IUI_ACTION_DEPTH) return nestedActionValue(value)
    const parts = []
    for (const key of keys) {
      const formatted = iuiActionValue(value[key], depth + 1)
      parts.push(`${actionLabel(key)} ${formatted.text}`)
    }
    return parts.length === 0 ? actionEmpty() : { text: parts.join(t("format.clauseSeparator")), kind: "object" }
  }
  if (typeof value === "symbol" || typeof value === "function") return actionEmpty()
  return nestedActionValue(value)
}

export function iuiActionFields(context) {
  if (!isActionObject(context)) {
    const formatted = iuiActionValue(context)
    return [{ key: "value", label: t("iui.content"), value: context, text: formatted.text, kind: formatted.kind, bool: formatted.bool }]
  }
  const rows = []
  const walk = (object, prefix, depth) => {
    for (const rawKey of Object.keys(object)) {
      const key = String(rawKey)
      const value = object[rawKey]
      const path = prefix === "" ? key : `${prefix}.${key}`
      const nested = isActionObject(value) && Object.keys(value).length > 0
      if (nested && depth < IUI_ACTION_DEPTH) {
        walk(value, path, depth + 1)
        continue
      }
      const formatted = nested ? nestedActionValue(value) : iuiActionValue(value)
      const label = prefix === "" ? actionLabel(key) : `${prefix} · ${actionLabel(key)}`
      rows.push({ key: path, label, value, text: formatted.text, kind: formatted.kind, bool: formatted.bool })
    }
  }
  walk(context, "", 0)
  return rows
}

function parseJsonText(text) {
  if (text.trim() === "") return null
  try {
    return { value: JSON.parse(text) }
  } catch {
    return null
  }
}

function findLegacyMarker(text) {
  let found = null
  for (const match of text.matchAll(/[（(]OpenUI action[:：]/g)) {
    found = { index: match.index ?? -1, length: match[0].length }
  }
  return found
}

function trailingClose(tail) {
  const trimmed = tail.trim()
  if (trimmed === "") return null
  const residual = /^([\s\S]*[）)])\s*@ToAssistant\b[\s\S]*$/.exec(trimmed)
  if (residual !== null) return residual[1].slice(0, -1)
  const last = trimmed[trimmed.length - 1]
  if (last === "）" || last === ")") return trimmed.slice(0, -1)
  return null
}

function cleanLegacyTitle(raw) {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("@ToAssistant"))
  const joined = lines.join("\n")
  const at = joined.indexOf("@ToAssistant")
  return (at >= 0 ? joined.slice(0, at) : joined).trim()
}

function parseQuotedTitle(raw) {
  const text = raw.trim()
  if (text.length < 2) return null
  if (text.startsWith('"')) {
    try {
      const value = JSON.parse(text)
      return typeof value === "string" ? value : null
    } catch {
      return null
    }
  }
  if (!text.startsWith("'") || !text.endsWith("'")) return null
  const inner = text.slice(1, -1).replace(/\\(.)/g, "$1")
  return inner
}

function parseToAssistantCall(text) {
  const match = /^@ToAssistant\s*\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*(?:,\s*([\s\S]*?))?\s*\)\s*$/.exec(text.trim())
  if (match === null) return null
  const title = parseQuotedTitle(match[1])
  if (title === null || title.trim() === "") return null
  const json = (match[2] ?? "").trim()
  if (json === "") return null
  const parsed = parseJsonText(json)
  if (parsed === null) return null
  return { title: title.trim(), context: parsed.value, json }
}

function titleOfToAssistant(raw) {
  const at = raw.lastIndexOf("@ToAssistant")
  if (at < 0) return ""
  const call = parseToAssistantCall(raw.slice(at))
  return call === null ? "" : call.title
}

function buildParsed(title, context, json, raw) {
  return {
    title,
    context,
    fields: iuiActionFields(context),
    json,
    raw,
  }
}

function parseLegacyAction(text) {
  const trimmed = text.trim()
  const marker = findLegacyMarker(trimmed)
  if (marker === null || marker.index <= 0) return null
  const titleRaw = trimmed.slice(0, marker.index)
  let title = cleanLegacyTitle(titleRaw)
  if (title === "") title = titleOfToAssistant(titleRaw)
  if (title === "") return null
  const tail = trimmed.slice(marker.index + marker.length)
  const jsonSource = trailingClose(tail)
  if (jsonSource === null) return null
  const json = jsonSource.trim()
  if (json === "") return null
  const parsed = parseJsonText(json)
  if (parsed === null) return null
  return buildParsed(title, parsed.value, json, text)
}

function parseNewAction(text) {
  const trimmed = text.trim()
  if (trimmed === "") return null
  let firstColon = -1
  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index]
    if (ch !== ":" && ch !== "：") continue
    if (firstColon < 0) firstColon = index
    const title = trimmed.slice(0, index).trim()
    if (title === "") continue
    const json = trimmed.slice(index + 1).trim()
    if (json === "") continue
    const composite = json.startsWith("{") || json.startsWith("[")
    if (!composite && index !== firstColon) continue
    const parsed = parseJsonText(json)
    if (parsed === null) continue
    return buildParsed(title, parsed.value, json, text)
  }
  return null
}

function parseEmbeddedToAssistant(text) {
  const trimmed = text.trim()
  const at = trimmed.lastIndexOf("@ToAssistant")
  if (at < 0) return null
  const call = parseToAssistantCall(trimmed.slice(at))
  if (call === null) return null
  const prefix = cleanLegacyTitle(trimmed.slice(0, at))
  const title = prefix !== "" ? prefix : call.title
  return buildParsed(title, call.context, call.json, text)
}

export function parseIuiActionMessage(text) {
  if (typeof text !== "string" || text.trim() === "") return null
  const legacy = parseLegacyAction(text)
  if (legacy !== null) return legacy
  const fresh = parseNewAction(text)
  if (fresh !== null) return fresh
  return parseEmbeddedToAssistant(text)
}

function actionNode(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function actionSummaryText(parsed) {
  if (parsed.fields.length === 0) return t("iui.no-fields-attached")
  return parsed.fields
    .slice(0, 3)
    .map((field) => `${field.label} ${field.text}`)
    .join(" · ")
}

function actionFieldsNode(doc, parsed) {
  const body = actionNode(doc, "div", "iui-action-body")
  if (parsed.fields.length === 0) {
    body.appendChild(actionNode(doc, "p", "iui-action-empty", t("iui.no-fields-attached")))
  } else {
    const list = actionNode(doc, "dl", "iui-action-fields")
    for (const field of parsed.fields) {
      const row = actionNode(doc, "div", "iui-action-field")
      row.setAttribute("data-key", field.key)
      row.appendChild(actionNode(doc, "dt", "iui-action-label", field.label))
      const value = actionNode(doc, "dd", "iui-action-value", field.text)
      value.setAttribute("data-kind", field.kind)
      if (field.bool !== undefined) value.setAttribute("data-bool", field.bool ? "true" : "false")
      row.appendChild(value)
      list.appendChild(row)
    }
    body.appendChild(list)
  }
  const raw = actionNode(doc, "details", "iui-action-raw")
  raw.appendChild(actionNode(doc, "summary", "iui-action-raw-summary", t("iui.raw-response")))
  const rawText = actionNode(doc, "pre", "iui-action-raw-text", parsed.raw)
  rawText.setAttribute("data-rv-copy", "1")
  raw.appendChild(rawText)
  body.appendChild(raw)
  return body
}

export function renderIuiActionMessage(parsed, doc = typeof document === "undefined" ? null : document) {
  if (!parsed || !doc || typeof doc.createElement !== "function") return null
  const card = actionNode(doc, "details", "iui-action-message user-text")
  card.setAttribute("data-iui-action", "message")
  const summary = actionNode(doc, "summary", "iui-action-summary")
  summary.appendChild(actionNode(doc, "span", "user-mark", "›"))
  summary.appendChild(actionNode(doc, "span", "iui-action-title", parsed.title))
  summary.appendChild(actionNode(doc, "span", "iui-action-peek", actionSummaryText(parsed)))
  const chevron = actionNode(doc, "span", "iui-action-chevron")
  chevron.setAttribute("aria-hidden", "true")
  summary.appendChild(chevron)
  card.appendChild(summary)
  card.appendChild(actionFieldsNode(doc, parsed))
  return card
}
