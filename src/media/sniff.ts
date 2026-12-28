import { attachmentKind } from "./extensions.ts"
import type { AttachmentKind } from "./extensions.ts"
import { VIDEO_EXTENSIONS } from "./extensions.ts"
import { looksLikeVideo } from "./video.ts"

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const ZIP_FAMILY = ["zip", "docx", "xlsx", "pptx"]

const OGG_WINDOW_BYTES = 64

const MOV_BOXES = ["moov", "mdat", "wide", "free", "skip"]

function normalizedExtension(value: string | undefined): string {
  return String(value ?? "").trim().toLowerCase().replace(/^\.+/, "")
}

function hasBytes(head: Buffer, signature: readonly number[]): boolean {
  if (head.length < signature.length) return false
  for (let index = 0; index < signature.length; index += 1) {
    if (head[index] !== signature[index]) return false
  }
  return true
}

function ascii(head: Buffer, start: number, end: number): string {
  if (head.length < end) return ""
  return head.subarray(start, end).toString("latin1")
}

function ftypBrands(head: Buffer): string[] {
  if (head.length < 12) return []
  const brands = [ascii(head, 8, 12)]
  const size = head.readUInt32BE(0)
  const end = Math.min(head.length, size >= 16 ? size : head.length)
  for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(ascii(head, offset, offset + 4))
  return brands
}

function sniffFtyp(head: Buffer): string | undefined {
  const box = ascii(head, 4, 8)
  if (box === "ftyp") {
    const brands = ftypBrands(head)
    if (brands.some((brand) => brand === "M4A " || brand === "M4B ")) return "m4a"
    if (brands.includes("qt  ")) return "mov"
    if (brands.some((brand) => brand.startsWith("3gp") || brand.startsWith("3g2"))) return "3gp"
    if (brands.includes("M4V ")) return "m4v"
    return "mp4"
  }
  if (MOV_BOXES.includes(box)) return "mov"
  return undefined
}

function isZipSignature(head: Buffer): boolean {
  if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b) return false
  return (head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06) || (head[2] === 0x07 && head[3] === 0x08)
}

function sniffOgg(head: Buffer, declared: string): string {
  const window = head.subarray(0, OGG_WINDOW_BYTES).toString("latin1")
  if (window.includes("vorbis")) return "ogg"
  if (window.includes("theora") || declared === "ogv") return "ogv"
  if (declared === "ogg") return "ogg"
  return "ogv"
}

function sniffZip(head: Buffer, declared: string): string {
  if (!isZipSignature(head)) return ""
  return ZIP_FAMILY.includes(declared) ? declared : "zip"
}

function sniffAudio(head: Buffer): string | undefined {
  if (head.length >= 2 && head[0] === 0xff && (head[1] === 0xf1 || head[1] === 0xf9)) return "aac"
  if (ascii(head, 0, 3) === "ID3") return "mp3"
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return "mp3"
  return undefined
}

export function sniffMediaExtension(head: Buffer, declaredExtension?: string): string | undefined {
  if (head.length === 0) return undefined
  const declared = normalizedExtension(declaredExtension)
  if (hasBytes(head, PNG_SIGNATURE)) return "png"
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg"
  if (ascii(head, 0, 4) === "RIFF") {
    if (ascii(head, 8, 12) === "WEBP") return "webp"
    if (ascii(head, 8, 12) === "WAVE") return "wav"
  }
  if (ascii(head, 0, 5) === "%PDF-") return "pdf"
  if (ascii(head, 0, 4) === "fLaC") return "flac"
  if (ascii(head, 0, 4) === "OggS") return sniffOgg(head, declared)
  const zip = sniffZip(head, declared)
  if (zip !== "") return zip
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return "gz"
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "webm"
  const ftyp = sniffFtyp(head)
  if (ftyp !== undefined) return ftyp
  const audio = sniffAudio(head)
  if (audio !== undefined) return audio
  if (head.length >= 262 && ascii(head, 257, 262) === "ustar") return "tar"
  return undefined
}

function sameOrZipFamily(declared: string, sniffed: string): boolean {
  if (declared === sniffed) return true
  return ZIP_FAMILY.includes(declared) && ZIP_FAMILY.includes(sniffed)
}

function refineVideo(
  declared: { extension: string; kind: AttachmentKind },
  sniffed: string,
  head: Buffer,
): { extension: string; kind: AttachmentKind } {
  if (VIDEO_EXTENSIONS.includes(declared.extension) && looksLikeVideo(declared.extension, head)) return declared
  if (attachmentKind(sniffed) === "video" && looksLikeVideo(sniffed, head)) return { extension: sniffed, kind: "video" }
  return declared
}

export function refineUploadTarget(
  declared: { extension: string; kind: AttachmentKind },
  head: Buffer,
): { extension: string; kind: AttachmentKind } {
  const sniffed = sniffMediaExtension(head, declared.extension)
  if (sniffed === undefined) return declared
  if (declared.kind === "video") return refineVideo(declared, sniffed, head)
  if (declared.kind === "image") return { extension: sniffed, kind: attachmentKind(sniffed) }
  if (declared.kind === "text") return { extension: sniffed, kind: attachmentKind(sniffed) }
  if (declared.extension === "bin") return { extension: sniffed, kind: attachmentKind(sniffed) }
  if (sameOrZipFamily(declared.extension, sniffed)) return declared
  return { extension: sniffed, kind: attachmentKind(sniffed) }
}
