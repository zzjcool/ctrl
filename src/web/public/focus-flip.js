const FLIP_LISTS = ["focusWait", "focusRun", "focusQueued", "focusReview", "focusList", "focusUnreadList", "focusDoneList"]

const FLIP_FALLBACK_MS = 220

const FLIP_FALLBACK_EASE = "cubic-bezier(0.2, 0.7, 0.3, 1)"

const flights = new WeakMap()

const active = new Set()

const seen = new Set()

export function isFocusFlipReduced() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function flipKey(node) {
  const dataset = node && typeof node === "object" ? node.dataset : null
  if (!dataset) return ""
  const focusId = dataset.focusId === undefined || dataset.focusId === null ? "" : String(dataset.focusId)
  if (focusId !== "") return focusId
  return dataset.id === undefined || dataset.id === null ? "" : String(dataset.id)
}

function rectOf(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return null
  let box = null
  try {
    box = node.getBoundingClientRect()
  } catch {
    return null
  }
  if (!box || typeof box !== "object") return null
  const left = Number(box.left)
  const top = Number(box.top)
  const width = Number(box.width)
  const height = Number(box.height)
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) return null
  return { left, top, width, height }
}

function styleToken(node, name) {
  let style = null
  try {
    if (typeof getComputedStyle === "function") style = getComputedStyle(node)
    else if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") style = window.getComputedStyle(node)
  } catch {
    return ""
  }
  if (!style || typeof style.getPropertyValue !== "function") return ""
  const value = style.getPropertyValue(name)
  return typeof value === "string" ? value.trim() : ""
}

function flipDuration(node) {
  const raw = styleToken(node, "--motion-base")
  if (raw === "") return FLIP_FALLBACK_MS
  const value = Number.parseFloat(raw)
  if (!Number.isFinite(value)) return FLIP_FALLBACK_MS
  if (raw.endsWith("ms")) return value
  if (raw.endsWith("s")) return value * 1000
  return value
}

function flipEasing(node) {
  const raw = styleToken(node, "--ease-out")
  return raw === "" ? FLIP_FALLBACK_EASE : raw
}

function isActiveInside(node) {
  if (typeof document === "undefined" || !document || !document.activeElement) return false
  const active = document.activeElement
  if (active === node) return true
  if (typeof node.contains === "function") {
    try {
      if (node.contains(active) === true) return true
    } catch {}
  }
  let current = active
  for (let guard = 0; current && guard < 256; guard += 1) {
    if (current === node) return true
    current = current.parentElement || null
  }
  return false
}

function animateNode(node, keyframes, options) {
  if (!node || typeof node.animate !== "function") return null
  const previous = flights.get(node)
  if (previous !== undefined) {
    if (typeof previous.cancel === "function") {
      try {
        previous.cancel()
      } catch {
        return null
      }
    }
    flights.delete(node)
  }
  let animation = null
  try {
    animation = node.animate(keyframes, options)
  } catch {
    return null
  }
  if (!animation) return null
  flights.set(node, animation)
  active.add(node)
  const settled = () => {
    if (flights.get(node) === animation) {
      flights.delete(node)
      active.delete(node)
    }
  }
  if (animation.finished && typeof animation.finished.then === "function") animation.finished.then(settled, settled)
  return animation
}

function cancelFocusFlight(node) {
  if (!node) return false
  const animation = flights.get(node)
  if (animation === undefined) return false
  flights.delete(node)
  active.delete(node)
  if (typeof animation.cancel === "function") {
    try {
      animation.cancel()
    } catch {}
  }
  return true
}

function cancelFocusFlights() {
  for (const node of Array.from(active)) cancelFocusFlight(node)
}

function freezeEntry(node, box) {
  const rect = Object.freeze({ left: box.left, top: box.top, width: box.width, height: box.height })
  return Object.freeze({ node, rect, left: box.left, top: box.top, width: box.width, height: box.height })
}

export function captureFocusRects(els) {
  const before = new Map()
  seen.clear()
  if (!els || typeof els !== "object") return before
  for (const name of FLIP_LISTS) {
    const list = els[name]
    if (!list || !list.children || typeof list.children.length !== "number") continue
    for (const node of Array.from(list.children)) {
      if (!node || typeof node !== "object") continue
      const key = flipKey(node)
      if (key === "") continue
      const box = rectOf(node) || { left: 0, top: 0, width: 0, height: 0 }
      const flight = flights.get(node)
      if (flight !== undefined) {
        if (typeof flight.cancel === "function") {
          try {
            flight.cancel()
          } catch {}
        }
        flights.delete(node)
        active.delete(node)
      }
      seen.add(key)
      if (!before.has(key)) before.set(key, freezeEntry(node, box))
    }
  }
  return before
}

export function playFocusFlip(before, els) {
  if (isFocusFlipReduced()) return
  if (!els || typeof els !== "object") return
  const hasBefore = (key) => Boolean(before && typeof before.has === "function" && before.has(key))
  const oldEntries = before && typeof before.entries === "function" ? Array.from(before.entries()) : []
  for (const [key, entry] of oldEntries) {
    if (!entry || typeof entry !== "object") continue
    seen.add(String(key))
    const node = entry.node
    const rect = entry.rect && typeof entry.rect === "object" ? entry.rect : entry
    const oldLeft = Number(rect.left)
    const oldTop = Number(rect.top)
    const oldWidth = Number(rect.width)
    const oldHeight = Number(rect.height)
    if (!Number.isFinite(oldLeft) || !Number.isFinite(oldTop)) continue
    if (!(oldWidth > 0) || !(oldHeight > 0)) continue
    if (!node || typeof node !== "object" || node.isConnected === false || node.parentElement === null) continue
    if (node.dataset && node.dataset.exiting === "1") continue
    if (isActiveInside(node) || typeof node.animate !== "function") continue
    const after = rectOf(node)
    if (after === null || !(after.width > 0) || !(after.height > 0)) continue
    const dx = oldLeft - after.left
    const dy = oldTop - after.top
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
    const options = { duration: flipDuration(node), easing: flipEasing(node), fill: "backwards" }
    animateNode(node, [{ transform: `translate(${Math.round(dx)}px, ${Math.round(dy)}px)` }, { transform: "none" }], options)
  }
  let entered = 0
  for (const name of FLIP_LISTS) {
    const list = els[name]
    if (!list || list.hidden === true || !list.children || typeof list.children.length !== "number") continue
    for (const node of Array.from(list.children)) {
      if (!node || typeof node !== "object" || node.hidden === true) continue
      const key = flipKey(node)
      if (key === "" || hasBefore(key) || seen.has(key)) continue
      if (node.isConnected === false) continue
      const box = rectOf(node)
      if (box === null || !(box.width > 0) || !(box.height > 0)) continue
      seen.add(key)
      if (typeof node.animate !== "function") continue
      const delay = entered < 4 ? entered * 40 : 0
      entered += 1
      const options = { duration: flipDuration(node), easing: flipEasing(node), delay, fill: "backwards" }
      animateNode(
        node,
        [
          { opacity: "0", transform: "translateY(4px) scale(0.985)", filter: "blur(2px)" },
          { opacity: "1", transform: "none", filter: "blur(0px)" },
        ],
        options,
      )
    }
  }
}

export { cancelFocusFlight, cancelFocusFlights }
