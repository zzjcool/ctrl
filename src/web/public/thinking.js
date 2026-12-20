import { el } from "./web-utils.js"
import { state, els } from "./store.js"
import { iconMarkup } from "./icons.js"
import { timeLabel } from "./time-format.js"
import { proseArrive } from "./arrival.js"
import { createDisclosure } from "./disclosure.js"

let invalidatePillAnchor = () => {}
let scheduleStickToBottom = () => {}
let onRowToggle = () => {}

const THINKING_LABEL_LIVE = "思考中"
const THINKING_LABEL_SETTLED = "查看思考"
const THINKING_ENTER_MS = 500
const THINKING_EXIT_MS = 520
const THINKING_FOLD_FADE_MS = 180
const THINKING_FOLD_MS = THINKING_EXIT_MS + THINKING_FOLD_FADE_MS
const THINKING_FOLLOW_GAP_PX = 40
const THINKING_BLUR_MAX = 4.6
const THINKING_EXIT_BLUR_MAX = 4.2
const THINKING_TAIL_PX = 20
const THINKING_COAST_PX = 22
const THINKING_TAU = 0.016
const THINKING_DOM_LIMIT = 220
const THINKING_DOM_KEEP = 140
const THINKING_BURST_DURATION = 0.36
const THINKING_BURST_CONFIG = [
  { ang: -150, dist: 14, delay: 0 }, { ang: -105, dist: 16, delay: 0.03 },
  { ang: -55, dist: 14, delay: 0.055 }, { ang: -5, dist: 11, delay: 0.08 },
]

function setThinkingAttr(node, name, value) {
  if (!node || typeof node.setAttribute !== "function") return false
  node.setAttribute(name, value)
  return true
}

function dropThinkingAttr(node, name) {
  if (!node || typeof node.removeAttribute !== "function") return false
  node.removeAttribute(name)
  return true
}

function readThinkingAttr(node, name) {
  if (!node || typeof node.getAttribute !== "function") return ""
  const value = node.getAttribute(name)
  return value === null || value === undefined ? "" : String(value)
}

function setThinkingHidden(node, hidden) {
  if (!node) return
  node.hidden = hidden === true
  if (hidden === true) setThinkingAttr(node, "hidden", "")
  else dropThinkingAttr(node, "hidden")
}

function thinkingStyle(node) {
  if (!node) return null
  if (!node.style || typeof node.style !== "object") {
    try { node.style = {} } catch { return null }
  }
  return node.style
}

function setThinkingStyle(node, name, value) {
  const style = thinkingStyle(node)
  if (style) style[name] = value
}
function dropThinkingStyle(node, names) {
  for (const name of names) setThinkingStyle(node, name, "")
}

