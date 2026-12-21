const PANEL_SHIFT = 8

const PAGE_SHIFT = 6

const START_OPACITY = 0.12

const START_BLUR = 3

const FALLBACK_MS = 220

const FALLBACK_EASE = "cubic-bezier(0.2, 0.7, 0.3, 1)"

const flights = new WeakMap()

function isReduced() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function styleValue(node, name) {
  try {
    const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null
    if (style && typeof style.getPropertyValue === "function") return String(style.getPropertyValue(name) || "").trim()
  } catch {}
  return ""
}

function tokenMs(node, name, fallback) {
  const raw = styleValue(node, name)
  if (raw === "") return fallback
  const value = Number.parseFloat(raw)
  if (!Number.isFinite(value)) return fallback
  if (raw.endsWith("ms")) return value
  if (raw.endsWith("s")) return value * 1000
  return fallback
}

function tokenEase(node) {
  const raw = styleValue(node, "--ease-out")
  return raw === "" ? FALLBACK_EASE : raw
}

function cancelFlight(node) {
  if (!node) return
  const current = flights.get(node)
  if (current === undefined) return
  flights.delete(node)
  if (typeof current.cancel === "function") {
    try {
      current.cancel()
    } catch {}
  }
}

function framesFor(kind) {
  if (kind === "page-soft") {
    return [
      { opacity: "1", transform: `translateY(${PAGE_SHIFT}px)`, filter: "blur(0px)" },
      { opacity: "1", transform: "none", filter: "blur(0px)" },
    ]
  }
  const x = kind === "back" ? -PANEL_SHIFT : kind === "detail" ? PANEL_SHIFT : 0
  const y = kind === "page" ? PAGE_SHIFT : 0
  return [
    { opacity: String(START_OPACITY), transform: `translate(${x}px, ${y}px)`, filter: `blur(${START_BLUR}px)` },
    { opacity: "1", transform: "none", filter: "blur(0px)" },
  ]
}

function hasSkeleton(node) {
  if (!node || typeof node.querySelector !== "function") return false
  try {
    return Boolean(node.querySelector(".skeleton-line, .is-skeleton, .skeleton-label"))
  } catch {
    return false
  }
}

function playWorkEnter(node, kind) {
  if (!node || isReduced() || typeof node.animate !== "function") return null
  cancelFlight(node)
  let animation = null
  try {
    animation = node.animate(framesFor(kind), {
      duration: tokenMs(node, "--motion-base", FALLBACK_MS),
      easing: tokenEase(node),
      fill: "backwards",
    })
  } catch {
    return null
  }
  if (!animation) return null
  flights.set(node, animation)
  const settled = () => {
    if (flights.get(node) === animation) flights.delete(node)
  }
  if (animation.finished && typeof animation.finished.then === "function") animation.finished.then(settled, settled)
  return animation
}

export { cancelFlight as cancelWorkFlight, hasSkeleton as hasWorkSkeleton, playWorkEnter, isReduced as isWorkMotionReduced }
