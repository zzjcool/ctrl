const THINKING_REVEAL_RATE_WINDOW_MS = 700
const THINKING_REVEAL_RATE_ALPHA = 0.3
const THINKING_REVEAL_MIN_RATE = 8
const THINKING_REVEAL_MAX_DT_MS = 100
const THINKING_REVEAL_FLUSH_DRAIN_MS = 75
const THINKING_REVEAL_FRAME_MS = 1000 / 60

function createThinkingReveal() {
  return { text: "", shown: 0, carry: 0, rate: Number.NaN, arrivals: [], flushLeft: 0, last: Number.NaN }
}

function resetThinkingReveal(reveal) {
  reveal.text = ""
  reveal.shown = 0
  reveal.carry = 0
  reveal.rate = Number.NaN
  reveal.arrivals = []
  reveal.flushLeft = 0
  reveal.last = Number.NaN
}

function thinkingPrefix(text, shown) {
  const source = typeof text === "string" ? text : ""
  const wanted = Number(shown)
  let end = Number.isFinite(wanted) ? Math.min(Math.max(Math.trunc(wanted), 0), source.length) : 0
  if (end > 0 && end < source.length) {
    const unit = source.charCodeAt(end - 1)
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 1
  }
  return source.slice(0, end)
}

function thinkingWindowRate(arrivals, at, chars) {
  if (Number.isFinite(chars) && chars > 0) arrivals.push({ at, chars })
  while (arrivals.length > 0 && at - arrivals[0].at >= THINKING_REVEAL_RATE_WINDOW_MS) arrivals.shift()
  let total = 0
  for (const entry of arrivals) total += entry.chars
  return total / (THINKING_REVEAL_RATE_WINDOW_MS / 1000)
}

function thinkingBlendRate(previous, instant) {
  if (!Number.isFinite(previous)) return instant
  return previous + THINKING_REVEAL_RATE_ALPHA * (instant - previous)
}

function thinkingRate(rate, queue) {
  const drain = Math.max(0, queue) / (THINKING_REVEAL_RATE_WINDOW_MS / 1000)
  const value = Math.max(rate, drain)
  if (!Number.isFinite(value)) return THINKING_REVEAL_MIN_RATE
  return Math.max(THINKING_REVEAL_MIN_RATE, value)
}

function feedThinkingReveal(reveal, text, at) {
  if (text === reveal.text) return
  if (reveal.text !== "" && !text.startsWith(reveal.text)) resetThinkingReveal(reveal)
  const fresh = Math.max(0, text.length - reveal.text.length)
  reveal.text = text
  if (reveal.shown > text.length) reveal.shown = text.length
  if (fresh > 0) reveal.rate = thinkingBlendRate(reveal.rate, thinkingWindowRate(reveal.arrivals, at, fresh))
}

function showAllThinkingReveal(reveal, text) {
  const target = typeof text === "string" ? text : reveal.text
  reveal.text = target
  reveal.shown = target.length
  reveal.carry = 0
  reveal.rate = Number.NaN
  reveal.arrivals = []
  reveal.flushLeft = 0
  reveal.last = Number.NaN
}

function flushThinkingReveal(reveal) {
  reveal.flushLeft = THINKING_REVEAL_FLUSH_DRAIN_MS
  if (reveal.shown >= reveal.text.length) reveal.flushLeft = 0
}

function stepThinkingReveal(reveal, at) {
  const target = reveal.text.length
  if (!(reveal.shown < target)) {
    reveal.shown = Math.min(reveal.shown, target)
    reveal.carry = 0
    reveal.flushLeft = 0
    reveal.last = at
    return thinkingPrefix(reveal.text, reveal.shown)
  }
  let dt = THINKING_REVEAL_FRAME_MS
  if (Number.isFinite(reveal.last) && at > reveal.last) dt = at - reveal.last
  reveal.last = at
  dt = Math.min(Math.max(dt, 0), THINKING_REVEAL_MAX_DT_MS)
  let rate = thinkingRate(reveal.rate, target - reveal.shown)
  if (reveal.flushLeft > 0) {
    reveal.flushLeft = Math.max(0, reveal.flushLeft - dt)
    if (reveal.flushLeft <= 0) {
      reveal.shown = target
      reveal.carry = 0
      return thinkingPrefix(reveal.text, reveal.shown)
    }
    rate = Math.max(rate, (target - reveal.shown) / (reveal.flushLeft / 1000))
  }
  reveal.carry += (rate * dt) / 1000
  const chars = Math.floor(reveal.carry)
  if (chars > 0) {
    reveal.carry -= chars
    reveal.shown = Math.min(target, reveal.shown + chars)
  }
  return thinkingPrefix(reveal.text, reveal.shown)
}

function revealFor(node) {
  if (!node) return null
  if (!node.reveal || typeof node.reveal !== "object") node.reveal = createThinkingReveal()
  return node.reveal
}

function revealThinkingNode(node, text, animate, at, apply) {
  const reveal = revealFor(node)
  if (!reveal) return false
  if (!animate) {
    showAllThinkingReveal(reveal, text)
    apply(node, reveal.text)
    return false
  }
  feedThinkingReveal(reveal, text, at)
  return reveal.shown < reveal.text.length
}

function stepThinkingNode(node, at, apply) {
  if (!node || node.reduced) return false
  const reveal = revealFor(node)
  if (!reveal) return false
  const prefix = stepThinkingReveal(reveal, at)
  if (prefix !== node.display) apply(node, prefix)
  return reveal.shown < reveal.text.length
}

function flushThinkingNode(node) {
  if (!node || node.reduced) return false
  const reveal = revealFor(node)
  if (!reveal) return false
  flushThinkingReveal(reveal)
  return reveal.shown < reveal.text.length
}

function completeThinkingNode(node, apply) {
  if (!node) return
  const reveal = node.reveal
  if (!reveal || typeof reveal !== "object" || reveal.text === "") return
  const target = reveal.text
  showAllThinkingReveal(reveal, target)
  if (node.display !== target) apply(node, target)
}

function pendingThinkingReveal(node) {
  return Boolean(node && node.reveal && node.reveal.shown < node.reveal.text.length)
}

export { THINKING_REVEAL_RATE_WINDOW_MS, THINKING_REVEAL_RATE_ALPHA, THINKING_REVEAL_MIN_RATE, THINKING_REVEAL_FLUSH_DRAIN_MS, createThinkingReveal, thinkingPrefix, thinkingWindowRate, thinkingBlendRate, thinkingRate, feedThinkingReveal, showAllThinkingReveal, flushThinkingReveal, stepThinkingReveal, revealThinkingNode, stepThinkingNode, flushThinkingNode, completeThinkingNode, pendingThinkingReveal }
