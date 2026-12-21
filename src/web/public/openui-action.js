const OPENUI_ACTION_MARKER = "\n（OpenUI action："

const OPENUI_ACTION_CLOSE = "）"

const OPENUI_ACTION_LABELS = {
  workers: "并发数",
  cache: "缓存",
  mode: "模式",
  note: "备注",
}

function actionLabel(key) {
  const text = String(key)
  return Object.prototype.hasOwnProperty.call(OPENUI_ACTION_LABELS, text) ? OPENUI_ACTION_LABELS[text] : text
}

function actionEmpty() {
  return { text: "—", kind: "empty" }
}

function isActionObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function openuiActionValue(value, depth = 0) {
  if (depth > 6) return { text: "…", kind: "nested" }
  if (value === null || value === undefined) return actionEmpty()
  if (typeof value === "boolean") return { text: value ? "开启" : "关闭", kind: "boolean", bool: value }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { text: String(value), kind: "number" } : actionEmpty()
  }
  if (typeof value === "string") {
    return value.trim() === "" ? actionEmpty() : { text: value, kind: "string" }
  }
  if (Array.isArray(value)) {
    const parts = []
    for (const item of value) {
      const formatted = openuiActionValue(item, depth + 1)
      if (formatted.text !== "—") parts.push(formatted.text)
    }
    return parts.length === 0 ? actionEmpty() : { text: parts.join("、"), kind: "list" }
  }
  if (isActionObject(value)) {
    const parts = []
    for (const key of Object.keys(value)) {
      const formatted = openuiActionValue(value[key], depth + 1)
      parts.push(`${actionLabel(key)} ${formatted.text}`)
    }
    return parts.length === 0 ? actionEmpty() : { text: parts.join("；"), kind: "object" }
  }
  return actionEmpty()
}

export function openuiActionFields(context) {
  if (!isActionObject(context)) {
    const formatted = openuiActionValue(context)
    return [{ key: "value", label: "内容", value: context, text: formatted.text, kind: formatted.kind, bool: formatted.bool }]
  }
  const rows = []
  const walk = (object, prefix, depth) => {
    for (const rawKey of Object.keys(object)) {
      const key = String(rawKey)
      const value = object[rawKey]
      const path = prefix === "" ? key : `${prefix}.${key}`
      if (isActionObject(value) && Object.keys(value).length > 0 && depth < 4) {
        walk(value, path, depth + 1)
        continue
      }
      const formatted = openuiActionValue(value)
      const label = prefix === "" ? actionLabel(key) : `${prefix} · ${actionLabel(key)}`
      rows.push({ key: path, label, value, text: formatted.text, kind: formatted.kind, bool: formatted.bool })
    }
  }
  walk(context, "", 0)
  return rows
}

export function parseOpenuiActionMessage(text) {
  if (typeof text !== "string") return null
  const trimmed = text.replace(/\s+$/u, "")
  const at = trimmed.lastIndexOf(OPENUI_ACTION_MARKER)
  if (at < 0 || !trimmed.endsWith(OPENUI_ACTION_CLOSE)) return null
  const title = trimmed.slice(0, at).trim()
  if (title === "") return null
  const json = trimmed.slice(at + OPENUI_ACTION_MARKER.length, trimmed.length - OPENUI_ACTION_CLOSE.length).trim()
  if (json === "") return null
  let context
  try {
    context = JSON.parse(json)
  } catch {
    return null
  }
  return {
    title,
    context,
    fields: openuiActionFields(context),
    json,
    raw: text,
    suffix: `（OpenUI action：${json}）`,
  }
}

function actionNode(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function actionSummaryText(parsed) {
  if (parsed.fields.length === 0) return "未附带字段"
  return parsed.fields
    .slice(0, 3)
    .map((field) => `${field.label} ${field.text}`)
    .join(" · ")
}

function actionFieldsNode(doc, parsed) {
  const body = actionNode(doc, "div", "openui-action-body")
  if (parsed.fields.length === 0) {
    body.appendChild(actionNode(doc, "p", "openui-action-empty", "未附带字段"))
  } else {
    const list = actionNode(doc, "dl", "openui-action-fields")
    for (const field of parsed.fields) {
      const row = actionNode(doc, "div", "openui-action-field")
      row.setAttribute("data-key", field.key)
      row.appendChild(actionNode(doc, "dt", "openui-action-label", field.label))
      const value = actionNode(doc, "dd", "openui-action-value", field.text)
      value.setAttribute("data-kind", field.kind)
      if (field.bool !== undefined) value.setAttribute("data-bool", field.bool ? "true" : "false")
      row.appendChild(value)
      list.appendChild(row)
    }
    body.appendChild(list)
  }
  const raw = actionNode(doc, "details", "openui-action-raw")
  raw.appendChild(actionNode(doc, "summary", "openui-action-raw-summary", "原始回传"))
  raw.appendChild(actionNode(doc, "pre", "openui-action-raw-text", parsed.raw))
  body.appendChild(raw)
  return body
}

export function renderOpenuiActionMessage(parsed, doc = typeof document === "undefined" ? null : document) {
  if (!parsed || !doc || typeof doc.createElement !== "function") return null
  const card = actionNode(doc, "details", "openui-action-message user-text")
  card.setAttribute("data-openui-action", "message")
  card.setAttribute("open", "")
  const summary = actionNode(doc, "summary", "openui-action-summary")
  summary.appendChild(actionNode(doc, "span", "user-mark", "›"))
  summary.appendChild(actionNode(doc, "span", "openui-action-title", parsed.title))
  summary.appendChild(actionNode(doc, "span", "openui-action-peek", actionSummaryText(parsed)))
  summary.appendChild(actionNode(doc, "span", "openui-action-chevron"))
  card.appendChild(summary)
  card.appendChild(actionFieldsNode(doc, parsed))
  return card
}
