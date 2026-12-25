import { readFileSync } from "node:fs"

export interface ImageDimensions {
  width: number
  height: number
}

export interface ImageInfo extends ImageDimensions {
  animated: boolean
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = ""
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(bytes[offset + index] ?? 0)
  return text
}

function u16be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)
}

function u16le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8)
}

function u24le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16)
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  )
}

function u32le(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) +
    ((bytes[offset + 1] ?? 0) << 8) +
    ((bytes[offset + 2] ?? 0) << 16) +
    (((bytes[offset + 3] ?? 0) << 24) >>> 0)
  )
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function pngInfo(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 24) return undefined
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return undefined
  }
  let offset = 8
  let width = 0
  let height = 0
  let animated = false
  while (offset + 12 <= bytes.length) {
    const length = u32be(bytes, offset)
    const type = ascii(bytes, offset + 4, 4)
    const data = offset + 8
    if (data + length + 4 > bytes.length) {
      if (type === "IHDR" && length >= 8 && data + 8 <= bytes.length) {
        width = u32be(bytes, data)
        height = u32be(bytes, data + 4)
      }
      break
    }
    if (type === "IHDR" && length >= 8) {
      width = u32be(bytes, data)
      height = u32be(bytes, data + 4)
    } else if (type === "acTL") {
      animated = true
    }
    if (type === "IDAT" || type === "IEND") break
    const next = data + length + 4
    if (next <= offset) break
    offset = next
  }
  if (width <= 0 || height <= 0) return undefined
  return { width, height, animated }
}

function isJpegSof(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

function jpegInfo(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 1 < bytes.length) {
    while (offset < bytes.length && bytes[offset] !== 0xff) offset += 1
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) break
    const marker = bytes[offset] ?? 0
    offset += 1
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) break
    const length = u16be(bytes, offset)
    if (length < 2 || offset + length > bytes.length) break
    if (isJpegSof(marker) && length >= 7) {
      const height = u16be(bytes, offset + 3)
      const width = u16be(bytes, offset + 5)
      if (width > 0 && height > 0) return { width, height, animated: false }
    }
    offset += length
  }
  return undefined
}

function webpInfo(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 16) return undefined
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return undefined
  let offset = 12
  let dimensions: ImageDimensions | undefined
  let animated = false
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4)
    const size = u32le(bytes, offset + 4)
    const data = offset + 8
    if (data + size > bytes.length) break
    if (type === "VP8 " && size >= 10) {
      if (bytes[data + 3] === 0x9d && bytes[data + 4] === 0x01 && bytes[data + 5] === 0x2a) {
        const width = u16le(bytes, data + 6) & 0x3fff
        const height = u16le(bytes, data + 8) & 0x3fff
        if (width > 0 && height > 0 && dimensions === undefined) dimensions = { width, height }
      }
    } else if (type === "VP8L" && size >= 5 && bytes[data] === 0x2f) {
      const bits = u32le(bytes, data + 1)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >>> 14) & 0x3fff) + 1
      if (width > 0 && height > 0 && dimensions === undefined) dimensions = { width, height }
    } else if (type === "VP8X" && size >= 10) {
      const flags = bytes[data] ?? 0
      if ((flags & 0x02) !== 0) animated = true
      const width = u24le(bytes, data + 4) + 1
      const height = u24le(bytes, data + 7) + 1
      if (width > 0 && height > 0) dimensions = { width, height }
    } else if (type === "ANIM") {
      animated = true
    }
    const next = data + size + (size & 1)
    if (next <= offset) break
    offset = next
  }
  if (dimensions === undefined) return undefined
  return { width: dimensions.width, height: dimensions.height, animated }
}

export function inspectImage(bytes: Uint8Array): ImageInfo | undefined {
  return pngInfo(bytes) ?? jpegInfo(bytes) ?? webpInfo(bytes)
}

export function probeImageDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  const info = inspectImage(bytes)
  return info === undefined ? undefined : { width: info.width, height: info.height }
}

export function probeImageSize(bytes: Uint8Array): ImageDimensions | undefined {
  return probeImageDimensions(bytes)
}

export function isAnimatedImage(bytes: Uint8Array): boolean {
  return inspectImage(bytes)?.animated === true
}

export function probeImageFile(file: string): ImageDimensions | undefined {
  try {
    return probeImageDimensions(readFileSync(file))
  } catch {
    return undefined
  }
}

export function isAnimatedImageFile(file: string): boolean {
  try {
    return isAnimatedImage(readFileSync(file))
  } catch {
    return false
  }
}
