import { t } from "./i18n.js"
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"]

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024

export const FILE_MAX_BYTES = 25 * 1024 * 1024

export const VIDEO_MAX_BYTES = 100 * 1024 * 1024

export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"]

export const VIDEO_EXTENSIONS = ["mp4", "m4v", "mov", "webm", "3gp", "ogv"]

export const VIDEO_TYPES = ["video/mp4", "video/x-m4v", "video/quicktime", "video/webm", "video/3gpp", "video/ogg"]

export const UNSUPPORTED_VIDEO_EXTENSIONS = ["avi", "mkv", "flv", "wmv", "mpg", "mpeg", "rmvb"]

export const TEXT_EXTENSIONS = [
  "md",
  "txt",
  "ts",
  "tsx",
  "js",
  "jsx",
  "json",
  "css",
  "yml",
  "yaml",
  "toml",
  "sh",
  "sql",
  "py",
  "rs",
  "go",
  "java",
  "c",
  "h",
  "cpp",
  "log",
  "csv",
  "html",
]

export const BINARY_EXTENSIONS = ["zip", "gz", "tar", "pdf", "docx", "xlsx", "pptx"]

export const AUDIO_EXTENSIONS = ["mp3", "wav", "ogg", "m4a", "flac", "aac"]

export const BLOCKED_EXTENSIONS = [
  "htm",
  "xhtml",
  "svg",
  "php",
  "phtml",
  "phar",
  "exe",
  "dll",
  "bat",
  "cmd",
  "com",
  "msi",
  "jar",
  "app",
]

export const EXECUTABLE_EXTENSIONS = ["htm", "svg", "svgz", "xml", "xhtml", "js", "mjs", "cjs"]

export const SERVABLE_EXTENSIONS = [
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...TEXT_EXTENSIONS,
  ...BINARY_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  "bin",
].filter((extension) => !BLOCKED_EXTENSIONS.includes(extension) && !EXECUTABLE_EXTENSIONS.includes(extension))

export const ATTACHMENT_MARKER = /\[(image|file):([^\[\]\r\n]*)\]/g

export const ATTACHMENT_ACCEPT = [
  ...IMAGE_TYPES,
  "image/*",
  "video/*",
  ...VIDEO_TYPES,
  ...VIDEO_EXTENSIONS.map((extension) => `.${extension}`),
  ...TEXT_EXTENSIONS.map((extension) => `.${extension}`),
  ...BINARY_EXTENSIONS.map((extension) => `.${extension}`),
  ...AUDIO_EXTENSIONS.map((extension) => `.${extension}`),
  "audio/*",
  ".bin",
].join(",")

const attachmentSizes = new Map()

const attachmentMetas = new Map()

const attachmentNames = new Map()

export function rememberAttachment(path, bytes) {
  const size = Number(bytes)
  if (typeof path !== "string" || !(size > 0)) return
  attachmentSizes.set(path, size)
}

export function attachmentBytes(path) {
  return attachmentSizes.get(String(path))
}

export function rememberAttachmentName(path, originalName, displayName) {
  if (typeof path !== "string" || path === "") return
  const original = typeof originalName === "string" ? originalName.trim() : ""
  const shownRaw = typeof displayName === "string" ? displayName.trim() : ""
  const shown = shownRaw || original
  const origin = original || shown
  if (origin === "") return
  const entry = { originalName: origin, displayName: shown || origin }
  attachmentNames.set(path, entry)
  const name = mediaName(path)
  if (name !== "" && name !== path) attachmentNames.set(name, entry)
}

export function rememberAttachmentNames(source) {
  if (!source || typeof source !== "object") return
  for (const [path, value] of Object.entries(source)) {
    if (typeof value === "string") rememberAttachmentName(path, value, value)
    else if (value && typeof value === "object") rememberAttachmentName(path, value.originalName, value.displayName)
  }
}

export function attachmentNameInfo(path) {
  if (typeof path !== "string" || path === "") return undefined
  const exact = attachmentNames.get(path)
  if (exact !== undefined) return exact
  const name = mediaName(path)
  return name === "" ? undefined : attachmentNames.get(name)
}

export function attachmentDisplayName(file) {
  if (typeof file !== "string" || file === "") return ""
  const entry = attachmentNameInfo(file)
  if (entry !== undefined) return entry.displayName || entry.originalName
  return String(file).split(/[\\/]/).pop() || String(file)
}

export function attachmentOriginalName(file) {
  if (typeof file !== "string" || file === "") return ""
  const entry = attachmentNameInfo(file)
  if (entry !== undefined) return entry.originalName || entry.displayName
  return String(file).split(/[\\/]/).pop() || String(file)
}

