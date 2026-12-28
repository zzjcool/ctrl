import { t, hasTranslation } from "./i18n.js"
import { FILES_API } from "./constants.js"

const KILOBYTE = 1024

const MEGABYTE = 1024 * 1024

const PERCENT = 100

const UPLOAD_TIMEOUT_MS = 120_000

const MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i

function wellFormed(value) {
  const text = String(value ?? "")
  return typeof text.toWellFormed === "function" ? text.toWellFormed() : text
}

function normalizedType(value) {
  const raw = String(value ?? "").split(";")[0].trim().toLowerCase()
  return MIME.test(raw) ? raw : "application/octet-stream"
}

function encodedName(value) {
  const name = wellFormed(value)
  if (name.length <= 180) return encodeURIComponent(name)
  const dot = name.lastIndexOf(".")
  const tail = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ""
  return encodeURIComponent(name.slice(0, 180 - tail.length) + tail)
}

function uploadError(code, options = {}) {
  const params = options.params || []
  const error = new Error(options.message || mappedCodeError(code, params) || code)
  error.code = code
  if (params.length > 0) error.params = params
  if (options.status) error.status = options.status
  if (options.data) error.data = options.data
  return error
}

export function uploadTooLargeError(limit) {
  return uploadError("upload.tooLarge", { params: [String(limit)] })
}

function mappedCodeError(code, params) {
  if (code === "upload.unsupportedVideo") {
    const label = params[0] || ""
    return label
      ? t("images.unsupported-video-format-0-supported-mp4-mov", [label])
      : t("upload.unsupported-video-format-supported-mp4-mov-m")
  }
  if (code === "upload.invalidVideo") return t("upload.video-file-is-invalid-or-corrupted")
  if (code === "upload.tooLarge") {
    const bytes = Number(params[0])
    if (Number.isFinite(bytes) && bytes > 0) return t("upload.file-exceeds-size-limit-max-0", [Math.round(bytes / MEGABYTE)])
    return t("upload.file-exceeds-size-limit")
  }
  if (code === "upload.empty") return t("upload.file-is-empty-0-bytes-choose-another-file-or-drag")
  if (code === "upload.invalidName") return t("upload.invalid-file-name")
  if (code === "upload.readFailed") return t("upload.could-not-read-the-dropped-file-drag-the-file-it")
  if (code === "upload.network") return t("upload.network-interrupted-check-your-connection-and-tr")
  if (code === "upload.offline") return t("upload.network-offline-check-your-connection-and-try-again")
  if (code === "upload.timeout") return t("upload.upload-timed-out-check-your-network-and-try")
  if (code === "upload.canceled") return t("upload.upload-canceled")
  if (code === "upload.badResponse") return t("upload.upload-response-is-missing-a-file-path")
  if (code === "upload.unsupportedType") return t("upload.unsupported-file-type")
  if (code === "upload.forbidden") return t("upload.request-forbidden-http-0", [params[0] || "403"])
  if (code === "upload.serverError") {
    const status = params[0] || ""
    const detail = params[1] || ""
    return detail
      ? t("upload.server-error-http-0-1", [status, detail])
      : t("upload.server-error-http-0-please-try-again", [status])
  }
  if (code === "upload.httpError") return t("upload.request-failed-http-0", [params[0] || ""])
  if (code === "error.auth.unauthorized") return t("error.auth.unauthorized")
  if (hasTranslation(code)) return t(code, params)
  return ""
}

function legacyMessage(raw) {
  const lower = raw.toLowerCase()
  if (lower.includes("unsupported video")) {
    const match = /unsupported video format:\s*(.+)$/i.exec(raw)
    return mappedCodeError("upload.unsupportedVideo", match ? [match[1].trim()] : [])
  }
  if (lower.includes("invalid video")) return mappedCodeError("upload.invalidVideo", [])
  if (lower.includes("too large")) return mappedCodeError("upload.tooLarge", [])
  const over = /over the (\d+)-byte limit/i.exec(raw)
  if (over) return mappedCodeError("upload.tooLarge", [over[1]])
  if (lower.includes("body is empty")) return mappedCodeError("upload.empty", [])
  if (lower.includes("x-file-name must be percent-encoded")) return mappedCodeError("upload.invalidName", [])
  if (lower.includes("content-type must be application/json")) return mappedCodeError("upload.unsupportedType", [])
  return ""
}

