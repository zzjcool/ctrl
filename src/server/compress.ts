import { createHash } from "node:crypto"
import { brotliCompress, constants, gzip } from "node:zlib"

export type CompressedEncoding = "br" | "gzip"

export type ContentEncoding = CompressedEncoding | "identity"

export const MIN_COMPRESS_BYTES = 1024

const STATIC_CACHE_ENTRIES = 64

const STATIC_CACHE_BYTES = 32 * 1024 * 1024

const SHARED_CACHE_ENTRIES = 64

const SHARED_CACHE_BYTES = 16 * 1024 * 1024

class ByteLru {
  private readonly entries = new Map<string, Buffer>()

  private bytes = 0

  private readonly maxEntries: number

  private readonly maxBytes: number

  constructor(maxEntries: number, maxBytes: number) {
    this.maxEntries = maxEntries
    this.maxBytes = maxBytes
  }

  get(key: string): Buffer | undefined {
    const hit = this.entries.get(key)
    if (hit === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit
  }

  set(key: string, value: Buffer): void {
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.bytes -= existing.byteLength
      this.entries.delete(key)
    }
    if (value.byteLength > this.maxBytes) return
    this.entries.set(key, value)
    this.bytes += value.byteLength
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      const dropped = this.entries.get(oldest)
      this.entries.delete(oldest)
      if (dropped !== undefined) this.bytes -= dropped.byteLength
    }
  }
}

const staticCache = new ByteLru(STATIC_CACHE_ENTRIES, STATIC_CACHE_BYTES)

const sharedCache = new ByteLru(SHARED_CACHE_ENTRIES, SHARED_CACHE_BYTES)

function baseMediaType(value: string): string {
  const semicolon = value.indexOf(";")
  const base = semicolon === -1 ? value : value.slice(0, semicolon)
  return base.trim().toLowerCase()
}

export function isCompressibleType(value: string): boolean {
  const base = baseMediaType(value)
  if (base === "") return false
  if (base === "image/svg+xml") return true
  if (base.startsWith("font/") || base.startsWith("image/")) return false
  if (base.startsWith("audio/") || base.startsWith("video/")) return false
  if (base.startsWith("text/")) return true
  if (base === "application/javascript" || base === "application/x-javascript") return true
  if (base === "application/ecmascript") return true
  if (base === "application/json" || base === "application/xml") return true
  if (base === "application/xhtml+xml") return true
  return base.endsWith("+json") || base.endsWith("+xml")
}

function qualityMap(header: string | string[] | undefined): Map<string, number> {
  const map = new Map<string, number>()
  if (header === undefined) return map
  const raw = Array.isArray(header) ? header.join(",") : header
  for (const part of raw.split(",")) {
    const pieces = part.trim().split(";")
    const coding = pieces[0] === undefined ? "" : pieces[0].trim().toLowerCase()
    if (coding === "") continue
    let quality = 1
    for (const piece of pieces.slice(1)) {
      const trimmed = piece.trim()
      const equals = trimmed.indexOf("=")
      if (equals === -1) continue
      if (trimmed.slice(0, equals).trim().toLowerCase() !== "q") continue
      const parsed = Number.parseFloat(trimmed.slice(equals + 1).trim())
      if (Number.isFinite(parsed)) quality = parsed
    }
    map.set(coding, quality)
  }
  return map
}

function qualityOf(map: Map<string, number>, coding: string): number {
  const explicit = map.get(coding)
  if (explicit !== undefined) return explicit
  return map.get("*") ?? 0
}

export function encodingCandidates(header: string | string[] | undefined): CompressedEncoding[] {
  const map = qualityMap(header)
  const ranked: Array<{ coding: CompressedEncoding; quality: number; rank: number }> = []
  const br = qualityOf(map, "br")
  const gz = qualityOf(map, "gzip")
  if (br > 0) ranked.push({ coding: "br", quality: br, rank: 0 })
  if (gz > 0) ranked.push({ coding: "gzip", quality: gz, rank: 1 })
  ranked.sort((left, right) => right.quality - left.quality || left.rank - right.rank)
  return ranked.map((entry) => entry.coding)
}

export function negotiateEncoding(header: string | string[] | undefined): ContentEncoding {
  return encodingCandidates(header)[0] ?? "identity"
}

function compressRaw(body: Buffer, encoding: CompressedEncoding): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (encoding === "br") {
      brotliCompress(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }, (error, result) => {
        if (error !== null) reject(error)
        else resolve(result)
      })
      return
    }
    gzip(body, (error, result) => {
      if (error !== null) reject(error)
      else resolve(result)
    })
  })
}

export { compressRaw as compressBody }

export async function compressStaticBody(
  cacheKey: string,
  body: Buffer,
  encoding: CompressedEncoding,
): Promise<Buffer> {
  const key = `${cacheKey}|${encoding}`
  const hit = staticCache.get(key)
  if (hit !== undefined) return hit
  const compressed = await compressRaw(body, encoding)
  staticCache.set(key, compressed)
  return compressed
}

export async function compressBodyCached(body: Buffer, encoding: CompressedEncoding): Promise<Buffer> {
  const digest = createHash("sha256").update(body).digest("base64url")
  const key = `${encoding}:${digest}`
  const hit = sharedCache.get(key)
  if (hit !== undefined) return hit
  const compressed = await compressRaw(body, encoding)
  sharedCache.set(key, compressed)
  return compressed
}