export function rememberAttachmentMeta(path, meta, height) {
  if (path && typeof path === "object" && !Array.isArray(path)) {
    for (const [key, value] of Object.entries(path)) rememberAttachmentMeta(key, value)
    return
  }
  if (typeof path === "string" && meta && typeof meta === "object") {
    if (typeof meta.originalName === "string" || typeof meta.displayName === "string") rememberAttachmentName(path, meta.originalName, meta.displayName)
  }
  const widthValue = meta && typeof meta === "object" ? Number(meta.width) : Number(meta)
  const heightValue = meta && typeof meta === "object" ? Number(meta.height) : Number(height)
  if (typeof path !== "string" || path === "" || !Number.isFinite(widthValue) || !Number.isFinite(heightValue)) return
  if (!(widthValue > 0) || !(heightValue > 0)) return
  const dimensions = { width: Math.round(widthValue), height: Math.round(heightValue) }
  attachmentMetas.set(path, dimensions)
  const name = mediaName(path)
  if (name !== "" && name !== path) attachmentMetas.set(name, dimensions)
}

export function attachmentMeta(path) {
  if (typeof path !== "string" || path === "") return undefined
  const exact = attachmentMetas.get(path)
  if (exact !== undefined) return exact
  const name = mediaName(path)
  return name === "" ? undefined : attachmentMetas.get(name)
}

export const MEDIA_NAME = new RegExp(`^\\d{8}T\\d{6}Z-[0-9a-f]{6}\\.(${SERVABLE_EXTENSIONS.join("|")})$`)

const EXTENSION = /^[a-z0-9]{1,8}$/

const MARKER_AT = new RegExp(ATTACHMENT_MARKER.source, "y")
const PLACEHOLDER = /^[.．…·]+$/u
const FENCE_AT = /^ {0,3}(`{3,}|~{3,})/
const TICK = "`"
const FENCE_SPACE = " \t\r"

export function bareExtension(name) {
  const base = String(name ?? "").split(/[\\/]/).pop() || ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0 || dot === base.length - 1) return ""
  const extension = base.slice(dot + 1).trim().toLowerCase()
  if (!EXTENSION.test(extension)) return ""
  if (BLOCKED_EXTENSIONS.includes(extension)) return ""
  return extension
}

export function attachmentKind(extension) {
  const ext = String(extension)
  if (IMAGE_EXTENSIONS.includes(ext)) return "image"
  if (VIDEO_EXTENSIONS.includes(ext)) return "video"
  if (TEXT_EXTENSIONS.includes(ext)) return "text"
  return "binary"
}

export function fileKind(file) {
  if (!file) return "binary"
  const extension = bareExtension(file.name)
  if (extension !== "" && VIDEO_EXTENSIONS.includes(extension)) return "video"
  if (isVideoType(file.type)) return "video"
  if (extension !== "") return attachmentKind(extension)
  return isImageType(file.type) ? "image" : "binary"
}

export function attachmentMaxBytes(kind) {
  if (kind === "image") return IMAGE_MAX_BYTES
  if (kind === "video") return VIDEO_MAX_BYTES
  return FILE_MAX_BYTES
}

export function uploadPrecheckBytes(file) {
  if (!file || typeof file !== "object") return FILE_MAX_BYTES
  const ext = bareExtension(file.name)
  const type = String(file.type || "").toLowerCase().split(";")[0].trim()
  if (IMAGE_EXTENSIONS.includes(ext) || type.startsWith("image/")) return IMAGE_MAX_BYTES
  if (VIDEO_EXTENSIONS.includes(ext) || type.startsWith("video/")) return VIDEO_MAX_BYTES
  const known = [...TEXT_EXTENSIONS, ...BINARY_EXTENSIONS, ...AUDIO_EXTENSIONS]
  if (ext !== "" && known.includes(ext)) return attachmentMaxBytes(attachmentKind(ext))
  return VIDEO_MAX_BYTES
}

export function mediaName(file) {
  const name = String(file ?? "").split("/").pop() || ""
  return MEDIA_NAME.test(name) ? name : ""
}

export function mediaUrl(file) {
  const name = mediaName(file)
  return name ? `/media/${encodeURIComponent(name)}` : ""
}

export function imageName(file) {
  const name = mediaName(file)
  if (name === "") return ""
  return attachmentKind(bareExtension(name)) === "image" ? name : ""
}

export function videoName(file) {
  const name = mediaName(file)
  if (name === "") return ""
  return attachmentKind(bareExtension(name)) === "video" ? name : ""
}

export function previewKind(file) {
  const name = String(file ?? "").split(/[\\/]/).pop() || ""
  const extension = bareExtension(name)
  if (extension === "") return ""
  if (IMAGE_EXTENSIONS.includes(extension)) return "image"
  if (VIDEO_EXTENSIONS.includes(extension)) return "video"
  if (extension === "html") return "html"
  if (extension === "pdf") return "pdf"
  if (TEXT_EXTENSIONS.includes(extension)) return "text"
  return ""
}

export function attachmentPreviewUrl(file) {
  const name = mediaName(file)
  if (name === "") return ""
  const kind = previewKind(name)
  if (kind === "" || kind === "image" || kind === "video") return ""
  return `/api/v1/preview?attachment=${encodeURIComponent(name)}`
}

