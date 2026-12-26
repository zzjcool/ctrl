import { t as tr, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { state, els } from "./store.js"
import { iconMarkup } from "./icons.js"
import { placeQuoteClock } from "./row-quote.js"
import { timeLabel } from "./time-format.js"; import { syncedNow } from "./time-sync.js"
import { proseArrive } from "./arrival.js"
import { createDisclosure } from "./disclosure.js"
import { completeThinkingNode, flushThinkingNode, pendingThinkingReveal, revealThinkingNode, stepThinkingNode } from "./thinking-reveal.js"
import { orderDropNode, orderLiveNext, orderPlaceRow } from "./timeline-order.js"
import * as streamMetrics from "./stream-metrics.js"
let invalidatePillAnchor = () => {}; let scheduleStickToBottom = () => {}; let onRowToggle = () => {}
const THINKING_LABEL_LIVE = "思考中"; const THINKING_LABEL_SETTLED = "查看思考"
let thinkingLabelLive = tr("run.thinking"), thinkingLabelSettled = tr("thinking.view-thinking")
onLocaleChange(() => { thinkingLabelLive = tr("run.thinking"); thinkingLabelSettled = tr("thinking.view-thinking") })
const THINKING_ENTER_MS = 500
const THINKING_EXIT_MS = 280
const THINKING_FOLLOW_GAP_PX = 40
const THINKING_BLUR_MAX = 4.6
const THINKING_EDGE_FADE_PX = 64
const THINKING_TAIL_PX = 20
const THINKING_COAST_PX = 8
const THINKING_TAU = 0.016
const THINKING_DOM_LIMIT = 220
const THINKING_DOM_KEEP = 140
const THINKING_STYLE_TAIL = 200
const THINKING_BURST_DURATION = 0.36
const THINKING_BURST_CONFIG = [
  { ang: -150, dist: 14, delay: 0 }, { ang: -105, dist: 16, delay: 0.03 },
  { ang: -55, dist: 14, delay: 0.055 }, { ang: -5, dist: 11, delay: 0.08 },
]
function setThinkingAttr(node, name, value) {
  if (!node || typeof node.setAttribute !== "function") return false
  node.setAttribute(name, value); return true
}
function dropThinkingAttr(node, name) {
  if (!node || typeof node.removeAttribute !== "function") return false
  node.removeAttribute(name); return true
}
function setThinkingHidden(node, hidden) {
  if (!node) return
  node.hidden = hidden === true
  if (hidden === true) setThinkingAttr(node, "hidden", ""); else dropThinkingAttr(node, "hidden")
}
function thinkingStyle(node) {
  if (!node) return null
  if (!node.style || typeof node.style !== "object") { try { node.style = {} } catch { return null } }
  return node.style
}
function setThinkingStyle(node, name, value) { const style = thinkingStyle(node); if (!style || style[name] === value) return false; style[name] = value; return true }
function dropThinkingStyle(node, names) { for (const name of names) setThinkingStyle(node, name, "") }
function thinkingReducedMotion() {
  if (typeof window === "undefined" || !window || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}
function thinkingDisplayText(text) { return String(text ?? "").replace(/\s+/g, " ") }
function clamp01(value) { return value < 0 ? 0 : value > 1 ? 1 : value }
function easeOutCubic(p) { const q = 1 - clamp01(p); return 1 - q * q * q }
function easeInOutSine(p) { return 0.5 - 0.5 * Math.cos(Math.PI * clamp01(p)) }
function springStep(t, lambda, omega) { return 1 - Math.exp(-lambda * t) * (Math.cos(omega * t) + (lambda / omega) * Math.sin(omega * t)) }
function smoothStep(p) { const q = clamp01(p); return q * q * (3 - 2 * q) }
function thinkingEdgeFactor(node, item) { return clamp01((item.left + node.trackX) / THINKING_EDGE_FADE_PX) }
function streamFadeGradient(distance, width, edge) {
  const span = Math.max(180, width)
  const p = Math.min(1, Math.max(0, distance / span))
  const blur = THINKING_BLUR_MAX * Math.pow(p, 1.25)
  const base = Math.max(0.06, 1 - Math.pow(p, 1.7) * 0.94)
  const soft = edge * edge * (3 - 2 * edge)
  const weight = Math.min(1, Math.max(0, (p - 0.35) / 0.45)); return { blur, opacity: base * (1 - weight * (1 - soft)) }
}
function thinkingViewportWidth(node) {
  const viewport = node ? node.viewport : null
  const width = viewport && typeof viewport.clientWidth === "number" ? viewport.clientWidth : 0; return width > 0 ? width : 320
}
function thinkingClock(node, stamp) {
  if (typeof stamp === "number" && Number.isFinite(stamp)) return stamp
  const win = typeof window === "undefined" ? null : window
  return win && win.performance && typeof win.performance.now === "function" ? win.performance.now() : Date.now()
}
function thinkingCharWidth(ch, font) {
  const metrics = typeof streamMetrics !== "undefined" ? streamMetrics : null
  if (metrics && typeof metrics.measureCharWidth === "function") return metrics.measureCharWidth(ch, font)
  const code = (typeof ch === "string" && ch.codePointAt(0)) || 0
  if (code === 32) return 4
  return code > 0x2e7f ? 14 : 8
}
function streamFontFor(node) {
  if (!node) return undefined; if (node.font) return node.font
  const target = node.track || node.viewport || null; const metrics = typeof streamMetrics !== "undefined" ? streamMetrics : null
  if (!target || !metrics || typeof metrics.resolveFont !== "function") return undefined
  const font = metrics.resolveFont(target); if (typeof font === "string" && font !== "" && font !== metrics.FALLBACK_FONT) node.font = font; return node.font
}
function setThinkingPhase(node, phase) {
  if (!node || !node.block) return
  node.phase = phase
  setThinkingAttr(node.block, "data-thinking-phase", phase)
}
function thinkingGradientStyle(item, value) {
  const filter = value.blur < 0.04 ? "none" : `blur(${value.blur.toFixed(2)}px)`
  const opacity = value.opacity.toFixed(3)
  if (item.filter !== filter) { setThinkingStyle(item.el, "filter", filter); item.filter = filter }
  if (item.opacityStyle !== opacity) { setThinkingStyle(item.el, "opacity", opacity); item.opacityStyle = opacity }
  item.blur = value.blur; item.opacity = value.opacity
}
function thinkingEdgeStyleVisible(node, item) {
  const screenLeft = item ? item.left + node.trackX : 0
  return Boolean(item) && screenLeft < THINKING_EDGE_FADE_PX && screenLeft + item.width >= 0
}
function updateThinkingGradient(node) {
  if (!node || !Array.isArray(node.chars)) return
  const width = thinkingViewportWidth(node); node.lastWidth = width
  const start = Math.max(0, node.chars.length - THINKING_STYLE_TAIL)
  for (let index = 0; index < node.chars.length; index += 1) {
    const item = node.chars[index]
    if (!item || (index < start && !item.dirty && !thinkingEdgeStyleVisible(node, item))) continue
    thinkingGradientStyle(item, streamFadeGradient(Math.max(0, node.textWidth - item.right), width, thinkingEdgeFactor(node, item))); item.dirty = false
  }
}
function updateThinkingEdgeFade(node) {
  if (!node || !Array.isArray(node.chars)) return
  const width = node.lastWidth || thinkingViewportWidth(node)
  for (const item of node.chars) {
    const screenLeft = item.left + node.trackX; if (screenLeft >= THINKING_EDGE_FADE_PX) break; if (screenLeft + item.width < 0) continue
    thinkingGradientStyle(item, streamFadeGradient(Math.max(0, node.textWidth - item.right), width, thinkingEdgeFactor(node, item)))
  }
}
function removeThinkingTrack(node) {
  if (!node) return
  for (const item of node.chars) if (item && item.el && typeof item.el.remove === "function") item.el.remove()
  node.chars = []; node.display = ""; node.textWidth = 0; node.trackX = 0; node.targetX = 0
}
function pruneThinkingChars(node) {
  const limit = node.domLimit === undefined ? THINKING_DOM_LIMIT : node.domLimit
  const keep = node.domKeep === undefined ? THINKING_DOM_KEEP : node.domKeep
  if (node.chars.length <= limit) return
  const removed = node.chars.splice(0, node.chars.length - keep)
  const cutoff = node.chars.length > 0 ? node.chars[0].left : node.textWidth
  for (const item of removed) if (item && item.el && typeof item.el.remove === "function") item.el.remove()
  for (const item of node.chars) { item.left -= cutoff; item.right -= cutoff }
  node.textWidth = Math.max(0, node.textWidth - cutoff)
  node.trackX += cutoff
  node.targetX += cutoff
}
function appendThinkingBatch(parent, nodes) {
  if (!parent || nodes.length === 0) return
  const own = parent.ownerDocument
  const doc = own && typeof own.createDocumentFragment === "function" ? own : (typeof document !== "undefined" ? document : null)
  let fragment = null
  try { fragment = doc && typeof doc.createDocumentFragment === "function" ? doc.createDocumentFragment() : null } catch {}
  if (fragment && typeof fragment.appendChild === "function") {
    for (const node of nodes) fragment.appendChild(node)
    if (typeof parent.appendChild === "function") parent.appendChild(fragment); else if (typeof parent.append === "function") parent.append(fragment)
    if (fragment.nodeType === 11 || fragment.fragment === true) return
    if (Array.isArray(fragment.children) && fragment.children.length > 0 && Array.isArray(parent.children)) {
      const moved = fragment.children.splice(0, fragment.children.length), at = parent.children.indexOf(fragment)
      if (at >= 0) parent.children.splice(at, 1, ...moved)
      for (const node of moved) if (node && typeof node === "object") { if ("parentElement" in node) node.parentElement = parent; if ("parentNode" in node) node.parentNode = parent }
      return
    }
    if (fragment.children && fragment.children.length === 0) return
  }
  if (typeof parent.append === "function") { parent.append(...nodes); return }
  if (typeof parent.appendChild === "function") for (const node of nodes) parent.appendChild(node)
}
function appendThinkingChars(node, piece) {
  if (piece === "") return
  const spans = []
  for (const ch of Array.from(piece)) spans.push({ el: el("span", "tchar", ch), ch })
  appendThinkingBatch(node.track, spans.map((entry) => entry.el))
  const font = streamFontFor(node); let cursor = node.textWidth
  for (const entry of spans) {
    const width = thinkingCharWidth(entry.ch, font)
    const item = { el: entry.el, ch: entry.ch, left: cursor, width, right: cursor + width, blur: 0, opacity: 1, filter: "", opacityStyle: "", dirty: true }
    node.chars.push(item); cursor = item.right
  }
  node.textWidth = cursor; pruneThinkingChars(node)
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
function updateThinkingTransform(node, x) { setThinkingStyle(node.track, "transform", `translate3d(${x.toFixed(2)}px,0,0)`) }
function streamFadeTarget(node, width) { const tail = node.tailPx === undefined ? THINKING_TAIL_PX : node.tailPx; return node.textWidth <= width - tail ? 0 : width - tail - node.textWidth }
function updateThinkingMarquee(node, dt) {
  if (node.reduced) return
  const width = thinkingViewportWidth(node)
  const target = streamFadeTarget(node, width)
  node.targetX = target
  const tau = node.marqueeTau === undefined ? THINKING_TAU : node.marqueeTau
  const k = 1 - Math.exp(-dt / tau)
  const previous = node.trackX
  node.trackX += (target - node.trackX) * k
  if (node.trackX + node.textWidth > width - 2) node.trackX = width - 2 - node.textWidth
  if (node.trackX > 0) node.trackX = 0
  if (Math.abs(node.trackX - previous) > 0.01) { updateThinkingTransform(node, node.trackX); updateThinkingEdgeFade(node) }
}
function streamFadeNeedsFrame(fade) { return Boolean(fade) && fade.destroyed !== true && fade.reduced !== true && Math.abs(fade.targetX - fade.trackX) > 0.05 }
function createStreamFade(viewport, options = {}) {
  const track = el("div", options.trackClass ? `thinking-track ${options.trackClass}` : "thinking-track")
  if (viewport && typeof viewport.appendChild === "function") viewport.appendChild(track)
  const fade = { viewport, track, chars: [], display: "", textWidth: 0, trackX: 0, targetX: 0, lastWidth: 0, reduced: thinkingReducedMotion(), raf: 0, lastNow: null, destroyed: false, domLimit: options.limit === undefined ? 260 : options.limit, domKeep: options.keep === undefined ? 240 : options.keep, tailPx: options.tail === undefined ? THINKING_TAIL_PX : options.tail, font: options.font || undefined }
  const winOf = () => (typeof window === "undefined" ? null : window)
  const cancelFrame = () => { const win = winOf(); if (fade.raf && win && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(fade.raf); fade.raf = 0 }
  const streamFadeFrame = (stamp) => {
    if (fade.destroyed || fade.reduced) return
    const now = thinkingClock(fade, stamp)
    if (fade.lastNow === null) fade.lastNow = now
    const dt = Math.min(0.05, Math.max(0, (now - fade.lastNow) / 1000))
    fade.lastNow = now
    const width = thinkingViewportWidth(fade)
    if (width !== fade.lastWidth) { fade.lastWidth = width; updateThinkingGradient(fade) }
    updateThinkingMarquee(fade, dt)
    if (streamFadeNeedsFrame(fade)) ensureFrame()
  }
  const ensureFrame = () => {
    if (fade.destroyed || fade.reduced || fade.raf) return
    const win = winOf()
    if (!win || typeof win.requestAnimationFrame !== "function") return
    const id = win.requestAnimationFrame((stamp) => { if (fade.raf === id) fade.raf = 0; streamFadeFrame(stamp) })
    fade.raf = id
  }
  const renderReduced = (text) => { for (const item of fade.chars) if (item && item.el && typeof item.el.remove === "function") item.el.remove(); fade.chars = []; fade.display = text; fade.textWidth = 0; fade.trackX = 0; fade.targetX = 0; fade.track.textContent = text }
  return {
    node: fade,
    setText(text) {
      if (fade.destroyed) return
      const normalized = thinkingDisplayText(text)
      if (fade.reduced) { renderReduced(normalized); return }
      streamFontFor(fade); applyThinkingChars(fade, normalized)
      updateThinkingGradient(fade)
      updateThinkingTransform(fade, fade.trackX)
      const width = thinkingViewportWidth(fade)
      fade.lastWidth = width
      fade.targetX = streamFadeTarget(fade, width)
      if (streamFadeNeedsFrame(fade)) ensureFrame()
    },
    destroy() {
      if (fade.destroyed) return
      fade.destroyed = true
      cancelFrame()
      removeThinkingTrack(fade)
      fade.track.textContent = ""
    },
  }
}
function hideThinkingBurst(node) {
  if (!node || !Array.isArray(node.dots)) return
  for (const dot of node.dots) { setThinkingStyle(dot.el, "opacity", "0"); setThinkingStyle(dot.el, "transform", "translate3d(0,0,0) scale(0.6)") }
  if (node.entrance) node.entrance.burst = node.dots.map(() => 0)
}
function updateThinkingBurst(node, t) {
  const values = []
  for (let index = 0; index < node.dots.length; index += 1) {
    const dot = node.dots[index], config = THINKING_BURST_CONFIG[index]
    const local = t - config.delay, p = clamp01(local / THINKING_BURST_DURATION)
    if (local <= 0 || p >= 1) {
      setThinkingStyle(dot.el, "opacity", "0"); setThinkingStyle(dot.el, "transform", "translate3d(0,0,0) scale(0.6)")
      values.push(0); continue
    }
    const angle = (config.ang * Math.PI) / 180, ease = easeOutCubic(p), radius = 3 + config.dist * ease
    const dx = Math.cos(angle) * radius, dy = Math.sin(angle) * radius
    const opacity = Math.min(1, p / 0.18) * (1 - p), scale = 0.55 + 0.65 * ease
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
  if (node.entrance) { node.entrance.t = THINKING_ENTER_MS / 1000; node.entrance.scale = 1; node.entrance.y = 0; node.entrance.opacity = 1; node.entrance.sparkScale = 1; node.entrance.sparkRot = 0 }
}
function updateThinkingExit(node, elapsedMs) {
  const p = clamp01(elapsedMs / THINKING_EXIT_MS)
  const eased = easeInOutSine(p)
  const opacity = 1 - smoothStep(p)
  const toggle = smoothStep(clamp01((p - 0.6) / 0.4))
  const scale = 1 - 0.015 * eased
  const coast = -THINKING_COAST_PX * eased
  setThinkingStyle(node.liveEl, "opacity", opacity.toFixed(3))
  setThinkingStyle(node.liveEl, "transform", `translate3d(0,0,0) scale(${scale.toFixed(4)})`)
  setThinkingStyle(node.track, "transform", `translate3d(${(node.exitStartX + coast).toFixed(2)}px,0,0)`)
  setThinkingStyle(node.toggle, "opacity", toggle.toFixed(3))
  hideThinkingBurst(node)
  node.exit = {
    p: Math.round(p * 1000) / 1000, blur: 0, opacity: Math.round(opacity * 1000) / 1000,
    scale: Math.round(scale * 10000) / 10000, y: 0, coast: Math.round(coast * 100) / 100,
    sparkOpacity: Math.round(opacity * 1000) / 1000, labelOpacity: Math.round(opacity * 1000) / 1000,
    toggleOpacity: Math.round(toggle * 1000) / 1000,
  }
}
function stopThinkingTimers(node) {
  if (!node) return
  const win = typeof window === "undefined" ? null : window
  if (win && typeof win.clearTimeout === "function" && node.exitTimer) win.clearTimeout(node.exitTimer)
  node.exitTimer = 0
}
function cancelThinkingFrame(node) {
  if (!node) return
  const win = typeof window === "undefined" ? null : window
  if (node.raf && win && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(node.raf)
  node.raf = 0
}
function finishThinkingExit(node) {
  if (!node || node.discarded) return
  completeThinkingNode(node, applyThinkingDisplay)
  stopThinkingTimers(node)
  cancelThinkingFrame(node)
  setThinkingHidden(node.liveEl, true)
  setThinkingHidden(node.toggle, false)
  dropThinkingStyle(node.liveEl, ["transform", "opacity"])
  dropThinkingStyle(node.track, ["transform"])
  dropThinkingStyle(node.spark, ["transform", "opacity"])
  dropThinkingStyle(node.label, ["opacity"])
  setThinkingStyle(node.toggle, "opacity", "1")
  hideThinkingBurst(node)
  node.exit = { p: 1, blur: 0, opacity: 0, scale: 0.985, y: 0, coast: -THINKING_COAST_PX, sparkOpacity: 0, labelOpacity: 0, toggleOpacity: 1 }
  setThinkingPhase(node, "settled")
}
function beginThinkingExit(node) {
  if (!node || node.discarded) return
  if (node.phase !== "thinking") return
  node.live = false
  if (node.reduced) { finishThinkingExit(node); return }
  flushThinkingNode(node)
  const win = typeof window === "undefined" ? null : window
  setThinkingPhase(node, "exiting")
  setThinkingHidden(node.toggle, false)
  setThinkingStyle(node.toggle, "opacity", "0")
  node.exitStartX = node.trackX
  node.exitStart = thinkingClock(node)
  node.entranceDone = true
  updateThinkingExit(node, 0)
  ensureThinkingLoop(node)
  if (win && typeof win.setTimeout === "function") {
    node.exitTimer = win.setTimeout(() => {
      node.exitTimer = 0
      if (node.phase !== "exiting") return
      finishThinkingExit(node)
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
  node.exit = { p: 0, blur: 0, opacity: 1, scale: 1, y: 0, coast: 0, sparkOpacity: 1, labelOpacity: 1, toggleOpacity: 0 }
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
  if (node.phase === "exiting") return true
  if (node.phase !== "thinking") return false
  if (pendingThinkingReveal(node)) return true
  if (!node.entranceDone) return true
  return Math.abs(node.targetX - node.trackX) > 0.05
}
function thinkingFrame(node, stamp) {
  if (!node || node.discarded) return
  const now = thinkingClock(node, stamp)
  if (node.phase === "thinking") {
    if (!node.reduced) stepThinkingNode(node, now, applyThinkingDisplay)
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
    if (!node.reduced) stepThinkingNode(node, now, applyThinkingDisplay)
    if (node.exitStart === null) node.exitStart = now
    const elapsed = Math.max(0, now - node.exitStart)
    updateThinkingExit(node, elapsed)
    if (elapsed >= THINKING_EXIT_MS) finishThinkingExit(node)
  }
  if (thinkingNeedsFrame(node)) ensureThinkingLoop(node)
}
function applyThinkingDisplay(node, normalized) {
  if (!node || !Array.isArray(node.chars)) return
  applyThinkingChars(node, normalized)
  updateThinkingGradient(node)
}
function applyThinkingText(node, text, animate) {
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
  const pending = revealThinkingNode(node, normalized, animate === true, thinkingClock(node), applyThinkingDisplay)
  if (pending || (node.phase === "thinking" && node.live)) ensureThinkingLoop(node)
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
  const label = el("span", "thinking-label", thinkingLabelLive)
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
    exitStartX: 0, exitTimer: 0,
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
  time.textContent = timeLabel(new Date(typeof syncedNow === "function" ? syncedNow() : Date.now()))
  const body = el("div", "row-body")
  const parts = thinkingBlock("", thinkingLabelSettled, true)
  const liveParts = createThinkingLive()
  parts.block.insertBefore(liveParts.live, parts.toggle)
  body.appendChild(parts.block)
  row.append(body)
  const node = {
    ...parts, row, label: liveParts.label, foldLabel: parts.label, liveEl: liveParts.live, marker: liveParts.marker,
    spark: liveParts.spark, dots: liveParts.dots, viewport: liveParts.viewport, track: liveParts.track,
    staticLine: liveParts.staticLine, live: true, reduced: thinkingReducedMotion(), phase: "thinking", discarded: false,
    entranceDone: false, lastNow: null, raf: 0, exitTimer: 0, exitStartX: 0,
    entrance: { t: 0, scale: 0.84, y: 5, opacity: 0, sparkScale: 0.001, sparkRot: -28, burst: [] },
    exit: { p: 0, blur: 0, opacity: 1, scale: 1, y: 0, coast: 0, sparkOpacity: 1, labelOpacity: 1, toggleOpacity: 0 },
  }
  placeQuoteClock(row, time, {
    role: "thinking",
    getText: () => node.text.textContent || state.turn?.thinking || tr("run.thinking"),
    getSeq: () => {
      const raw = row.dataset && row.dataset.seq !== undefined ? String(row.dataset.seq) : ""
      if (raw !== "" && Number.isFinite(Number(raw))) return Math.trunc(Number(raw))
      const inner = Number(row.__timelineSeq)
      return Number.isFinite(inner) ? Math.trunc(inner) : null
    },
  })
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
function thinkingKeyOf(turn) {
  if (!turn || turn.running !== true) return ""
  const started = typeof turn.startedAt === "string" ? turn.startedAt : ""
  const request = typeof turn.requestStartedAt === "string" ? turn.requestStartedAt : ""
  const step = typeof turn.step === "number" && Number.isFinite(turn.step) ? String(Math.trunc(turn.step)) : ""
  if (started === "" && request === "" && step === "") return ""
  if (request === "" && step === "") return started
  return `${started}|${request}|${step}`
}
function thinkingKeyStart(key) {
  const parts = String(key ?? "").split("|")
  for (const candidate of [parts[1] ?? "", parts[0] ?? ""]) {
    const ms = Date.parse(candidate)
    if (Number.isFinite(ms)) return ms
  }
  return null
}
function thinkingEntryKey(entry) {
  if (entry && typeof entry.turnKey === "string") return entry.turnKey
  if (entry && entry.node && typeof entry.node.turnKey === "string") return entry.node.turnKey
  return ""
}
function thinkingKeyMatches(entry, key) {
  if (key === "") return false
  const stored = thinkingEntryKey(entry)
  if (stored === key) return true
  if (stored === "") return false
  const left = key.split("|")
  const right = stored.split("|")
  if (left[0] !== right[0]) return false
  if (left.length === 1 || right.length === 1) return true
  return (left[1] ?? "") === (right[1] ?? "") && (left[2] ?? "") === (right[2] ?? "")
}
function thinkingTurnTime(entry) {
  return thinkingKeyStart(thinkingEntryKey(entry))
}
function rememberSettledThinking(node, text, event) {
  if (!node || !node.text || typeof text !== "string" || text.trim() === "") return
  const ledger = pruneLiveThinking()
  const key = thinkingKeyOf(state.turn)
  const start = thinkingKeyStart(key)
  const at = event && event.ts !== undefined ? Date.parse(String(event.ts)) : Number.NaN
  const turnKey = key !== "" && (start === null || !Number.isFinite(at) || at >= start) ? key : ""
  ledger.push({ node, turnKey, claimed: true, committed: true })
  if (ledger.length > 16) ledger.splice(0, ledger.length - 16)
  state.thinkingBlocks = ledger
}
function findThinkingEntry(text, key) {
  if (key === "") return null
  const entries = pruneLiveThinking()
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (!entry || !entry.node) continue
    if (!thinkingKeyMatches(entry, key)) continue
    if (!relatedThinking(liveThinkingText(entry.node), text)) continue
    return entry
  }
  return null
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
  applyThinkingText(node, text, node.live === true && node.phase === "thinking")
  if (state.thinkingEl === node && state.turn && typeof state.turn === "object" && state.turn.running === true) {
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
function dropThinkingNode(node) {
  if (!node) return
  node.discarded = true; stopThinkingTimers(node); cancelThinkingFrame(node)
  if (node.row) { orderDropNode(state, node.row); if (typeof node.row.remove === "function") node.row.remove() }
  if (state.thinkingEl === node) state.thinkingEl = null
  if (Array.isArray(state.thinkingBlocks)) state.thinkingBlocks = state.thinkingBlocks.filter((entry) => !entry || entry.node !== node)
}
function discardThinking() {
  dropThinkingNode(state.thinkingEl)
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
  if (typeof state.errors === "number" && state.errors >= 2) return false
  if (state.turnStalled === true) return false
  if (!turn || typeof turn.phase !== "string" || turn.phase === "") return true
  return turn.phase === "thinking"
}
function syncThinking() {
  const text = thinkingText()
  const turn = state.turn
  const running = Boolean(turn && turn.running === true)
  const key = thinkingKeyOf(turn)
  if (state.thinkingEl && (state.thinkingEl.turnKey !== key || text === "" || !running)) settleThinking()
  if (text === "" || !running) return
  let fresh = false
  if (!state.thinkingEl) {
    const known = findThinkingEntry(text, key)
    if (known) {
      if (known.claimed === true) return
      state.thinkingEl = known.node
      state.thinkingEl.turnKey = key
    } else {
      state.thinkingEl = buildThinking()
      state.thinkingEl.turnKey = key
      orderLiveNext(state, state.thinkingEl.row, "thinking", "thinking")
      invalidatePillAnchor()
      fresh = true
    }
  }
  const node = state.thinkingEl
  const grew = node.text.textContent !== text
  const live = thinkingLivePhase(turn) && streamingText() === ""
  const follow = grew && nearTimelineBottom()
  node.live = live
  if (node.row.parentNode !== els.rows) { if (!node.row.__timelineKey) orderLiveNext(state, node.row, "thinking", "thinking"); orderPlaceRow(state, els.rows, node.row) }
  if (grew) applyThinkingText(node, text, live)
  if (live) resumeThinkingLive(node)
  else beginThinkingExit(node)
  if (fresh) rememberLiveThinking(node, key)
  if (fresh) proseArrive([node.block])
  if (follow) scheduleStickToBottom()
}
export { THINKING_LABEL_LIVE, THINKING_LABEL_SETTLED, THINKING_ENTER_MS, THINKING_EXIT_MS, THINKING_EDGE_FADE_PX, THINKING_DOM_LIMIT, THINKING_DOM_KEEP, streamFadeGradient, createStreamFade, thinkingBlock, buildThinking, setThinkingOpen, thinkingOpen, settleThinking, claimLiveThinking, dropThinkingNode, updateLiveThinkingText, rememberSettledThinking, discardThinking, thinkingText, streamingText, syncThinking }
export function wireThinking(deps) {
  ({ invalidatePillAnchor, scheduleStickToBottom, onRowToggle } = deps)
}
