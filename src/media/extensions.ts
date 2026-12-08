export type AttachmentKind = "image" | "text" | "binary"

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
  if (TEXT_EXTENSIONS.includes(extension)) return "text"
  return "binary"
}
