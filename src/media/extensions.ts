export type AttachmentKind = "image" | "video" | "text" | "binary"

export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"]

export const VIDEO_EXTENSIONS = ["mp4", "m4v", "mov", "webm", "3gp", "ogv"]

export const AUDIO_EXTENSIONS = ["mp3", "wav", "ogg", "m4a", "flac", "aac"]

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

export const FALLBACK_MEDIA_EXTENSION = "bin"

export const SERVABLE_EXTENSIONS: readonly string[] = [
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...TEXT_EXTENSIONS,
  ...BINARY_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  FALLBACK_MEDIA_EXTENSION,
].filter((extension) => !BLOCKED_EXTENSIONS.includes(extension) && !EXECUTABLE_EXTENSIONS.includes(extension))

const EXTENSION = /^[a-z0-9]{1,8}$/

export function blockedExtension(extension: string): boolean {
  return BLOCKED_EXTENSIONS.includes(extension)
}

export function bareExtension(name: string): string | undefined {
  const base = String(name ?? "").split(/[\\/]/).pop() ?? ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0 || dot === base.length - 1) return undefined
  const extension = base.slice(dot + 1).trim().toLowerCase()
  if (!EXTENSION.test(extension)) return undefined
  if (blockedExtension(extension)) return undefined
  return extension
}

export function attachmentKind(extension: string): AttachmentKind {
  if (IMAGE_EXTENSIONS.includes(extension)) return "image"
  if (VIDEO_EXTENSIONS.includes(extension)) return "video"
  if (TEXT_EXTENSIONS.includes(extension)) return "text"
  return "binary"
}

export type AttachmentPreviewKind = "image" | "video" | "text" | "html" | "pdf"

export function attachmentPreviewKind(extension: string): AttachmentPreviewKind | null {
  if (IMAGE_EXTENSIONS.includes(extension)) return "image"
  if (VIDEO_EXTENSIONS.includes(extension)) return "video"
  if (extension === "html") return "html"
  if (extension === "pdf") return "pdf"
  if (TEXT_EXTENSIONS.includes(extension)) return "text"
  return null
}