export function previewTarget(file) {
  const name = mediaName(file)
  if (name === "") return null
  const kind = previewKind(name)
  if (kind === "") return null
  if (kind === "image") {
    const url = mediaUrl(file)
    return url === "" ? null : { kind, url, image: true }
  }
  if (kind === "video") {
    const url = mediaUrl(file)
    return url === "" ? null : { kind, url, image: false }
  }
  const url = attachmentPreviewUrl(file)
  return url === "" ? null : { kind, url, image: false }
}

function fenceAt(line) {
  const match = FENCE_AT.exec(line)
  return match === null ? null : { char: match[1][0], size: match[1].length }
}

function fenceEnds(line, fence) {
  const trimmed = line.trim()
  if (trimmed.length < fence.size) return false
  for (const char of trimmed) {
    if (char !== fence.char) return false
  }
  return true
}

function lineStop(source, at) {
  const stop = source.indexOf("\n", at)
  return stop === -1 ? source.length : stop + 1
}

function tickRun(source, at) {
  let index = at
  while (index < source.length && source[index] === TICK) index += 1
  return index - at
}

function lineBlank(source, at) {
  let index = at
  while (index < source.length && FENCE_SPACE.includes(source[index])) index += 1
  return index >= source.length || source[index] === "\n"
}

function inlineStop(source, at, size) {
  let index = at
  while (index < source.length) {
    const char = source[index]
    if (char === "\n" && lineBlank(source, index + 1)) return -1
    if (char === TICK) {
      const run = tickRun(source, index)
      if (run === size) return index + run
      index += run
      continue
    }
    index += 1
  }
  return -1
}

function markerAt(source, at) {
  MARKER_AT.lastIndex = at
  return MARKER_AT.exec(source)
}

function markerPayload(found) {
  const whole = found[0]
  const target = String(found[2] || "").trim()
  if (target === "") return found[1] === "image" ? null : { whole }
  if (PLACEHOLDER.test(target)) return { whole }
  return { target }
}

export function splitImageMarkers(text) {
  const source = String(text ?? "")
  const images = []
  const kept = []
  let index = 0
  let fence = null
  let lineStart = true
  while (index < source.length) {
    if (fence !== null) {
      const stop = lineStop(source, index)
      const line = source.slice(index, stop)
      kept.push(line)
      if (fence.opening) fence.opening = false
      else if (fenceEnds(line, fence)) fence = null
      index = stop
      lineStart = true
      continue
    }
    if (lineStart) {
      lineStart = false
      const stop = lineStop(source, index)
      const opened = fenceAt(source.slice(index, stop))
      if (opened !== null) {
        fence = { char: opened.char, size: opened.size, opening: true }
        continue
      }
    }
    const char = source[index]
    if (char === "\n") {
      kept.push(char)
      index += 1
      lineStart = true
      continue
    }
    if (char === TICK) {
      const run = tickRun(source, index)
      const stop = inlineStop(source, index + run, run)
      const end = stop === -1 ? index + run : stop
      kept.push(source.slice(index, end))
      index = end
      continue
    }
    if (char === "[") {
      const found = markerAt(source, index)
      if (found !== null) {
        const marked = markerPayload(found)
        if (marked !== null) {
          images.push(marked.target === undefined ? marked.whole : marked.target)
          kept.push(" ")
          index += found[0].length
          continue
        }
      }
    }
    kept.push(char)
    index += 1
  }
  if (images.length === 0) return { text: source, images: [] }
  const prose = kept
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .filter((line) => line)
    .join("\n")
  return { text: prose, images }
}

export function isImageType(type) {
  return IMAGE_TYPES.includes(String(type || ""))
}

export function isVideoType(type) {
  const base = String(type || "").toLowerCase().split(";")[0].trim()
  return VIDEO_TYPES.includes(base)
}

function videoSupportError(label) {
  return t("images.unsupported-video-format-0-supported-mp4-mov", [label])
}

export function attachmentRejectReason(file) {
  if (!file || typeof file !== "object") return ""
  const ext = bareExtension(file.name)
  if (UNSUPPORTED_VIDEO_EXTENSIONS.includes(ext)) return videoSupportError(`.${ext}`)
  const type = String(file.type || "").toLowerCase().split(";")[0].trim()
  if (type.startsWith("video/") && !isVideoType(type)) {
    return videoSupportError(ext !== "" ? `.${ext}` : type)
  }
  return ""
}

export function fitImageBox(link, meta) {
  if (!link || !meta || !(meta.width > 0) || !(meta.height > 0)) return
  if (typeof document === "undefined" || !document.documentElement || typeof getComputedStyle !== "function") return
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--clamp-media-msg")
  const limit = Number.parseFloat(raw)
  const maxHeight = Number.isFinite(limit) && limit > 0 ? limit : 420
  const scale = Math.min(1, 320 / meta.width, maxHeight / meta.height)
  const width = Math.max(1, Math.round(meta.width * scale))
  if (link.style) {
    link.style.width = `${width}px`
    link.style.aspectRatio = `${meta.width} / ${meta.height}`
  }
  if (typeof link.setAttribute === "function") link.setAttribute("data-ratio", "1")
}
