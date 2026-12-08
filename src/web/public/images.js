export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"]

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024

export const FILE_MAX_BYTES = 25 * 1024 * 1024

export const TEXT_MAX_BYTES = 256 * 1024

export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"]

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
]

export const BLOCKED_EXTENSIONS = [
  "html",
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

export const IMAGE_MARKER = /\[image:([^\[\]\r\n]+)\]/g

export const ATTACHMENT_MARKER = /\[(image|file):([^\[\]\r\n]*)\]/g

export const ATTACHMENT_ACCEPT = [
  ...IMAGE_TYPES,
  ...TEXT_EXTENSIONS.map((extension) => `.${extension}`),
  ".zip",
  ".gz",
  ".tar",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".bin",
].join(",")

const attachmentSizes = new Map()

export function rememberAttachment(path, bytes) {
  const size = Number(bytes)
  if (typeof path !== "string" || !(size > 0)) return
  attachmentSizes.set(path, size)
}

export function attachmentBytes(path) {
  return attachmentSizes.get(String(path))
}

export const MEDIA_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{6}\.(png|jpg|jpeg|webp)$/

const EXTENSION = /^[a-z0-9]{1,8}$/

const PLACEHOLDER = /^[.．…·]+$/u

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
  if (IMAGE_EXTENSIONS.includes(String(extension))) return "image"
  if (TEXT_EXTENSIONS.includes(String(extension))) return "text"
  return "binary"
}

export function fileKind(file) {
  if (!file) return "binary"
  const extension = bareExtension(file.name)
  if (extension !== "") return attachmentKind(extension)
  return String(file.type || "").startsWith("image/") ? "image" : "binary"
}

export function attachmentMaxBytes(kind) {
  return kind === "image" ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
}

export function attachmentMarker(saved) {
  const path = saved && typeof saved.path === "string" ? saved.path : ""
  return saved && saved.kind === "image" ? `[image:${path}]` : `[file:${path}]`
}

export function mediaName(file) {
  const name = String(file ?? "").split("/").pop() || ""
  return MEDIA_NAME.test(name) ? name : ""
}

export function mediaUrl(file) {
  const name = mediaName(file)
  return name ? `/media/${encodeURIComponent(name)}` : ""
}

function markerIsPlaceholder(raw) {
  return PLACEHOLDER.test(raw)
}

function splitMarkers(text) {
  const source = String(text ?? "")
  const images = []
  const rest = source.replace(ATTACHMENT_MARKER, (whole, kind, raw) => {
    const target = String(raw || "").trim()
    if (target === "") {
      if (kind === "image") return whole
      images.push(whole)
      return " "
    }
    if (markerIsPlaceholder(target)) {
      images.push(whole)
      return " "
    }
    images.push(target)
    return " "
  })
  if (images.length === 0) return { text: source, images: [] }
  const prose = rest
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .filter((line) => line)
    .join("\n")
  return { text: prose, images }
}

export function splitImageMarkers(text) {
  return splitMarkers(text)
}

export function isImageType(type) {
  return IMAGE_TYPES.includes(String(type || ""))
}
