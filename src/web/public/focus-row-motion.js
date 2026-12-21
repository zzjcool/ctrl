import { cancelFocusFlight } from "./focus-flip.js"

const EXIT_DISTANCE = -4

const ENTER_DISTANCE = 4

const ENTER_SCALE = 0.985

const MOTION_BLUR = 2

const FALLBACK_FAST = 120

const FALLBACK_BASE = 220

const FALLBACK_EASE = "cubic-bezier(0.2, 0.7, 0.3, 1)"

const STAGGER_MS = 40

const STAGGER_LIMIT = 4

const pending = new WeakMap()

const owners = new WeakMap()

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

function rectOf(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return null
  try {
    const box = node.getBoundingClientRect()
    const left = Number(box.left)
    const top = Number(box.top)
    const width = Number(box.width)
    const height = Number(box.height)
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) return null
    return { left, top, width, height }
  } catch {
    return null
  }
}

function activeInside(node) {
  if (typeof document === "undefined" || !document || !document.activeElement) return false
  const active = document.activeElement
  if (active === node) return true
  if (node && typeof node.contains === "function") {
    try {
      if (node.contains(active) === true) return true
    } catch {}
  }
  return false
}

function animateNode(node, frames, options) {
  if (!node || typeof node.animate !== "function") return null
  try {
    return node.animate(frames, options)
  } catch {
    return null
  }
}

function markExiting(node) {
  if (!node || typeof node !== "object") return
  if (node.dataset) node.dataset.exiting = "1"
  if (typeof node.setAttribute === "function") node.setAttribute("aria-hidden", "true")
  if (node.style && typeof node.style === "object") node.style.pointerEvents = "none"
}

function clearExiting(node) {
  if (!node || typeof node !== "object") return
  if (node.dataset) delete node.dataset.exiting
  if (typeof node.removeAttribute === "function") node.removeAttribute("aria-hidden")
  if (node.style && typeof node.style === "object") node.style.pointerEvents = ""
}

function cancelAnimation(node, state) {
  const animation = state.animations.get(node)
  state.animations.delete(node)
  if (animation && typeof animation.cancel === "function") {
    try {
      animation.cancel()
    } catch {}
  }
}

function schedule(state, ms) {
  clearTimer(state)
  const host = typeof window !== "undefined" && window && typeof window.setTimeout === "function" ? window : null
  state.host = host
  if (host) state.timer = host.setTimeout(() => finishExit(state), ms)
  else state.timer = setTimeout(() => finishExit(state), ms)
}

function clearTimer(state) {
  if (!state || !state.timer) return
  const host = state.host
  if (host && typeof host.clearTimeout === "function") host.clearTimeout(state.timer)
  else clearTimeout(state.timer)
  state.timer = 0
}

function startExitAnimation(node, state) {
  cancelFocusFlight(node)
  markExiting(node)
  state.removed.add(node)
  owners.set(node, state)
  const animation = animateNode(
    node,
    [
      { opacity: "1", transform: "translateY(0px)", filter: "blur(0px)" },
      { opacity: "0", transform: `translateY(${EXIT_DISTANCE}px)`, filter: `blur(${MOTION_BLUR}px)` },
    ],
    { duration: state.exitMs, easing: state.ease, fill: "forwards" },
  )
  if (animation) state.animations.set(node, animation)
}

function eligibleRemoved(node) {
  if (!node || typeof node !== "object" || typeof node.animate !== "function") return false
  if (node.hidden === true) return false
  const className = typeof node.className === "string" ? node.className : ""
  if (className.includes("is-skeleton") || className.includes("focus-card-skeleton")) return false
  const dataset = node.dataset
  if (!dataset) return false
  const key = String(dataset.focusId || dataset.id || "").trim()
  return key !== ""
}

function measureRemaining(list) {
  const before = new Map()
  const existing = new Set()
  const children = Array.from(list.children ?? [])
  for (const child of children) {
    if (!child || typeof child !== "object") continue
    if (child.dataset && child.dataset.exiting === "1") continue
    existing.add(child)
    const rect = rectOf(child)
    if (rect && rect.width > 0 && rect.height > 0) before.set(child, rect)
  }
  return { before, existing }
}

