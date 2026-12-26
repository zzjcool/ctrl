import { t } from "./i18n.js"
import { FILES_API } from "./constants.js"

const KILOBYTE = 1024

const MEGABYTE = 1024 * 1024

const PERCENT = 100

const UPLOAD_TIMEOUT_MS = 120_000

export function uploadErrorMessage(error) {
  const raw =
    typeof error === "string"
      ? error
      : error && typeof error.message === "string" && error.message
        ? error.message
        : String(error)
  const lower = raw.toLowerCase()
  if (lower.includes("unsupported video")) return t("upload.unsupported-video-format-supported-mp4-mov-m")
  if (lower.includes("invalid video")) return t("upload.video-file-is-invalid-or-corrupted")
  if (lower.includes("too large")) return t("upload.file-exceeds-size-limit")
  return raw
}

export function byteText(value) {
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes >= MEGABYTE) return `${(bytes / MEGABYTE).toFixed(1)} MB`
  if (bytes >= KILOBYTE) return `${Math.round(bytes / KILOBYTE)} KB`
  return `${Math.round(bytes)} B`
}

export function percentText(loaded, total) {
  const sent = Number(loaded)
  const size = Number(total)
  if (!Number.isFinite(size) || size <= 0) return "0%"
  const share = Math.round((Math.min(Math.max(Number.isFinite(sent) ? sent : 0, 0), size) / size) * PERCENT)
  return `${share}%`
}

export function progressText(loaded, total) {
  return `${percentText(loaded, total)} · ${byteText(loaded)} / ${byteText(total)}`
}

export function createProgress(nodes) {
  const box = nodes && nodes.box
  const bar = nodes && nodes.bar
  const text = nodes && nodes.text
  const paint = (loaded, total) => {
    if (bar) bar.style.width = percentText(loaded, total)
    if (text) text.textContent = progressText(loaded, total)
  }
  return {
    begin(name) {
      if (text) text.textContent = `${String(name || t("composer.file"))} 0%`
      if (bar) bar.style.width = "0%"
      if (box) box.hidden = false
    },
    feed: paint,
    end() {
      if (box) box.hidden = true
      if (bar) bar.style.width = "0%"
      if (text) text.textContent = ""
    },
  }
}

export function uploadAttachment(file, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open("POST", FILES_API)
    request.responseType = "text"
    request.setRequestHeader("content-type", String(file.type || "application/octet-stream"))
    request.setRequestHeader("x-file-name", encodeURIComponent(String(file.name || "")))
    if (request.upload && typeof request.upload.addEventListener === "function") {
      request.upload.addEventListener("progress", (event) => {
        if (typeof onProgress === "function") onProgress(event.loaded, event.total)
      })
    }
    request.addEventListener("load", () => {
      let data = null
      try {
        data = request.responseText ? JSON.parse(request.responseText) : null
      } catch {
        data = null
      }
      if (request.status < 200 || request.status > 299) {
        reject(new Error(data && typeof data.error === "string" ? data.error : `HTTP ${request.status}`))
        return
      }
      if (!data || typeof data.path !== "string") {
        reject(new Error(t("upload.upload-response-is-missing-a-file-path")))
        return
      }
      resolve(data)
    })
    request.addEventListener("error", () => reject(new Error(t("preview.network-error"))))
    request.addEventListener("timeout", () => reject(new Error(t("upload.upload-timed-out-check-your-network-and-try"))))
    request.addEventListener("abort", () => reject(new Error(t("upload.upload-canceled"))))
    request.timeout = Math.max(UPLOAD_TIMEOUT_MS, Math.floor((Number(file.size) || 0) / 100))
    request.send(file)
  })
}
