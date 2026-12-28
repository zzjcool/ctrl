import { statSync } from "node:fs"
import path from "node:path"
import type { SessionEvent } from "../engine/durable.ts"
import { probeImageFile } from "../media/image-probe.ts"
import type { ImageDimensions } from "../media/image-probe.ts"
import { MEDIA_DIR, imageMimeType, mediaPath } from "../media/images.ts"
import { IMAGE_MARKER } from "../shared/media-markers.ts"
import { readMediaMeta } from "../media/names.ts"

interface MediaMetaCacheEntry {
  mtimeMs: number
  size: number
  dimensions: ImageDimensions | null
}

const mediaMetaCache = new Map<string, MediaMetaCacheEntry>()

function addReferencedName(agentHome: string, raw: string, names: Map<string, string>, includeFiles: boolean): void {
  const file = raw.trim()
  if (file === "") return
  let name = ""
  if (file.startsWith("/media/")) {
    try {
      name = decodeURIComponent(file.slice("/media/".length))
    } catch {
      return
    }
  } else if (file.includes("attachment=")) {
    const match = /[?&]attachment=([^&\s"']+)/.exec(file)
    if (match === null) return
    try {
      name = decodeURIComponent(String(match[1] ?? ""))
    } catch {
      return
    }
  } else {
    if (!includeFiles && !file.includes("/media/")) return
    name = path.basename(file)
  }
  const target = mediaPath(agentHome, name)
  if (target === undefined) return
  if (!file.startsWith("/media/") && !file.includes("attachment=")) {
    if (!path.isAbsolute(file) || path.dirname(path.resolve(file)) !== path.resolve(agentHome, MEDIA_DIR)) return
  }
  if (!includeFiles && imageMimeType(target) === undefined) return
  names.set(target, name)
}

function mediaNamesInEvents(agentHome: string, events: readonly SessionEvent[], includeFiles = false): string[] {
  const names = new Map<string, string>()
  const scan = (text: string): void => {
    for (const match of text.matchAll(new RegExp(IMAGE_MARKER.source, "g"))) addReferencedName(agentHome, String(match[1] ?? ""), names, includeFiles)
    if (includeFiles) {
      for (const match of text.matchAll(/\[(?:image|file):([^\[\]\r\n]+)\]/g)) addReferencedName(agentHome, String(match[1] ?? ""), names, true)
    }
    for (const match of text.matchAll(/\/media\/([A-Za-z0-9%._~-]+)/g)) addReferencedName(agentHome, `/media/${String(match[1] ?? "")}`, names, includeFiles)
    if (includeFiles) {
      for (const match of text.matchAll(/[?&]attachment=([^&\s"']+)/g)) addReferencedName(agentHome, `?attachment=${String(match[1] ?? "")}`, names, true)
    }
  }
  const seen = new WeakSet<object>()
  const walk = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || value === undefined) return
    if (typeof value === "string") {
      scan(value)
      return
    }
    if (typeof value !== "object") return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1)
      return
    }
    for (const child of Object.values(value as Record<string, unknown>)) walk(child, depth + 1)
  }
  for (const event of events) walk(event, 0)
  return [...names.values()]
}
function mediaDimensions(agentHome: string, name: string): ImageDimensions | undefined {
  const target = mediaPath(agentHome, name)
  if (target === undefined) return undefined
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(target)
  } catch {
    return undefined
  }
  if (!info.isFile()) return undefined
  const cached = mediaMetaCache.get(target)
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.dimensions ?? undefined
  }
  let dimensions: ImageDimensions | null = null
  try {
    if (imageMimeType(target) !== undefined) dimensions = probeImageFile(target) ?? null
  } catch {}
  mediaMetaCache.set(target, { mtimeMs: info.mtimeMs, size: info.size, dimensions })
  if (mediaMetaCache.size > 2048) {
    const oldest = mediaMetaCache.keys().next().value
    if (typeof oldest === "string") mediaMetaCache.delete(oldest)
  }
  return dimensions ?? undefined
}

function mediaMetadataForEvents(agentHome: string, events: readonly SessionEvent[]): Record<string, ImageDimensions> {
  const media: Record<string, ImageDimensions> = {}
  for (const name of mediaNamesInEvents(agentHome, events)) {
    const dimensions = mediaDimensions(agentHome, name)
    if (dimensions === undefined) continue
    const target = mediaPath(agentHome, name)
    if (target !== undefined) media[target] = dimensions
  }
  return media
}

export interface MediaNameEntry {
  originalName: string
  displayName: string
}

function mediaAttachmentNamesForEvents(agentHome: string, events: readonly SessionEvent[]): Record<string, MediaNameEntry> {
  const result: Record<string, MediaNameEntry> = {}
  for (const name of mediaNamesInEvents(agentHome, events, true)) {
    const target = mediaPath(agentHome, name)
    if (target === undefined) continue
    try {
      if (!statSync(target).isFile()) continue
    } catch {
      continue
    }
    const meta = readMediaMeta(agentHome, name)
    result[target] = meta === undefined
      ? { originalName: name, displayName: name }
      : { originalName: meta.originalName, displayName: meta.displayName }
  }
  return result
}

export { mediaAttachmentNamesForEvents, mediaMetadataForEvents }
