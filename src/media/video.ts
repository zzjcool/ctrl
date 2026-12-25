import { VIDEO_EXTENSIONS } from "./extensions.ts"

export const VIDEO_MAX_BYTES = 100 * 1024 * 1024

export const VIDEO_MIME_BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  "3gp": "video/3gpp",
  ogv: "video/ogg",
}

export const VIDEO_MIME_TYPES = VIDEO_MIME_BY_EXTENSION

export const UNSUPPORTED_VIDEO_EXTENSIONS = ["avi", "mkv", "flv", "wmv", "mpg", "mpeg", "rmvb"]

const MOV_BOXES = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip"])

function bareVideoExtension(extension: string): string {
  return String(extension ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "")
}

export function videoMimeType(extension: string): string | undefined {
  return VIDEO_MIME_BY_EXTENSION[bareVideoExtension(extension)]
}

export function videoExtensionForMime(contentType: string | undefined): string | undefined {
  if (typeof contentType !== "string") return undefined
  const bare = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  if (bare === "") return undefined
  for (const extension of VIDEO_EXTENSIONS) {
    if (VIDEO_MIME_BY_EXTENSION[extension] === bare) return extension
  }
  return undefined
}

export function looksLikeVideo(extension: string, head: Buffer): boolean {
  const key = bareVideoExtension(extension)
  const bytes = head.subarray(0, 12)
  if (key === "mp4" || key === "m4v" || key === "3gp") {
    return bytes.length >= 8 && bytes.subarray(4, 8).toString("ascii") === "ftyp"
  }
  if (key === "mov") {
    return bytes.length >= 8 && MOV_BOXES.has(bytes.subarray(4, 8).toString("ascii"))
  }
  if (key === "webm") {
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    )
  }
  if (key === "ogv") return bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "OggS"
  return false
}
