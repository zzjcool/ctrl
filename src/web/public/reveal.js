import { state } from "./store.js"
import { renderProse } from "./prose.js"
import { paintInkProse, resetInkProse } from "./ink-prose.js"
import { splitImageMarkers } from "./images.js"
import { imageThumb } from "./cards.js"

const REVEAL_RATE_WINDOW_MS = 700
const REVEAL_RATE_ALPHA = 0.3
const REVEAL_MIN_RATE = 8
const REVEAL_MAX_DT_MS = 100
const REVEAL_FLUSH_DRAIN_MS = 75
const REVEAL_FRAME_MS = 1000 / 60

let revealText = ""
let revealShown = 0
let revealDrawn = -1
let revealPainted = ""
let revealVisibleMax = 0
let revealRaf = 0
let revealRow = null
let revealCarry = 0
let revealRateEma = Number.NaN
let revealArrivals = []
let revealFlushLeft = 0
let revealLastStamp = Number.NaN
let revealBootOpen = true
let revealStaticPaint = false

function revealSealBoot() {
  revealBootOpen = false
}

function revealReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function revealVisible() {
  if (typeof document === "undefined") return false
  const visibility = document.visibilityState
  return visibility === undefined || visibility === "visible"
}

function safeRevealPrefix(text, shown) {
  const source = typeof text === "string" ? text : String(text ?? "")
  const wanted = Number(shown)
  let end = Number.isFinite(wanted) ? Math.min(Math.max(Math.trunc(wanted), 0), source.length) : 0
  if (end > 0 && end < source.length) {
    const unit = source.charCodeAt(end - 1)
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 1
  }
  return source.slice(0, end)
}

function revealPrefix() {
  if (revealShown >= revealText.length) return revealText
  return safeRevealPrefix(revealText, revealShown)
}

function revealImages(node, files) {
  const key = files.join("\n")
  let strip = node.imageStrip
  if (strip === undefined && key === "") return
  if (strip === undefined) {
    strip = document.createElement("div")
    strip.className = "user-images"
    node.imageStrip = strip
    node.imageKey = ""
  }
  if (node.imageKey === key) return
  node.imageKey = key
  strip.replaceChildren(...files.map((file) => imageThumb(file)))
  if (key === "") {
    strip.remove()
    return
  }
  if (strip.parentElement !== node.row) node.row.appendChild(strip)
}

function revealProse(node, source, options) {
  const reduced = Boolean(options && options.reduced === true)
  if (!reduced && typeof paintInkProse === "function" && paintInkProse(node.body, source, options) === true) return
  if (typeof resetInkProse === "function") resetInkProse(node.body)
  if (!source.includes("[image:") && !source.includes("[file:")) {
    renderProse(node.body, source)
    if (node.imageStrip !== undefined) revealImages(node, [])
    return
  }
  const parsed = splitImageMarkers(source)
  renderProse(node.body, parsed.text)
  revealImages(node, parsed.images)
}

function revealPaint() {
  const node = state.partialEl
  if (!node) return
  const at = Math.min(Math.floor(revealShown), revealText.length)
  const source = revealPrefix()
  if (source.length < revealVisibleMax) {
    console.warn(
      `partial reveal went backwards: ${source.length} characters after ${revealVisibleMax}`,
    )
  }
  if (source.length > revealVisibleMax) revealVisibleMax = source.length
  if (at === revealDrawn && source === revealPainted) return
  revealDrawn = at
  revealPainted = source
  revealProse(node, source, {
    animate: !revealStaticPaint,
    final: at >= revealText.length,
    reduced: revealReducedMotion(),
  })
}

function revealStop() {
  if (!revealRaf) return
  window.cancelAnimationFrame(revealRaf)
  revealRaf = 0
}

function revealSchedule() {
  revealStop()
  revealRaf = window.requestAnimationFrame(revealFrame)
}

function revealReset() {
  revealStop()
  if (typeof resetInkProse === "function" && revealRow && revealRow.body) resetInkProse(revealRow.body)
  revealStaticPaint = false
  revealText = ""
  revealShown = 0
  revealDrawn = -1
  revealPainted = ""
  revealVisibleMax = 0
  revealRow = null
  revealCarry = 0
  revealRateEma = Number.NaN
  revealArrivals = []
  revealFlushLeft = 0
  revealLastStamp = Number.NaN
}

function revealShowAll() {
  revealStop()
  revealCarry = 0
  revealFlushLeft = 0
  if (!revealText) return
  revealShown = revealText.length
  revealStaticPaint = true
  try {
    revealPaint()
  } finally {
    revealStaticPaint = false
  }
}

