const SHAPE_EASING = "cubic-bezier(0.33, 1, 0.68, 1)"

const COMPOSER_SHAPE_FALLBACK_MS = 400

const COMPOSER_DESKTOP_QUERY = "(min-width: 901px)"

export const COMPOSER_WIDE_CLASS = "is-wide"

const COMPOSER_FOCUS_CLASS = "is-focused"

const COMPOSER_PASTE_CLASS = "is-pasted"

const MORPH_TOKENS = {
  desk: {
    box: "--composer-morph-desk-box",
    travel: "--composer-morph-desk-travel",
    name: "--composer-morph-desk-name",
  },
  phone: {
    box: "--composer-morph-phone-box",
    travel: "--composer-morph-phone-travel",
  },
}

export function composerExpanded(input, dragging, attaching, holding, manual, focused, pasted) {
  if (manual === true || focused === true || pasted === true) return true
  if (dragging === true || attaching === true || holding === true) return true
  return typeof input.value === "string" && input.value !== ""
}

export function createComposerShape(deps) {
  let expanded = null
  const flights = new Set()
  if (typeof deps.watch === "function") deps.watch(() => sync())

  function sync(held) {
    const next = composerExpanded(
      deps.input,
      deps.form.classList.contains("is-dragging"),
      deps.form.classList.contains("is-attaching"),
      deps.form.classList.contains("is-attached"),
      deps.form.classList.contains(COMPOSER_WIDE_CLASS),
      deps.form.classList.contains(COMPOSER_FOCUS_CLASS), deps.form.classList.contains(COMPOSER_PASTE_CLASS),
    )
    if (next === expanded) return false
    const before = expanded !== null && !deps.reducedMotion() ? (held ?? measure()) : null
    expanded = next
    deps.form.classList.toggle("is-expanded", next)
    if (before !== null) play(before, next)
    if (typeof deps.onToggle === "function") deps.onToggle(next)
    return true
  }

  function measure() {
    const height = deps.box.offsetHeight
    const line = deps.line.offsetHeight
    return { height, line, attach: rect(deps.attach), send: rect(deps.send), expand: deps.expand ? rect(deps.expand) : null }
  }

  function play(before, expandedNow) {
    release()
    const after = measure()
    const boxMs = morphMs("box")
    const travelMs = morphMs("travel")
    const nameMs = morphMs("name")
    const boxDelay = expandedNow ? 0 : travelMs + nameMs
    const travelDelay = expandedNow ? boxMs : 0
    const boxFlight = { duration: boxMs, easing: SHAPE_EASING, delay: boxDelay, fill: "backwards" }
    const travelFlight = { duration: travelMs, easing: SHAPE_EASING, delay: travelDelay, fill: "backwards" }
    fly(deps.box, heights(before.height, after.height), boxFlight)
    for (const [node, from, to] of travelFlights(deps, before, after)) {
      fly(node, [{ transform: shift(from, to) }, { transform: "none" }], travelFlight)
    }
    if (!expandedNow) fly(deps.line, heights(before.line, after.line), boxFlight)
  }

  function fly(node, keyframes, options) {
    if (typeof node.animate !== "function") return
    const animation = node.animate(keyframes, options)
    flights.add(animation)
    const done = () => flights.delete(animation)
    animation.finished.then(done, done)
  }

  function morphMs(kind) {
    if (kind === "name" && !onDesktop()) return 0
    const token = typeof deps.morphMs === "function" ? deps.morphMs(kind) : Number.NaN
    return Number.isFinite(token) && token >= 0 ? token : settleMs()
  }

  function onDesktop() {
    return typeof deps.desktop === "function" && deps.desktop() === true
  }

  function settleMs() {
    const token = typeof deps.motionMs === "function" ? deps.motionMs() : Number.NaN
    return Number.isFinite(token) && token > 0 ? token : COMPOSER_SHAPE_FALLBACK_MS
  }

  function release() {
    for (const animation of flights) animation.cancel()
    flights.clear()
  }

  function isWide() {
    return deps.form.classList.contains(COMPOSER_WIDE_CLASS)
  }

  return { sync, release, snapshot: measure, isWide }
}

export function mountComposerShape(els, reducedMotion, hooks = {}) {
  const media = typeof window !== "undefined" ? window.matchMedia : undefined
  const desktop = typeof media === "function" ? media.call(window, COMPOSER_DESKTOP_QUERY) : null
  const group = () => (desktop !== null && desktop.matches === true ? "desk" : "phone")
  const shape = createComposerShape({
    form: els.composer,
    box: els.composerBox,
    line: els.composerLine,
    attach: els.attach,
    expand: els.expand,
    send: els.send,
    input: els.input,
    desktop: () => group() === "desk",
    reducedMotion,
    motionMs: () => motionTokenMs(els.composerBox, "--motion-base"),
    morphMs: (kind) => {
      const token = MORPH_TOKENS[group()][kind]
      return typeof token === "string" ? motionTokenMs(els.composerBox, token) : Number.NaN
    },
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

function travelFlights(deps, before, after) {
  const flights = [[deps.attach, before.attach, after.attach]]
  if (deps.expand && before.expand && after.expand) flights.push([deps.expand, before.expand, after.expand])
  flights.push([deps.send, before.send, after.send])
  return flights
}

function heights(from, to) {
  return [{ height: `${from}px` }, { height: `${to}px` }]
}
