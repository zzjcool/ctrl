export const COMPOSER_SHAPE_MOTION = "var(--motion-base) ease"

export const COMPOSER_SHAPE_FALLBACK_MS = 200

export const COMPOSER_DESKTOP_QUERY = "(min-width: 901px)"

export function composerExpanded(input, dragging) {
  if (dragging === true) return true
  return typeof input.value === "string" && input.value !== ""
}

export function createComposerShape(deps) {
  const timers = deps.timers ?? defaultTimers()
  let expanded = null
  let pending = 0
  const nodes = () => [deps.box, deps.attach, deps.send]
  if (typeof deps.box.addEventListener === "function") {
    deps.box.addEventListener("transitionend", (event) => {
      if (event && event.target === deps.box && event.propertyName === "height") release()
    })
  }
  if (typeof deps.watch === "function") deps.watch(sync)

  function sync() {
    const next = composerExpanded(deps.input, deps.form.classList.contains("is-dragging"))
    if (next === expanded) return false
    const animate = expanded !== null && deps.desktop() && !deps.reducedMotion()
    const before = animate ? measure() : null
    expanded = next
    deps.form.classList.toggle("is-expanded", next)
    if (before !== null) play(before)
    return true
  }

  function measure() {
    return { height: deps.box.offsetHeight, attach: rect(deps.attach), send: rect(deps.send) }
  }

  function play(before) {
    const after = measure()
    if (pending) timers.clearTimeout(pending)
    hold(deps.box, "height", `${before.height}px`, `${after.height}px`)
    hold(deps.attach, "transform", shift(before.attach, after.attach), "")
    hold(deps.send, "transform", shift(before.send, after.send), "")
    pending = timers.setTimeout(release, settleMs() + 60)
  }

  function hold(node, property, from, to) {
    node.style.transition = "none"
    node.style[property] = from
    void node.offsetHeight
    node.style.transition = `${property} ${COMPOSER_SHAPE_MOTION}`
    node.style[property] = to
  }

  function settleMs() {
    const token = typeof deps.motionMs === "function" ? deps.motionMs() : Number.NaN
    return Number.isFinite(token) && token > 0 ? token : COMPOSER_SHAPE_FALLBACK_MS
  }

  function release() {
    if (pending) timers.clearTimeout(pending)
    pending = 0
    for (const node of nodes()) {
      node.style.height = ""
      node.style.transform = ""
      node.style.transition = ""
    }
  }

  return { sync, release }
}

export function mountComposerShape(els, reducedMotion) {
  const desktop = typeof window.matchMedia === "function" ? window.matchMedia(COMPOSER_DESKTOP_QUERY) : null
  const shape = createComposerShape({
    form: els.composer,
    box: els.composerBox,
    attach: els.attach,
    send: els.send,
    input: els.input,
    desktop: () => desktop !== null && desktop.matches === true,
    reducedMotion,
    motionMs: () => motionTokenMs(els.composerBox, "--motion-base"),
    watch: (run) => {
      if (typeof MutationObserver !== "function") return
      new MutationObserver(run).observe(els.composer, { attributes: true, attributeFilter: ["class"] })
    },
  })
  shape.sync()
  return shape
}

export function motionTokenMs(node, name) {
  if (typeof getComputedStyle !== "function") return Number.NaN
  const token = getComputedStyle(node).getPropertyValue(name).trim()
  const ms = token.endsWith("ms") ? Number.parseFloat(token) : Number.parseFloat(token) * 1000
  return Number.isFinite(ms) ? ms : Number.NaN
}

function rect(node) {
  const box = node.getBoundingClientRect()
  return { left: box.left, top: box.top }
}

function shift(before, after) {
  return `translate(${Math.round(before.left - after.left)}px, ${Math.round(before.top - after.top)}px)`
}

function defaultTimers() {
  return {
    setTimeout: (run, ms) => window.setTimeout(run, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  }
}