function revealWindowRate(arrivals, at, chars) {
  if (Number.isFinite(chars) && chars > 0) arrivals.push({ at, chars })
  while (arrivals.length > 0 && at - arrivals[0].at >= REVEAL_RATE_WINDOW_MS) arrivals.shift()
  let total = 0
  for (const entry of arrivals) total += entry.chars
  return total / (REVEAL_RATE_WINDOW_MS / 1000)
}

function revealBlendRate(previous, instant) {
  if (!Number.isFinite(previous)) return instant
  return previous + REVEAL_RATE_ALPHA * (instant - previous)
}

function revealRate(queue) {
  const drain = Math.max(0, queue) / (REVEAL_RATE_WINDOW_MS / 1000)
  const rate = Math.max(revealRateEma, drain)
  if (!Number.isFinite(rate)) return REVEAL_MIN_RATE
  return Math.max(REVEAL_MIN_RATE, rate)
}

function revealFlush() {
  revealFlushLeft = REVEAL_FLUSH_DRAIN_MS
  if (!revealText || revealShown >= revealText.length) {
    revealShowAll()
    return
  }
  if (!revealVisible() || revealReducedMotion()) {
    revealShowAll()
    return
  }
  revealSchedule()
}

function revealStep(dtMs) {
  const target = revealText.length
  if (!(revealShown < target)) {
    revealShown = target
    revealCarry = 0
    revealFlushLeft = 0
    return false
  }
  const dt = Number.isFinite(dtMs) ? Math.min(Math.max(dtMs, 0), REVEAL_MAX_DT_MS) : REVEAL_FRAME_MS
  let rate = revealRate(target - revealShown)
  if (revealFlushLeft > 0) {
    revealFlushLeft = Math.max(0, revealFlushLeft - dt)
    if (revealFlushLeft <= 0) {
      revealShown = target
      revealCarry = 0
      return false
    }
    rate = Math.max(rate, (target - revealShown) / (revealFlushLeft / 1000))
  }
  revealCarry += (rate * dt) / 1000
  const chars = Math.floor(revealCarry)
  if (chars > 0) {
    revealCarry -= chars
    revealShown = Math.min(target, revealShown + chars)
  }
  return revealShown < target
}

function revealFrame(stamp) {
  revealRaf = 0
  if (revealRow !== state.partialEl || !revealVisible()) return
  let dt = REVEAL_FRAME_MS
  if (Number.isFinite(stamp)) {
    if (Number.isFinite(revealLastStamp) && stamp > revealLastStamp) dt = stamp - revealLastStamp
    revealLastStamp = stamp
  }
  const more = revealStep(dt)
  revealPaint()
  if (more) revealSchedule()
}

function revealResume() {
  if (!revealText || revealRow !== state.partialEl) return
  if (!revealVisible() || revealReducedMotion()) {
    revealShowAll()
    return
  }
  if (revealShown >= revealText.length) return
  revealSchedule()
}

function revealPush(text, at) {
  const next = typeof text === "string" ? text : String(text ?? "")
  const when = Number.isFinite(at) ? at : Date.now()
  let seeded = 0
  if (state.partialEl !== revealRow) {
    revealStop()
    revealRow = state.partialEl
    revealShown = 0
    revealDrawn = -1
    revealPainted = ""
    revealVisibleMax = 0
    revealCarry = 0
    revealRateEma = Number.NaN
    revealArrivals = []
    revealFlushLeft = 0
    revealLastStamp = Number.NaN
    if (revealBootOpen) {
      seeded = next.length
      revealShown = next.length
    }
  }
  const shrank = next.length < revealText.length
  const fresh = Math.max(0, next.length - revealText.length - seeded)
  revealText = next
  if (!Number.isFinite(revealShown) || revealShown < 0) revealShown = 0
  if (revealShown > next.length) revealShown = next.length
  if (shrank) revealVisibleMax = 0
  if (fresh > 0) revealRateEma = revealBlendRate(revealRateEma, revealWindowRate(revealArrivals, when, fresh))
  if (revealReducedMotion() || shrank || revealShown >= next.length) {
    revealShowAll()
    return
  }
  if (!revealVisible()) return
  revealSchedule()
}

export { REVEAL_RATE_WINDOW_MS, revealText, revealShown, revealDrawn, revealVisibleMax, revealRaf, revealRow, revealCarry, revealRateEma, revealArrivals, revealFlushLeft, revealSealBoot, revealReducedMotion, safeRevealPrefix, revealPaint, revealStop, revealReset, revealShowAll, revealWindowRate, revealBlendRate, revealRate, revealFlush, revealStep, revealFrame, revealResume, revealPush }
