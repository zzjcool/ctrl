const FALLBACK_FONT = "12px monospace"
const fontCaches = new Map()
let contextSource = null
let contextFactory = null
let contextChecked = false
let contextValue = null

function estimateCharWidth(ch) {
  const code = typeof ch === "string" && ch.length > 0 ? ch.codePointAt(0) || 0 : 0
  if (code === 32) return 4
  return code > 0x2e7f ? 14 : 8
}

function contextFromCanvas(canvas) {
  if (!canvas || typeof canvas.getContext !== "function") return null
  try {
    const context = canvas.getContext("2d")
    if (context && typeof context.measureText === "function") return context
  } catch {
    return null
  }
  return null
}

function measureContext() {
  const doc = typeof document !== "undefined" ? document : null
  const offscreen = typeof OffscreenCanvas !== "undefined" ? OffscreenCanvas : null
  const source = doc || offscreen || null
  const factory = doc && typeof doc.createElement === "function" ? doc.createElement : offscreen
  if (contextChecked && contextSource === source && contextFactory === factory) return contextValue
  let found = null
  if (doc && typeof doc.createElement === "function") {
    try {
      found = contextFromCanvas(doc.createElement("canvas"))
    } catch {
      found = null
    }
  }
  if (!found && offscreen) {
    try {
      found = contextFromCanvas(new offscreen(1, 1))
    } catch {
      found = null
    }
  }
  contextChecked = true
  contextSource = source
  contextFactory = factory
  contextValue = found
  return found
}

function fontKey(font) {
  return typeof font === "string" && font.trim() !== "" ? font : FALLBACK_FONT
}

function entryFor(font) {
  const key = fontKey(font)
  const context = measureContext()
  const cached = fontCaches.get(key)
  if (cached && cached.context === context) {
    if (context && context.font !== key) {
      try { context.font = key } catch {}
    }
    return cached
  }
  if (context) {
    try { context.font = key } catch {}
  }
  const entry = { context, chars: new Map() }
  fontCaches.set(key, entry)
  return entry
}

function measureCharWidth(ch, font) {
  const value = typeof ch === "string" ? ch : ""
  if (value === "") return 0
  const entry = entryFor(font)
  const cached = entry.chars.get(value)
  if (cached !== undefined) return cached
  let width = 0
  if (entry.context) {
    try {
      const metrics = entry.context.measureText(value)
      const measured = metrics && Number(metrics.width)
      if (Number.isFinite(measured) && measured > 0) width = measured
    } catch {}
  }
  if (!(width > 0)) width = estimateCharWidth(value)
  entry.chars.set(value, width)
  return width
}

function measureTextWidth(text, font) {
  const source = String(text ?? "")
  if (source === "") return 0
  let width = 0
  for (const ch of Array.from(source)) width += measureCharWidth(ch, font)
  return width
}

function resolveFont(node) {
  if (!node || node.isConnected === false || typeof window === "undefined" || !window || typeof window.getComputedStyle !== "function") {
    return FALLBACK_FONT
  }
  try {
    const style = window.getComputedStyle(node)
    if (!style) return FALLBACK_FONT
    if (typeof style.fontSize === "string" && style.fontSize !== "" && typeof style.fontFamily === "string" && style.fontFamily !== "") {
      const weight = typeof style.fontWeight === "string" && style.fontWeight !== "" ? `${style.fontWeight} ` : ""
      const slant = typeof style.fontStyle === "string" && style.fontStyle !== "" && style.fontStyle !== "normal" ? `${style.fontStyle} ` : ""
      return `${slant}${weight}${style.fontSize} ${style.fontFamily}`
    }
    if (typeof style.font === "string" && style.font.trim() !== "") return style.font
  } catch {
    return FALLBACK_FONT
  }
  return FALLBACK_FONT
}

function resetTextMetricsCache() {
  fontCaches.clear()
  contextSource = null
  contextFactory = null
  contextChecked = false
  contextValue = null
}

function charWidthCacheSize(font) {
  const entry = fontCaches.get(fontKey(font))
  return entry ? entry.chars.size : 0
}

export { FALLBACK_FONT, estimateCharWidth, measureCharWidth, measureTextWidth, resolveFont, resetTextMetricsCache, charWidthCacheSize }