export function uploadErrorMessage(error) {
  const object = error && typeof error === "object" ? error : null
  const data = object && object.data && typeof object.data === "object" ? object.data : null
  const code = String((object && object.code) || (data && data.code) || "")
  const params = Array.isArray(object && object.params)
    ? object.params.map(String)
    : Array.isArray(data && data.params)
      ? data.params.map(String)
      : []
  if (code !== "") {
    const mapped = mappedCodeError(code, params)
    if (mapped !== "") return mapped
  }
  const raw = typeof error === "string" ? error : object && typeof object.message === "string" && object.message ? object.message : String(error)
  const mapped = legacyMessage(raw)
  if (mapped !== "") return mapped
  const status = Number(object ? object.status : Number.NaN)
  if (Number.isFinite(status) && status >= 400) {
    const server = data && typeof data.error === "string" ? data.error : raw
    if (status === 401) return mappedCodeError("error.auth.unauthorized", [])
    if (status === 403) return mappedCodeError("upload.forbidden", [String(status)])
    if (status === 413) return mappedCodeError("upload.tooLarge", [])
    if (status === 415) return mappedCodeError("upload.unsupportedType", [])
    if (status >= 500) return mappedCodeError("upload.serverError", [String(status), server && !/^HTTP \d+$/i.test(server) ? server : ""])
    if (server && !/^HTTP \d+$/i.test(server)) return server
    return mappedCodeError("upload.httpError", [String(status)])
  }
  const fallback = raw === "[object Object]" ? "" : raw
  return fallback || t("upload.request-failed-http-0", ["?"])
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
  let label = ""
  const paint = (loaded, total) => {
    if (bar) bar.style.width = percentText(loaded, total)
    if (text) {
      text.textContent = label ? `${label} · ${progressText(loaded, total)}` : progressText(loaded, total)
      text.title = text.textContent
    }
  }
  return {
    begin(name) {
      label = String(name || t("composer.file"))
      if (bar) bar.style.width = "0%"
      if (text) {
        text.textContent = `${label} 0%`
        text.title = label
      }
      if (box) box.hidden = false
    },
    feed: paint,
    end() {
      label = ""
      if (box) box.hidden = true
      if (bar) bar.style.width = "0%"
      if (text) {
        text.textContent = ""
        text.title = ""
      }
    },
  }
}

export function isPreparedUpload(file) {
  if (!file || typeof file !== "object" || file.prepared !== true) return false
  if (typeof ArrayBuffer === "undefined") return true
  return file.bytes instanceof ArrayBuffer || ArrayBuffer.isView(file.bytes)
}

function readWithFileReader(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error || new Error("unreadable file"))
    reader.onabort = () => reject(new Error("unreadable file"))
    reader.readAsArrayBuffer(file)
  })
}

async function readBytes(file) {
  if (typeof file.arrayBuffer === "function") return await file.arrayBuffer()
  if (typeof FileReader === "function") return await readWithFileReader(file)
  throw new Error("unreadable file")
}

export async function prepareUpload(file) {
  if (!file || typeof file !== "object") throw uploadError("upload.readFailed")
  const name = typeof file.name === "string" ? file.name : ""
  const type = typeof file.type === "string" ? file.type : ""
  const size = Number(file.size)
  if (Number.isFinite(size) && size <= 0) throw uploadError("upload.empty")
  let bytes
  try {
    bytes = await readBytes(file)
  } catch {
    throw uploadError("upload.readFailed")
  }
  if (!bytes || bytes.byteLength === 0) throw uploadError("upload.empty")
  return { prepared: true, name, type, size: bytes.byteLength, bytes }
}

function networkFailure() {
  const offline = typeof navigator !== "undefined" && navigator && navigator.onLine === false
  return uploadError(offline ? "upload.offline" : "upload.network")
}

