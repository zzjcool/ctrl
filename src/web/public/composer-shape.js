export const SHAPE_EASING = "ease"

export const COMPOSER_SHAPE_FALLBACK_MS = 200

export const COMPOSER_DESKTOP_QUERY = "(min-width: 901px)"

export function composerExpanded(input, dragging, attaching) {
  if (dragging === true || attaching === true) return true
  return typeof input.value === "string" && input.value !== ""
}

export function createComposerShape(deps) {
  let expanded = null
  const flights = new Set()
  if (typeof deps.watch === "function") deps.watch(sync)

  function sync() {
    const next = composerExpanded(
      deps.input,
      deps.form.classList.contains("is-dragging"),
      deps.form.classList.contains("is-attaching"),
    )
    if (next === expanded) return false
    const animate = expanded !== null && deps.desktop() && !deps.reducedMotion()
    const before = animate ? measure() : null
    expanded = next
    deps.form.classList.toggle("is-expanded", next)
    if (before !== null) play(before)
    if (typeof deps.onToggle === "function") deps.onToggle(next)
    return true
  }

  function measure() {
    return { height: deps.box.offsetHeight, attach: rect(deps.attach), send: rect(deps.send) }
  }

  function play(before) {
    release()
    const after = measure()
    const options = { duration: settleMs(), easing: SHAPE_EASING }
    fly(deps.box, [{ height: `${before.height}px` }, { height: `${after.height}px` }], options)
    fly(deps.attach, [{ transform: shift(before.attach, after.attach) }, { transform: "none" }], options)
    fly(deps.send, [{ transform: shift(before.send, after.send) }, { transform: "none" }], options)
  }

  function fly(node, keyframes, options) {
    if (typeof node.animate !== "function") return
    const animation = node.animate(keyframes, options)
    flights.add(animation)
    const done = () => flights.delete(animation)
    animation.finished.then(done, done)
  }

  function settleMs() {
    const token = typeof deps.motionMs === "function" ? deps.motionMs() : Number.NaN
    return Number.isFinite(token) && token > 0 ? token : COMPOSER_SHAPE_FALLBACK_MS
  }

  function release() {
    for (const animation of flights) animation.cancel()
    flights.clear()
  }

  return { sync, release }
}

export function mountComposerShape(els, reducedMotion, hooks = {}) {
  const media = typeof window !== "undefined" ? window.matchMedia : undefined
  const desktop = typeof media === "function" ? media.call(window, COMPOSER_DESKTOP_QUERY) : null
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
    onToggle: hooks.onToggle,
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