function animateEnter(node, delay, baseMs, ease) {
  if (!node || typeof node.animate !== "function") return
  if (node.dataset && node.dataset.exiting === "1") return
  const className = typeof node.className === "string" ? node.className : ""
  if (className.includes("is-skeleton") || className.includes("focus-card-skeleton")) return
  animateNode(
    node,
    [
      { opacity: "0", transform: `translateY(${ENTER_DISTANCE}px) scale(${ENTER_SCALE})`, filter: `blur(${MOTION_BLUR}px)` },
      { opacity: "1", transform: "none", filter: "blur(0px)" },
    ],
    { duration: baseMs, easing: ease, delay, fill: "backwards" },
  )
}

function animateSettled(list, before, existing) {
  if (!list || list.hidden === true) return
  const baseMs = tokenMs(list, "--motion-base", FALLBACK_BASE)
  const ease = tokenEase(list)
  let entered = 0
  for (const child of Array.from(list.children ?? [])) {
    if (!child || typeof child !== "object") continue
    if (child.dataset && child.dataset.exiting === "1") continue
    if (before.has(child)) {
      const old = before.get(child)
      const next = rectOf(child)
      if (!old || !next || !(next.width > 0) || !(next.height > 0)) continue
      if (activeInside(child)) continue
      const dx = old.left - next.left
      const dy = old.top - next.top
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
      animateNode(
        child,
        [{ transform: `translate(${Math.round(dx)}px, ${Math.round(dy)}px)` }, { transform: "none" }],
        { duration: baseMs, easing: ease, fill: "backwards" },
      )
      continue
    }
    if (existing.has(child)) continue
    const delay = entered < STAGGER_LIMIT ? entered * STAGGER_MS : 0
    entered += 1
    animateEnter(child, delay, baseMs, ease)
  }
}

function finishExit(state) {
  if (!state || state.finished) return
  state.finished = true
  clearTimer(state)
  if (pending.get(state.list) === state) pending.delete(state.list)
  const removed = Array.from(state.removed)
  for (const node of removed) {
    cancelAnimation(node, state)
    owners.delete(node)
  }
  const { before, existing } = measureRemaining(state.list)
  try {
    state.sync(state.list, state.nodes, { ...(state.options || {}), skipExit: true })
  } finally {
    for (const node of removed) clearExiting(node)
  }
  animateSettled(state.list, before, existing)
}

export function startFocusRowExit(list, removed, resolved, nodes, options, sync) {
  if (!list || !Array.isArray(removed) || typeof sync !== "function") return false
  if (isReduced()) return false
  const candidates = removed.filter(eligibleRemoved)
  let state = pending.get(list)
  if (state) {
    state.nodes = nodes
    state.options = options
    state.resolved = resolved
    state.sync = sync
    for (const node of Array.from(state.removed)) {
      if (resolved.includes(node) || !Array.from(list.children ?? []).includes(node)) {
        cancelAnimation(node, state)
        state.removed.delete(node)
        owners.delete(node)
        clearExiting(node)
      }
    }
    let added = 0
    for (const node of candidates) {
      if (state.removed.has(node) || owners.has(node)) continue
      startExitAnimation(node, state)
      added += 1
    }
    if (state.removed.size === 0) {
      clearTimer(state)
      state.finished = true
      if (pending.get(list) === state) pending.delete(list)
      return false
    }
    if (added > 0) schedule(state, state.exitMs)
    return true
  }
  if (candidates.length === 0) return false
  state = {
    list,
    removed: new Set(),
    animations: new Map(),
    nodes,
    options,
    resolved,
    sync,
    exitMs: tokenMs(list, "--motion-fast", FALLBACK_FAST),
    ease: tokenEase(list),
    timer: 0,
    host: null,
    finished: false,
  }
  pending.set(list, state)
  for (const node of candidates) startExitAnimation(node, state)
  schedule(state, state.exitMs)
  return true
}

export function cancelFocusRowExit(node) {
  const state = owners.get(node)
  if (!state) {
    if (node && node.dataset && node.dataset.exiting === "1") clearExiting(node)
    return false
  }
  cancelAnimation(node, state)
  state.removed.delete(node)
  owners.delete(node)
  clearExiting(node)
  if (state.finished) return true
  if (state.removed.size === 0) {
    clearTimer(state)
    state.finished = true
    if (pending.get(state.list) === state) pending.delete(state.list)
    if (state.list && typeof state.sync === "function") {
      try {
        state.sync(state.list, state.nodes, { ...(state.options || {}), skipExit: true })
      } catch {}
    }
  }
  return true
}