function uploadPayload(source, onProgress) {
  return new Promise((resolve, reject) => {
    const prepared = isPreparedUpload(source)
    const file = source || {}
    const payload = prepared ? source.bytes : source
    const size = Number(prepared ? source.size : file.size) || (prepared ? source.bytes.byteLength : 0)
    const request = new XMLHttpRequest()
    request.open("POST", FILES_API)
    request.responseType = "text"
    try {
      request.setRequestHeader("content-type", normalizedType(file.type))
      request.setRequestHeader("x-file-name", encodedName(file.name))
    } catch {
      reject(uploadError("upload.invalidName"))
      return
    }
    if (request.upload && typeof request.upload.addEventListener === "function") {
      request.upload.addEventListener("progress", (event) => {
        if (typeof onProgress === "function") onProgress(event.loaded, event.total || size)
      })
    }
    request.addEventListener("load", () => {
      if (request.status === 0) {
        reject(networkFailure())
        return
      }
      let data = null
      try {
        data = request.responseText ? JSON.parse(request.responseText) : null
      } catch {
        data = null
      }
      if (request.status < 200 || request.status > 299) {
        const status = request.status
        const error = uploadError("upload.httpError", { status, data: data && typeof data === "object" ? data : undefined, params: [String(status)] })
        if (data && typeof data === "object") {
          if (typeof data.code === "string" && data.code !== "") error.code = data.code
          if (Array.isArray(data.params)) error.params = data.params.map(String)
          if (typeof data.error === "string") error.message = data.error
        }
        if (error.code === "upload.httpError") {
          if (status === 401) error.code = "error.auth.unauthorized"
          else if (status === 403) error.code = "upload.forbidden"
          else if (status === 413) error.code = "upload.tooLarge"
          else if (status === 415) error.code = "upload.unsupportedType"
          else if (status >= 500) {
            error.code = "upload.serverError"
            error.params = [String(status), error.message && !/^HTTP \d+$/i.test(error.message) ? error.message : ""]
          }
        }
        error.message = mappedCodeError(error.code, error.params || []) || error.message
        reject(error)
        return
      }
      if (!data || typeof data.path !== "string") {
        reject(uploadError("upload.badResponse"))
        return
      }
      resolve(data)
    })
    request.addEventListener("error", () => reject(networkFailure()))
    request.addEventListener("timeout", () => reject(uploadError("upload.timeout")))
    request.addEventListener("abort", () => reject(uploadError("upload.canceled")))
    request.timeout = Math.max(UPLOAD_TIMEOUT_MS, Math.floor((Number(size) || 0) / 100))
    request.send(payload)
  })
}

export function uploadAttachment(file, onProgress) {
  if (isPreparedUpload(file)) return uploadPayload(file, onProgress)
  if (file && typeof file.arrayBuffer === "function" && typeof XMLHttpRequest !== "undefined") {
    return prepareUpload(file).then((prepared) => uploadPayload(prepared, onProgress))
  }
  return uploadPayload(file, onProgress)
}

export function collectTransferFiles(data) {
  const files = []
  if (!data) return files
  const items = data.items ? Array.from(data.items) : []
  const directories = new Set()
  for (const item of items) {
    if (!item || item.kind !== "file") continue
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null
    if (entry && entry.isDirectory) directories.add(String(entry.name || ""))
  }
  const add = (file, matchMeta) => {
    if (!file || typeof file !== "object") return
    if (file.name && directories.has(String(file.name))) return
    if (files.includes(file)) return
    if (
      matchMeta === true &&
      files.some((known) => known.name === file.name && known.size === file.size && known.lastModified === file.lastModified)
    ) return
    files.push(file)
  }
  if (data.files) for (const file of Array.from(data.files)) add(file, false)
  for (const item of items) {
    if (!item || item.kind !== "file") continue
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null
    if (entry && entry.isDirectory) continue
    const file = typeof item.getAsFile === "function" ? item.getAsFile() : null
    if (file) add(file, true)
  }
  return files
}
