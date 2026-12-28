import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { AUDIO_EXTENSIONS } from "./extensions.ts"
import type { AttachmentKind } from "./extensions.ts"
import { utcStamp } from "../shared/strings.ts"

export const MEDIA_META_DIR = "media-meta"

export const MEDIA_META_VERSION = 1

export const MAX_ORIGINAL_NAME = 120

export interface MediaMetaRecord {
  version: number
  id: string
  storedName: string
  originalName: string
  displayName: string
  kind?: AttachmentKind
  bytes?: number
  createdAt?: string
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/gu

const EDGE_JUNK = /^[\s.]+|[\s.]+$/gu

const MAX_EXTENSION_CHARS = 16

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function idFromStoredName(storedName: string): string {
  const dot = storedName.lastIndexOf(".")
  return dot > 0 ? storedName.slice(0, dot) : storedName
}

function splitNameExtension(name: string): { base: string; extension: string } {
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return { base: name, extension: "" }
  const extension = name.slice(dot)
  if (extension.length > MAX_EXTENSION_CHARS + 1 || !/^\.[A-Za-z0-9]{1,16}$/.test(extension)) {
    return { base: name, extension: "" }
  }
  return { base: name.slice(0, dot), extension }
}

function truncateName(name: string, max: number): string {
  const { base, extension } = splitNameExtension(name)
  const extensionChars = Array.from(extension)
  const budget = Math.max(1, max - extensionChars.length)
  const baseChars = Array.from(base)
  const clipped = (baseChars.length <= budget ? baseChars : baseChars.slice(0, budget)).join("")
  const trimmed = clipped.replace(EDGE_JUNK, "")
  return `${trimmed === "" ? "file" : trimmed}${extension}`
}

export function sanitizeOriginalName(raw: unknown, fallback?: string): string {
  const fallbackValue = stringValue(fallback)
  let value = stringValue(raw)
  try {
    const wellFormed = (value as unknown as { toWellFormed?: () => string }).toWellFormed
    value = typeof wellFormed === "function" ? wellFormed.call(value) : value
  } catch {}
  try {
    value = typeof value.normalize === "function" ? value.normalize("NFC") : value
  } catch {}
  value = value.replace(/\\/g, "/")
  const segments = value.split("/")
  value = segments[segments.length - 1] ?? ""
  value = value.replace(CONTROL_CHARS, "_").replace(EDGE_JUNK, "")
  if (value === "") value = fallbackValue.replace(CONTROL_CHARS, "_").replace(/\\/g, "/").split("/").pop()?.replace(EDGE_JUNK, "") ?? ""
  if (value === "") value = "attachment"
  return Array.from(value).length > MAX_ORIGINAL_NAME ? truncateName(value, MAX_ORIGINAL_NAME) : value
}

export function fallbackOriginalName(extension: string, kind: AttachmentKind, contentType?: string): string {
  const ext = String(extension ?? "").trim().toLowerCase().replace(/^\.+/, "")
  if (kind === "image") return `image.${ext || "png"}`
  if (kind === "video") return `video.${ext || "mp4"}`
  if (ext === "pdf") return "document.pdf"
  if (ext === "zip" || ext === "gz" || ext === "tar") return `archive.${ext}`
  if (AUDIO_EXTENSIONS.includes(ext)) return `audio.${ext}`
  if (kind === "text") return `file.${ext || "txt"}`
  const mime = String(contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  if (mime === "text/plain") return "file.txt"
  if (mime === "text/html") return "file.html"
  if (mime === "text/markdown") return "file.md"
  if (mime === "application/json") return "file.json"
  return `attachment.${ext || "bin"}`
}

function dedupeDisplayName(originalName: string, used: Set<string>): string {
  if (!used.has(originalName)) return originalName
  const { base, extension } = splitNameExtension(originalName)
  for (let index = 2; index < 10000; index += 1) {
    const suffix = ` (${index})`
    const room = Math.max(1, MAX_ORIGINAL_NAME - Array.from(extension).length - Array.from(suffix).length)
    const clipped = Array.from(base).slice(0, room).join("").replace(EDGE_JUNK, "") || "file"
    const candidate = `${clipped}${suffix}${extension}`
    if (!used.has(candidate)) return candidate
  }
  return truncateName(`${base}-${Date.now()}${extension}`, MAX_ORIGINAL_NAME)
}

function metaDir(agentHome: string): string {
  return path.join(agentHome, MEDIA_META_DIR)
}

function validStoredName(storedName: string): boolean {
  return storedName !== "" && path.basename(storedName) === storedName && !storedName.includes("..") && !storedName.includes("/") && !storedName.includes("\\")
}

function metaFile(agentHome: string, storedName: string): string | undefined {
  if (!validStoredName(storedName)) return undefined
  return path.join(metaDir(agentHome), `${storedName}.json`)
}

function kindValue(value: unknown): AttachmentKind | undefined {
  return value === "image" || value === "video" || value === "text" || value === "binary" ? value : undefined
}

function normalizeMeta(raw: unknown, storedName: string): MediaMetaRecord | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const legacyName =
    stringValue(record.originalName) ||
    stringValue(record.original_name) ||
    stringValue(record.name) ||
    stringValue(record.filename)
  const fallback = sanitizeOriginalName(storedName, storedName)
  const originalName = sanitizeOriginalName(legacyName, fallback)
  const displayName = sanitizeOriginalName(stringValue(record.displayName) || originalName, originalName)
  const kind = kindValue(record.kind)
  const bytes = typeof record.bytes === "number" && Number.isFinite(record.bytes) && record.bytes >= 0 ? Math.trunc(record.bytes) : undefined
  const createdAt = typeof record.createdAt === "string" && record.createdAt !== "" ? record.createdAt : undefined
  return {
    version: MEDIA_META_VERSION,
    id: stringValue(record.id) || idFromStoredName(storedName),
    storedName,
    originalName,
    displayName,
    ...(kind === undefined ? {} : { kind }),
    ...(bytes === undefined ? {} : { bytes }),
    ...(createdAt === undefined ? {} : { createdAt }),
  }
}

export function readMediaMeta(agentHome: string, storedName: string): MediaMetaRecord | undefined {
  const file = metaFile(agentHome, storedName)
  if (file === undefined) return undefined
  try {
    return normalizeMeta(JSON.parse(readFileSync(file, "utf8")), storedName)
  } catch {
    return undefined
  }
}

export function listMediaMeta(agentHome: string): MediaMetaRecord[] {
  let names: string[]
  try {
    names = readdirSync(metaDir(agentHome))
  } catch {
    return []
  }
  const records: MediaMetaRecord[] = []
  for (const file of names) {
    if (!file.endsWith(".json")) continue
    const storedName = file.slice(0, -5)
    const record = readMediaMeta(agentHome, storedName)
    if (record !== undefined) records.push(record)
  }
  return records
}

export function writeMediaMeta(input: {
  agentHome: string
  storedName: string
  rawName: string | undefined
  extension: string
  kind: AttachmentKind
  bytes: number
  contentType?: string
  now?: Date
}): MediaMetaRecord {
  const fallback = fallbackOriginalName(input.extension, input.kind, input.contentType)
  const originalName = sanitizeOriginalName(input.rawName, fallback)
  const used = new Set<string>()
  for (const record of listMediaMeta(input.agentHome)) {
    used.add(record.originalName)
    used.add(record.displayName)
  }
  const displayName = dedupeDisplayName(originalName, used)
  const record: MediaMetaRecord = {
    version: MEDIA_META_VERSION,
    id: idFromStoredName(input.storedName),
    storedName: input.storedName,
    originalName,
    displayName,
    kind: input.kind,
    bytes: input.bytes,
    createdAt: utcStamp(input.now ?? new Date()),
  }
  const directory = metaDir(input.agentHome)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = metaFile(input.agentHome, input.storedName)
  if (file === undefined) throw new Error(`invalid media name: ${input.storedName}`)
  const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  renameSync(temporary, file)
  return record
}

export function mediaMetaForFile(file: string): MediaMetaRecord | undefined {
  const resolved = path.resolve(file)
  if (path.basename(path.dirname(resolved)) !== "media") return undefined
  const agentHome = path.dirname(path.dirname(resolved))
  return readMediaMeta(agentHome, path.basename(resolved))
}

export function attachmentReferenceName(meta: MediaMetaRecord): string {
  return meta.displayName === meta.originalName ? meta.originalName : `${meta.originalName} (${meta.displayName})`
}

export function mediaOriginalNameForFile(file: string): string {
  return mediaMetaForFile(file)?.originalName ?? path.basename(file)
}

export function mediaDisplayNameForFile(file: string): string {
  const meta = mediaMetaForFile(file)
  return meta?.displayName || meta?.originalName || path.basename(file)
}

export function headerFallbackName(name: string): string {
  const cleaned = String(name ?? "").replace(/[^\x20-\x7e]/g, "_").replace(/["\\<>;]/g, "_").replace(/^\.+/, "").trim()
  return cleaned === "" ? "media" : cleaned
}

export function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

export function namedContentDisposition(disposition: "inline" | "attachment", displayName: string): string {
  return `${disposition}; filename="${headerFallbackName(displayName)}"; filename*=UTF-8''${encodeRfc5987(displayName)}`
}

export function annotateAttachmentMentions(text: string, agentHome?: string): string {
  void agentHome
  return text.replace(/(\[(?:image|file):([^\[\]\r\n]+)\])(?! \(original name:)/g, (whole, marker: string, raw: string) => {
    const file = raw.trim()
    if (!path.isAbsolute(file)) return whole
    const meta = mediaMetaForFile(file)
    if (meta === undefined) return whole
    return `${marker} (original name: ${meta.displayName})`
  })
}
