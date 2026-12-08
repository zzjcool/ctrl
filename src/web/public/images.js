export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"]

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024

export const IMAGE_MARKER = /\[image:([^\[\]\r\n]+)\]/g

export const MEDIA_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{6}\.(png|jpg|jpeg|webp)$/

const MARKER_AT = /\[image:([^\[\]\r\n]+)\]/y
const FENCE_AT = /^ {0,3}(`{3,}|~{3,})/
const TICK = "`"
const FENCE_SPACE = " \t\r"

export function mediaName(file) {
  const name = String(file ?? "").split("/").pop() || ""
  return MEDIA_NAME.test(name) ? name : ""
}

export function mediaUrl(file) {
  const name = mediaName(file)
  return name ? `/media/${encodeURIComponent(name)}` : ""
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
        const target = String(found[1] || "").trim()
        if (target) images.push(target)
        kept.push(" ")
        index += found[0].length
        continue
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
