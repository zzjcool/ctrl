import { t } from "./i18n.js"
import { request } from "./api.js"
import { el } from "./web-utils.js"
import { PREVIEW_FILE_LIMIT, previewBind, previewCardNode } from "./preview.js"

const PREVIEW_META_REQUEST = "/api/v1/preview?path="
const PREVIEW_META_SUFFIX = "&meta=1"
const PREVIEW_HTML_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:html?|htm)$/i
const PREVIEW_DIR_REF = /\.previews[\\/]([A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:html?|htm))(?![A-Za-z0-9_])(?!\.[A-Za-z0-9_])/gi
const PREVIEW_API_REF = /\/api\/(?:v\d+\/)?preview\?path=([^)\s"'<>`，。；、）】&]+)/gi
const PREVIEW_TIMESTAMP_REF = /(?:^|[^A-Za-z0-9_.-])(preview-\d{8}-\d{6}-\d{3}\.html?)(?![A-Za-z0-9_])(?!\.[A-Za-z0-9_])/gi

const metaCache = new Map()

function previewFileName(value) {
  const raw = String(value ?? "").trim()
  if (raw === "" || raw.length > 240) return ""
  const parts = raw.split(/[\\/]/)
  const leaf = parts[parts.length - 1] ?? ""
  return PREVIEW_HTML_NAME.test(leaf) ? leaf : ""
}

function decodePreviewParam(raw) {
  const value = String(raw ?? "").trim()
  if (value === "") return ""
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {
    decoded = value
  }
  if (decoded.split(/[\\/]/).includes("..")) return ""
  return previewFileName(decoded)
}

export function extractPreviewFiles(source) {
  const text = typeof source === "string" ? source : String(source ?? "")
  const found = []
  for (const match of text.matchAll(PREVIEW_DIR_REF)) {
    const name = previewFileName(match[1])
    if (name !== "") found.push({ index: match.index ?? 0, name })
  }
  for (const match of text.matchAll(PREVIEW_API_REF)) {
    const name = decodePreviewParam(match[1])
    if (name !== "") found.push({ index: match.index ?? 0, name })
  }
  for (const match of text.matchAll(PREVIEW_TIMESTAMP_REF)) {
    const name = match[1] ?? ""
    const index = (match.index ?? 0) + match[0].length - name.length
    const checked = previewFileName(name)
    if (checked !== "") found.push({ index, name: checked })
  }
  found.sort((left, right) => left.index - right.index)
  const seen = new Set()
  const files = []
  for (const entry of found) {
    const key = entry.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    files.push(entry.name)
  }
  return files
}

export function formatPreviewBytes(bytes) {
  const size = Number(bytes)
  if (!Number.isFinite(size) || size <= 0) return ""
  return t("deliverable.0-bytes", [Math.round(size).toLocaleString("en-US")])
}

export function resetDeliverablePreviewCache() {
  metaCache.clear()
}

function previewMeta(file) {
  const key = file.toLowerCase()
  const cached = metaCache.get(key)
  if (cached !== undefined) return cached
  const url = `${PREVIEW_META_REQUEST}${encodeURIComponent(file)}${PREVIEW_META_SUFFIX}`
  const pending = request(url).then(
    (data) => {
      const exists = data !== null && typeof data === "object" && data.exists === true
      const bytes = data !== null && typeof data === "object" && typeof data.bytes === "number" && Number.isFinite(data.bytes) ? data.bytes : 0
      return { exists: exists && bytes >= 0 && bytes <= PREVIEW_FILE_LIMIT, bytes }
    },
    () => ({ exists: false, bytes: 0 }),
  )
  metaCache.set(key, pending)
  return pending
}

export function mountPreviewCards(parent, sources) {
  if (!parent || typeof parent.appendChild !== "function") return null
  const texts = Array.isArray(sources) ? sources : [sources]
  const files = extractPreviewFiles(texts.filter((value) => typeof value === "string").join("\n"))
  if (files.length === 0) return null
  return Promise.all(files.map((file) => previewMeta(file).then((meta) => ({ file, meta })))).then((entries) => {
    if (typeof parent.isConnected === "boolean" && !parent.isConnected) return null
    const box = el("div", "focus-detail-previews")
    for (const entry of entries) {
      if (!entry.meta.exists) continue
      const size = formatPreviewBytes(entry.meta.bytes)
      const note = size === "" ? t("deliverable.html-report") : t("deliverable.0-html-report", [size])
      const card = previewCardNode(document, entry.file, { note, label: t("deliverable.view-preview") })
      if (card === null) continue
      card.classList.add("focus-preview-card")
      box.appendChild(card)
    }
    if (box.childElementCount === 0) return null
    parent.appendChild(box)
    previewBind()
    return box
  })
}