function thinkingReducedMotion() {
  if (typeof window === "undefined" || !window || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function thinkingDisplayText(text) {
  return String(text ?? "").replace(/\s+/g, " ")
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function easeOutCubic(p) {
  const q = 1 - clamp01(p)
  return 1 - q * q * q
}

function easeInOutSine(p) {
  return 0.5 - 0.5 * Math.cos(Math.PI * clamp01(p))
}

function springStep(t, lambda, omega) {
  return 1 - Math.exp(-lambda * t) * (Math.cos(omega * t) + (lambda / omega) * Math.sin(omega * t))
}

function thinkingGradient(distance, width) {
  const span = Math.max(180, width)
  const p = Math.min(1, Math.max(0, distance / span))
  return {
    blur: THINKING_BLUR_MAX * Math.pow(p, 1.25),
    opacity: Math.max(0.06, 1 - Math.pow(p, 1.7) * 0.94),
  }
}

function thinkingViewportWidth(node) {
  const viewport = node ? node.viewport : null
  const width = viewport && typeof viewport.clientWidth === "number" ? viewport.clientWidth : 0
  return width > 0 ? width : 320
}

function thinkingClock(node, stamp) {
  if (typeof stamp === "number" && Number.isFinite(stamp)) return stamp
  const win = typeof window === "undefined" ? null : window
  if (win && win.performance && typeof win.performance.now === "function") return win.performance.now()
  return Date.now()
}

function thinkingCharWidth(span, ch) {
  if (span && typeof span.getBoundingClientRect === "function") {
    const rect = span.getBoundingClientRect()
    if (rect && typeof rect.width === "number" && rect.width > 0) return rect.width
  }
  if (span && typeof span.offsetWidth === "number" && span.offsetWidth > 0) return span.offsetWidth
  const code = (typeof ch === "string" && ch.codePointAt(0)) || 0
  if (code === 32) return 4
  return code > 0x2e7f ? 14 : 8
}

function setThinkingPhase(node, phase) {
  if (!node || !node.block) return
  node.phase = phase
  setThinkingAttr(node.block, "data-thinking-phase", phase)
}

function thinkingGradientStyle(item, value) {
  setThinkingStyle(item.el, "filter", value.blur < 0.04 ? "none" : `blur(${value.blur.toFixed(2)}px)`)
  setThinkingStyle(item.el, "opacity", value.opacity.toFixed(3))
  item.blur = value.blur
  item.opacity = value.opacity
}

function updateThinkingGradient(node) {
  if (!node || !Array.isArray(node.chars)) return
  const width = thinkingViewportWidth(node)
  node.lastWidth = width
  for (const item of node.chars) thinkingGradientStyle(item, thinkingGradient(Math.max(0, node.textWidth - item.right), width))
}

function removeThinkingTrack(node) {
  if (!node) return
  for (const item of node.chars) if (item && item.el && typeof item.el.remove === "function") item.el.remove()
  node.chars = []
  node.display = ""
  node.textWidth = 0
  node.trackX = 0
  node.targetX = 0
}

function pruneThinkingChars(node) {
  if (node.chars.length <= THINKING_DOM_LIMIT) return
  const removed = node.chars.splice(0, node.chars.length - THINKING_DOM_KEEP)
  const cutoff = node.chars.length > 0 ? node.chars[0].left : node.textWidth
  for (const item of removed) if (item && item.el && typeof item.el.remove === "function") item.el.remove()
  for (const item of node.chars) {
    item.left -= cutoff
    item.right -= cutoff
  }
  node.textWidth = Math.max(0, node.textWidth - cutoff)
  node.trackX += cutoff
  node.targetX += cutoff
}

function appendThinkingChars(node, piece) {
  if (piece === "") return
  const spans = []
  for (const ch of Array.from(piece)) {
    const span = el("span", "tchar", ch)
    node.track.appendChild(span)
    spans.push({ el: span, ch })
  }
  let cursor = node.textWidth
  for (const entry of spans) {
    const width = thinkingCharWidth(entry.el, entry.ch)
    const left = cursor
    const item = { el: entry.el, ch: entry.ch, left, width, right: left + width, blur: 0, opacity: 1 }
    node.chars.push(item)
    cursor = item.right
  }
  node.textWidth = cursor
  pruneThinkingChars(node)
}

function applyThinkingChars(node, normalized) {
  if (node.display === normalized) return
  const previous = node.display
  const splitSurrogate = previous.length > 0 && /[\uD800-\uDBFF]$/.test(previous)
  if (splitSurrogate || !normalized.startsWith(previous)) removeThinkingTrack(node)
  const start = node.display.length
  if (normalized.length > start) appendThinkingChars(node, normalized.slice(start))
  node.display = normalized
}

function updateThinkingTransform(node, x) {
  setThinkingStyle(node.track, "transform", `translate3d(${x.toFixed(2)}px,0,0)`)
}

function updateThinkingMarquee(node, dt) {
  if (node.reduced) return
  const width = thinkingViewportWidth(node)
  const target = node.textWidth <= width - THINKING_TAIL_PX ? 0 : width - THINKING_TAIL_PX - node.textWidth
  node.targetX = target
  const k = 1 - Math.exp(-dt / THINKING_TAU)
  node.trackX += (target - node.trackX) * k
  if (node.trackX + node.textWidth > width - 2) node.trackX = width - 2 - node.textWidth
  if (node.trackX > 0) node.trackX = 0
  updateThinkingTransform(node, node.trackX)
}

function hideThinkingBurst(node) {
  if (!node || !Array.isArray(node.dots)) return
  for (const dot of node.dots) {
    setThinkingStyle(dot.el, "opacity", "0")
    setThinkingStyle(dot.el, "transform", "translate3d(0,0,0) scale(0.6)")
  }
  if (node.entrance) node.entrance.burst = node.dots.map(() => 0)
}

function updateThinkingBurst(node, t) {
  const values = []
  for (let index = 0; index < node.dots.length; index += 1) {
    const dot = node.dots[index]
    const config = THINKING_BURST_CONFIG[index]
    const angle = (config.ang * Math.PI) / 180
    const local = t - config.delay
    const p = clamp01(local / THINKING_BURST_DURATION)
    if (local <= 0 || p >= 1) {
      setThinkingStyle(dot.el, "opacity", "0")
      setThinkingStyle(dot.el, "transform", "translate3d(0,0,0) scale(0.6)")
      values.push(0)
      continue
    }
    const ease = easeOutCubic(p)
    const radius = 3 + config.dist * ease
    const dx = Math.cos(angle) * radius
    const dy = Math.sin(angle) * radius
    const opacity = Math.min(1, p / 0.18) * (1 - p)
    const scale = 0.55 + 0.65 * ease
    setThinkingStyle(dot.el, "opacity", opacity.toFixed(3))
    setThinkingStyle(dot.el, "transform", `translate3d(${dx.toFixed(2)}px,${dy.toFixed(2)}px,0) scale(${scale.toFixed(3)})`)
    values.push(Math.round(opacity * 1000) / 1000)
  }
  if (node.entrance) node.entrance.burst = values
}

function updateThinkingEntrance(node, t) {
  if (node.reduced) return
  const scaleRaw = springStep(t, 7.48, 20.68)
  const scale = 0.84 + 0.16 * scaleRaw
  const y = 5 * (1 - easeOutCubic(clamp01(t / 0.32)))
  const opacity = easeOutCubic(clamp01(t / 0.16))
  setThinkingStyle(node.liveEl, "transform", `translate3d(0,${y.toFixed(2)}px,0) scale(${scale.toFixed(4)})`)
  setThinkingStyle(node.liveEl, "opacity", opacity.toFixed(3))
  const pop = springStep(t, 13, 22.5)
  const sparkScale = Math.max(0.001, pop)
  const sparkRot = -28 * Math.exp(-7 * t) * Math.cos(10 * t)
  setThinkingStyle(node.spark, "transform", `rotate(${sparkRot.toFixed(2)}deg) scale(${sparkScale.toFixed(4)})`)
  setThinkingStyle(node.spark, "opacity", clamp01(t / 0.08).toFixed(3))
  setThinkingStyle(node.label, "opacity", "1")
  updateThinkingBurst(node, t)
  node.entrance = {
    t: Math.round(t * 10000) / 10000, scale: Math.round(scale * 10000) / 10000, y: Math.round(y * 1000) / 1000,
    opacity: Math.round(opacity * 1000) / 1000, sparkScale: Math.round(sparkScale * 10000) / 10000,
    sparkRot: Math.round(sparkRot * 100) / 100, burst: node.entrance ? [...node.entrance.burst] : [],
  }
}

function finishThinkingEntrance(node) {
  node.entranceDone = true
  dropThinkingStyle(node.liveEl, ["transform", "opacity"])
  dropThinkingStyle(node.spark, ["transform", "opacity"])
  dropThinkingStyle(node.label, ["opacity"])
  hideThinkingBurst(node)
  if (node.entrance) {
    node.entrance.t = THINKING_ENTER_MS / 1000
    node.entrance.scale = 1
    node.entrance.y = 0
    node.entrance.opacity = 1
    node.entrance.sparkScale = 1
    node.entrance.sparkRot = 0
  }
}

function updateThinkingExit(node, elapsedMs) {
  const p = clamp01(elapsedMs / THINKING_EXIT_MS)
  const blur = THINKING_EXIT_BLUR_MAX * Math.pow(p, 1.25)
  const opacity = Math.pow(1 - p, 1.35)
  const eased = easeInOutSine(p)
  const scale = 1 - 0.025 * eased
  const y = 1 * eased
  const coast = -THINKING_COAST_PX * easeOutCubic(clamp01(p / 0.58))
  const sparkOut = clamp01(p / 0.58)
  const labelOut = clamp01((p - 0.18) / 0.62)
  const sparkOpacity = 1 - sparkOut
  const labelOpacity = 1 - labelOut
  setThinkingStyle(node.liveEl, "opacity", opacity.toFixed(3))
  setThinkingStyle(node.liveEl, "transform", `translate3d(0,${y.toFixed(2)}px,0) scale(${scale.toFixed(4)})`)
  setThinkingStyle(node.track, "filter", blur > 0.02 ? `blur(${blur.toFixed(2)}px)` : "none")
  setThinkingStyle(node.track, "transform", `translate3d(${(node.exitStartX + coast).toFixed(2)}px,0,0)`)
  setThinkingStyle(node.spark, "opacity", sparkOpacity.toFixed(3))
  setThinkingStyle(
    node.spark,
    "transform",
    `rotate(${(-18 * easeOutCubic(sparkOut)).toFixed(2)}deg) scale(${(1 - 0.22 * easeOutCubic(sparkOut)).toFixed(4)})`,
  )
  setThinkingStyle(node.label, "opacity", labelOpacity.toFixed(3))
  hideThinkingBurst(node)
  node.exit = {
    p: Math.round(p * 1000) / 1000, blur: Math.round(blur * 100) / 100, opacity: Math.round(opacity * 1000) / 1000,
    scale: Math.round(scale * 10000) / 10000, y: Math.round(y * 100) / 100, coast: Math.round(coast * 100) / 100,
    sparkOpacity: Math.round(sparkOpacity * 1000) / 1000, labelOpacity: Math.round(labelOpacity * 1000) / 1000,
  }
}

function stopThinkingTimers(node) {
  if (!node) return
  const win = typeof window === "undefined" ? null : window
  if (win && typeof win.clearTimeout === "function") {
    if (node.exitTimer) win.clearTimeout(node.exitTimer)
    if (node.foldTimer) win.clearTimeout(node.foldTimer)
  }
  node.exitTimer = 0
  node.foldTimer = 0
}

function cancelThinkingFrame(node) {
  if (!node) return
  const win = typeof window === "undefined" ? null : window
  if (node.raf && win && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(node.raf)
  node.raf = 0
}

function finishThinkingFold(node) {
  if (!node || node.discarded) return
  stopThinkingTimers(node)
  setThinkingStyle(node.toggle, "opacity", "1")
  setThinkingPhase(node, "settled")
  cancelThinkingFrame(node)
}

function finishThinkingExit(node, immediate) {
  if (!node || node.discarded) return
  const win = typeof window === "undefined" ? null : window
  if (win && typeof win.clearTimeout === "function" && node.exitTimer) win.clearTimeout(node.exitTimer)
  node.exitTimer = 0
  setThinkingHidden(node.liveEl, true)
  setThinkingHidden(node.toggle, false)
  dropThinkingStyle(node.liveEl, ["transform", "opacity"])
  dropThinkingStyle(node.track, ["filter"])
  dropThinkingStyle(node.spark, ["transform", "opacity"])
  dropThinkingStyle(node.label, ["opacity"])
  hideThinkingBurst(node)
  if (immediate) {
    setThinkingStyle(node.toggle, "opacity", "1")
    node.exit = { p: 1, blur: 0, opacity: 0, scale: 1, y: 0, coast: 0, sparkOpacity: 0, labelOpacity: 0 }
    setThinkingPhase(node, "settled")
    cancelThinkingFrame(node)
    return
  }
  setThinkingStyle(node.toggle, "opacity", "0")
  node.settleStart = thinkingClock(node)
  setThinkingPhase(node, "settling")
  if (win && typeof win.setTimeout === "function") {
    node.foldTimer = win.setTimeout(() => {
      node.foldTimer = 0
      finishThinkingFold(node)
    }, THINKING_FOLD_FADE_MS)
  }
  ensureThinkingLoop(node)
}

function beginThinkingExit(node) {
  if (!node || node.discarded) return
  if (node.phase !== "thinking") return
  node.live = false
  if (node.reduced) {
    finishThinkingExit(node, true)
    return
  }
  const win = typeof window === "undefined" ? null : window
  setThinkingPhase(node, "exiting")
  node.exitStartX = node.trackX
  node.exitStart = thinkingClock(node)
  node.entranceDone = true
  updateThinkingExit(node, 0)
  ensureThinkingLoop(node)
  if (win && typeof win.setTimeout === "function") {
    node.exitTimer = win.setTimeout(() => {
      node.exitTimer = 0
      if (node.phase !== "exiting") return
      updateThinkingExit(node, THINKING_EXIT_MS)
      finishThinkingExit(node, false)
    }, THINKING_EXIT_MS)
  }
}

function resumeThinkingLive(node) {
  if (!node || node.discarded) return
  if (node.phase === "thinking" && node.live) return
  stopThinkingTimers(node)
  cancelThinkingFrame(node)
  node.live = true
  node.entranceDone = node.reduced
  node.enterStart = null
  setThinkingHidden(node.liveEl, false)
  setThinkingHidden(node.toggle, true)
  dropThinkingStyle(node.liveEl, ["transform", "opacity"])
  dropThinkingStyle(node.track, ["filter"])
  dropThinkingStyle(node.spark, ["transform", "opacity"])
  dropThinkingStyle(node.label, ["opacity"])
  dropThinkingStyle(node.toggle, ["opacity"])
  hideThinkingBurst(node)
  setThinkingPhase(node, "thinking")
  node.entrance = { t: 0, scale: 0.84, y: 5, opacity: 0, sparkScale: 0.001, sparkRot: -28, burst: [] }
  node.exit = { p: 0, blur: 0, opacity: 1, scale: 1, y: 0, coast: 0, sparkOpacity: 1, labelOpacity: 1 }
  if (node.display !== "") updateThinkingTransform(node, node.trackX)
  if (node.reduced) {
    updateThinkingStatic(node)
    return
  }
  ensureThinkingLoop(node)
}

function updateThinkingStatic(node) {
  if (!node || !node.staticLine) return
  node.staticLine.textContent = thinkingDisplayText(node.text ? node.text.textContent : "")
}

function ensureThinkingLoop(node) {
  if (!node || node.discarded || node.reduced || node.raf) return
  const win = typeof window === "undefined" ? null : window
  if (!win || typeof win.requestAnimationFrame !== "function") return
  const id = win.requestAnimationFrame((stamp) => {
    if (node.raf === id) node.raf = 0
    thinkingFrame(node, stamp)
  })
  node.raf = id
}

function thinkingNeedsFrame(node) {
  if (!node || node.discarded || node.reduced) return false
  if (node.phase === "exiting" || node.phase === "settling") return true
  if (node.phase !== "thinking") return false
  if (!node.entranceDone) return true
  return Math.abs(node.targetX - node.trackX) > 0.05
}

function thinkingFrame(node, stamp) {
  if (!node || node.discarded) return
  const now = thinkingClock(node, stamp)
  if (node.phase === "thinking") {
    if (!node.entranceDone) {
      if (node.enterStart === null) node.enterStart = now
      const t = Math.max(0, now - node.enterStart) / 1000
      updateThinkingEntrance(node, t)
      if (t >= THINKING_ENTER_MS / 1000) finishThinkingEntrance(node)
    }
    if (!node.reduced) {
      if (node.lastNow === null) node.lastNow = now
      const dt = Math.min(0.05, Math.max(0, (now - node.lastNow) / 1000))
      node.lastNow = now
      const width = thinkingViewportWidth(node)
      if (width !== node.lastWidth) {
        node.lastWidth = width
        updateThinkingGradient(node)
      }
      updateThinkingMarquee(node, dt)
    }
  } else if (node.phase === "exiting") {
    if (node.exitStart === null) node.exitStart = now
    const elapsed = Math.max(0, now - node.exitStart)
    updateThinkingExit(node, elapsed)
    if (elapsed >= THINKING_EXIT_MS) finishThinkingExit(node, false)
  } else if (node.phase === "settling") {
    if (node.settleStart === null) node.settleStart = now
    const elapsed = Math.max(0, now - node.settleStart)
    const p = clamp01(elapsed / THINKING_FOLD_FADE_MS)
    setThinkingStyle(node.toggle, "opacity", easeOutCubic(p).toFixed(3))
    if (p >= 1) finishThinkingFold(node)
  }
  if (thinkingNeedsFrame(node)) ensureThinkingLoop(node)
}

function applyThinkingText(node, text) {
  if (!node || !node.text) return
  const full = typeof text === "string" ? text : ""
  if (node.text.textContent !== full) node.text.textContent = full
  if (!node.liveEl || !Array.isArray(node.chars)) return
  const normalized = thinkingDisplayText(full)
  if (node.reduced) {
    node.display = normalized
    updateThinkingStatic(node)
    return
  }
  applyThinkingChars(node, normalized)
  updateThinkingGradient(node)
  if (node.phase === "thinking" && node.live) ensureThinkingLoop(node)
}

function createThinkingLive() {
  const live = el("div", "thinking-live")
  const marker = el("span", "thinking-marker")
  setThinkingAttr(marker, "aria-hidden", "true")
  const spark = el("span", "sparkle-core")
  spark.innerHTML = iconMarkup("sparkle", "thinking-spark")
  const burst = el("span", "thinking-burst")
  setThinkingAttr(burst, "aria-hidden", "true")
  const dots = []
  for (const config of THINKING_BURST_CONFIG) {
    const dot = el("i", "inspo-dot")
    setThinkingAttr(dot, "data-ang", String(config.ang))
    setThinkingAttr(dot, "data-dist", String(config.dist))
    setThinkingAttr(dot, "data-delay", String(config.delay))
    setThinkingStyle(dot, "opacity", "0")
    setThinkingStyle(dot, "transform", "translate3d(0,0,0) scale(0.6)")
    burst.appendChild(dot)
    dots.push({ el: dot, config })
  }
  spark.appendChild(burst)
  const label = el("span", "thinking-label", THINKING_LABEL_LIVE)
  marker.append(spark, label)
  const viewport = el("div", "thinking-viewport")
  setThinkingAttr(viewport, "aria-hidden", "true")
  const track = el("div", "thinking-track")
  const staticLine = el("div", "thinking-static")
  setThinkingHidden(staticLine, true)
  viewport.append(track, staticLine)
  live.append(marker, viewport)
  return { live, marker, spark, dots, label, viewport, track, staticLine }
}

function thinkingBlock(text, label, liveBlock) {
  const block = el("div", "thinking disclosure")
  const toggle = el("button", "thinking-fold thinking-title disclosure-head")
  toggle.type = "button"
  toggle.innerHTML = iconMarkup("chevron-right", "thinking-mark")
  const foldLabel = el("span", liveBlock ? "thinking-fold-label" : "thinking-fold-label thinking-label", label)
  toggle.appendChild(foldLabel)
  const content = el("div", "disclosure-track thinking-disclosure")
  const clip = el("div", "disclosure-clip thinking-clip")
  const body = el("p", "thinking-text disclosure-body")
  body.textContent = text
  clip.appendChild(body)
  content.appendChild(clip)
  block.append(toggle, content)
  let owner = null
  const disclosure = createDisclosure({
    mode: "track",
    doc: typeof document === "undefined" ? null : document,
    win: typeof window === "undefined" ? null : window,
    nodes: { root: block, head: toggle, content, body },
    userAttrs: { "data-reader-open": "true" },
    onToggle: () => {
      if (owner) owner.manual = true
      onRowToggle()
    },
  })
  const node = {
    block, toggle, label: foldLabel, foldLabel, content, text: body, disclosure, manual: false, live: false, full: false,
    timer: 0, turnKey: "", chars: [], display: "", textWidth: 0, trackX: 0, targetX: 0, lastWidth: 0, raf: 0,
    lastNow: null, phase: "settled", reduced: false, entranceDone: true, enterStart: null, exitStart: null,
    exitStartX: 0, settleStart: null, exitTimer: 0, foldTimer: 0,
  }
  owner = node
  setThinkingHidden(toggle, false)
  setThinkingPhase(node, "settled")
  return node
}

function buildThinking() {
  const row = el("div", "row row-agent row-thinking")
  const time = document.createElement("time")
  time.className = "row-time"
  time.textContent = timeLabel(new Date())
  const body = el("div", "row-body")
  const parts = thinkingBlock("", THINKING_LABEL_SETTLED, true)
  const liveParts = createThinkingLive()
  parts.block.insertBefore(liveParts.live, parts.toggle)
  body.appendChild(parts.block)
  row.append(body, time)
  const node = {
    ...parts, row, label: liveParts.label, foldLabel: parts.label, liveEl: liveParts.live, marker: liveParts.marker,
    spark: liveParts.spark, dots: liveParts.dots, viewport: liveParts.viewport, track: liveParts.track,
    staticLine: liveParts.staticLine, live: true, reduced: thinkingReducedMotion(), phase: "thinking", discarded: false,
    entranceDone: false, lastNow: null, raf: 0, exitTimer: 0, foldTimer: 0, settleStart: null, exitStartX: 0,
    entrance: { t: 0, scale: 0.84, y: 5, opacity: 0, sparkScale: 0.001, sparkRot: -28, burst: [] },
    exit: { p: 0, blur: 0, opacity: 1, scale: 1, y: 0, coast: 0, sparkOpacity: 1, labelOpacity: 1 },
  }
  setThinkingHidden(node.liveEl, false)
  setThinkingHidden(node.toggle, true)
  setThinkingStyle(node.toggle, "opacity", "0")
  if (node.reduced) {
    setThinkingHidden(node.track, true)
    setThinkingHidden(node.staticLine, false)
    node.entranceDone = true
  } else {
    setThinkingHidden(node.track, false)
    setThinkingHidden(node.staticLine, true)
  }
  setThinkingPhase(node, "thinking")
  return node
}

function setThinkingOpen(node, open) {
  if (!node || !node.disclosure) return
  node.disclosure.setOpen(open)
}

function thinkingOpen(node) {
  return Boolean(node && node.disclosure && node.disclosure.isOpen())
}

function thinkingLedger() {
  if (!Array.isArray(state.thinkingBlocks)) state.thinkingBlocks = []
  return state.thinkingBlocks
}

function pruneLiveThinking() {
  const ledger = thinkingLedger()
  const kept = []
  for (const entry of ledger) {
    if (!entry || !entry.node) continue
    const row = entry.node.row
    if (row && row.parentNode === null) continue
    kept.push(entry)
  }
  if (kept.length > 16) kept.splice(0, kept.length - 16)
  state.thinkingBlocks = kept
  return kept
}

function rememberLiveThinking(node, turnKey) {
  const ledger = pruneLiveThinking()
  if (ledger.some((entry) => entry.node === node)) return
  ledger.push({ node, turnKey, claimed: false })
}

function thinkingTurnTime(entry) {
  const key =
    entry && typeof entry.turnKey === "string"
      ? entry.turnKey
      : entry && entry.node && typeof entry.node.turnKey === "string"
        ? entry.node.turnKey
        : ""
  const ms = Date.parse(key)
  return Number.isFinite(ms) ? ms : null
}

function thinkingEntryMatchesTurn(entry, at) {
  const turnTime = thinkingTurnTime(entry)
  if (turnTime === null) return true
  if (!Number.isFinite(at)) return false
  return at >= turnTime
}

function relatedThinking(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false
  if (left.trim() === "" || right.trim() === "") return false
  return left === right || left.startsWith(right) || right.startsWith(left)
}

function liveThinkingText(node) {
  if (!node || !node.text) return ""
  return typeof node.text.textContent === "string" ? node.text.textContent : ""
}

function updateLiveThinkingText(node, text) {
  if (!node || !node.text || typeof text !== "string") return false
  const current = liveThinkingText(node)
  if (text.length <= current.length) return false
  if (current !== "" && !text.startsWith(current)) return false
  applyThinkingText(node, text)
  if (state.thinkingEl === node && state.turn && typeof state.turn === "object") {
    state.turn = { ...state.turn, thinking: text }
  }
  return true
}

function claimLiveThinking(text, at) {
  if (typeof text !== "string" || text.trim() === "") return null
  const entries = pruneLiveThinking()
  const active = state.thinkingEl
  let fallback = null
  if (active && !entries.some((entry) => entry.node === active)) {
    entries.push({ node: active, turnKey: active.turnKey, claimed: false })
  }
  for (const entry of entries) {
    if (!entry || !entry.node) continue
    if (entry.claimed === true) continue
    if (!thinkingEntryMatchesTurn(entry, at)) continue
    const current = liveThinkingText(entry.node)
    if (relatedThinking(current, text)) {
      entry.claimed = true
      if (text.length > current.length && text.startsWith(current)) updateLiveThinkingText(entry.node, text)
      return entry.node
    }
    if (current === "" && active === entry.node && fallback === null) fallback = entry
  }
  if (fallback !== null) {
    fallback.claimed = true
    updateLiveThinkingText(fallback.node, text)
    return fallback.node
  }
  return null
}

function discardThinking() {
  const node = state.thinkingEl
  state.thinkingEl = null
  if (!node) return
  node.discarded = true
  stopThinkingTimers(node)
  cancelThinkingFrame(node)
  if (node.row && typeof node.row.remove === "function") node.row.remove()
  if (Array.isArray(state.thinkingBlocks)) {
    state.thinkingBlocks = state.thinkingBlocks.filter((entry) => !entry || entry.node !== node)
  }
}

function settleThinking() {
  const node = state.thinkingEl
  if (!node) return
  state.thinkingEl = null
  node.live = false
  beginThinkingExit(node)
}

function thinkingText() {
  const turn = state.turn
  if (!turn || typeof turn.thinking !== "string") return ""
  return turn.thinking.trim() === "" ? "" : turn.thinking
}

function streamingText() {
  const turn = state.turn
  if (!turn || turn.running !== true || typeof turn.partial !== "string") return ""
  return turn.partial
}

function nearTimelineBottom() {
  const box = els.timeline
  if (!box) return false
  return box.scrollHeight - box.clientHeight - box.scrollTop < THINKING_FOLLOW_GAP_PX
}

function thinkingLivePhase(turn) {
  if (!turn || typeof turn.phase !== "string" || turn.phase === "") return true
  return turn.phase === "thinking"
}

function syncThinking() {
  const text = thinkingText()
  const turn = state.turn
  const running = Boolean(turn && turn.running === true)
  const key = running && typeof turn.startedAt === "string" ? turn.startedAt : ""
  if (state.thinkingEl && (state.thinkingEl.turnKey !== key || text === "")) settleThinking()
  if (text === "") return
  let fresh = false
  if (!state.thinkingEl) {
    state.thinkingEl = buildThinking()
    state.thinkingEl.turnKey = key
    invalidatePillAnchor()
    fresh = true
  }
  const node = state.thinkingEl
  const grew = node.text.textContent !== text
  const live = thinkingLivePhase(turn) && streamingText() === ""
  const follow = grew && nearTimelineBottom()
  if (grew) applyThinkingText(node, text)
  node.live = live
  if (live) resumeThinkingLive(node)
  else beginThinkingExit(node)
  const anchor = state.partialEl && state.partialEl.row.parentNode === els.rows ? state.partialEl.row : null
  if (node.row.parentNode !== els.rows) {
    if (anchor !== null) els.rows.insertBefore(node.row, anchor)
    else els.rows.appendChild(node.row)
  }
  if (fresh) rememberLiveThinking(node, key)
  if (fresh) proseArrive([node.block])
  if (follow) scheduleStickToBottom()
}

export { THINKING_LABEL_LIVE, THINKING_LABEL_SETTLED, THINKING_FOLD_MS, THINKING_ENTER_MS, THINKING_EXIT_MS, THINKING_FOLD_FADE_MS, THINKING_DOM_LIMIT, THINKING_DOM_KEEP, thinkingBlock, buildThinking, setThinkingOpen, thinkingOpen, settleThinking, claimLiveThinking, updateLiveThinkingText, discardThinking, thinkingText, streamingText, syncThinking }

export function wireThinking(deps) {
  ({ invalidatePillAnchor, scheduleStickToBottom, onRowToggle } = deps)
}
