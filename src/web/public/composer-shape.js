const SHAPE_EASING = "cubic-bezier(0.33, 1, 0.68, 1)"

const COMPOSER_SHAPE_FALLBACK_MS = 400

const COMPOSER_DESKTOP_QUERY = "(min-width: 901px)"

export const COMPOSER_WIDE_CLASS = "is-wide"

const COMPOSER_FOCUS_CLASS = "is-focused"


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

export function composerExpanded(input, dragging, attaching, holding, manual, focused) {
  if (manual === true || focused === true) return true
  if (dragging === true || attaching === true || holding === true) return true
  return typeof input.value === "string" && input.value !== ""
}

function liveAnimation(animation) {
  return Boolean(animation && animation.playState !== "finished" && animation.playState !== "idle")
}

class ComposerShape {
  constructor(deps) {
    this.deps = deps
    this.expanded = null
    this.activeBox = null
    this.activeRows = null
    this.basePad = null
    this.baseBox = null
    this.lastContent = null
    this.flights = new Set()
    this.sync = this.sync.bind(this)
    this.refit = this.refit.bind(this)
    this.guard = this.guard.bind(this)
    this.release = this.release.bind(this)
    this.snapshot = this.measure.bind(this)
    this.isWide = this.isWide.bind(this)
    if (typeof deps.watch === "function") deps.watch(() => this.sync())
    if (deps.rows && deps.rows.nodeType === 1 && typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(() => this.rememberContent())
      observer.observe(deps.rows)
    }
  }

  sync(held) {
    const deps = this.deps
    this.ensureBase()
    const next = composerExpanded(
      deps.input,
      deps.form.classList.contains("is-dragging"),
      deps.form.classList.contains("is-attaching"),
      deps.form.classList.contains("is-attached"),
      deps.form.classList.contains(COMPOSER_WIDE_CLASS),
      deps.form.classList.contains(COMPOSER_FOCUS_CLASS),
    )
    if (next === this.expanded) return false
    const before = this.expanded !== null ? (held ?? this.measure()) : null
    this.expanded = next
    deps.form.classList.toggle("is-expanded", next)
    if (before !== null && !deps.reducedMotion()) this.play(before, next)
    else if (before !== null) this.reconcilePad(before)
    if (typeof deps.onToggle === "function") deps.onToggle(next)
    return true
  }

  ensureBase() {
    if (this.basePad !== null && this.baseBox !== null) return
    this.basePad = this.rowsPad()
    this.baseBox = this.deps.box.offsetHeight
  }

  rowsForBox(height) {
    if (this.basePad === null || this.baseBox === null || !Number.isFinite(height)) return null
    return Math.max(0, this.basePad + this.baseBox - height)
  }

  rowsContent() {
    const rows = this.deps.rows
    if (!rows || typeof rows.scrollHeight !== "number") return null
    const pad = this.rowsPad()
    if (pad === null || !Number.isFinite(rows.scrollHeight)) return null
    return rows.scrollHeight - pad
  }

  rememberContent() {
    const content = this.rowsContent()
    if (content !== null) this.lastContent = content
  }

  measure() {
    const deps = this.deps
    const height = deps.box.offsetHeight
    const line = deps.line.offsetHeight
    const rest = { height, line, attach: rect(deps.attach), send: rect(deps.send), expand: deps.expand ? rect(deps.expand) : null }
    if (deps.rows) rest.pad = this.rowsPad()
    if (deps.panel) rest.panel = deps.panel.offsetHeight
    return rest
  }

  rowsPad() {
    const node = this.deps.rows
    if (!node) return null
    if (typeof getComputedStyle === "function") {
      const value = Number.parseFloat(getComputedStyle(node).paddingBottom)
      if (Number.isFinite(value)) return value
    }
    const inline = node.style ? Number.parseFloat(node.style.paddingBottom) : Number.NaN
    return Number.isFinite(inline) ? inline : null
  }

  setRowsPad(value) {
    const node = this.deps.rows
    if (!node || !node.style || !Number.isFinite(value)) return
    const next = `${Math.max(0, value)}px`
    if (node.style.paddingBottom !== next) node.style.paddingBottom = next
  }

  animateRows(from, to, options) {
    const rows = this.deps.rows
    if (!rows || !Number.isFinite(from) || !Number.isFinite(to)) return false
    const start = Math.max(0, from)
    const end = Math.max(0, to)
    this.setRowsPad(end)
    const moved = Math.abs(end - start) >= 0.01
    const animation = this.fly(rows, rowFrames(start, end), options)
    if (animation) {
      const record = { animation, from: start, to: end }
      this.activeRows = record
      animation.finished.then(() => {
        if (this.activeRows === record) this.activeRows = null
      }, () => {
        if (this.activeRows === record) this.activeRows = null
      })
    }
    return moved
  }

  holdRowsPad(before, pad) {
    if (!this.deps.rows || pad === null) return
    this.setRowsPad(pad + before.height + 256)
  }

  guard(before) {
    if (!this.deps.rows || !before) return
    if (this.activeBox && liveAnimation(this.activeBox.animation)) return
    const pad = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
    this.holdRowsPad(before, pad)
  }

  reconcilePad(before) {
    if (!this.deps.rows) return
    const from = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
    this.holdRowsPad(before, from)
    this.release()
    const after = this.measure()
    if (from === null) return
    this.setRowsPad(from + before.height - after.height)
  }

  play(before, expandedNow) {
    this.ensureBase()
    const deps = this.deps
    const fly = (node, keyframes, options) => this.fly(node, keyframes, options)
    const padFrom = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
    this.holdRowsPad(before, padFrom)
    this.release()
    const after = this.measure()
    const boxMs = this.morphMs("box")
    const travelMs = this.morphMs("travel")
    const nameMs = this.morphMs("name")
    const boxDelay = expandedNow ? 0 : travelMs + nameMs
    const travelDelay = expandedNow ? boxMs : 0
    const boxFlight = { duration: boxMs, easing: SHAPE_EASING, delay: boxDelay, fill: "backwards" }
    const travelFlight = { duration: travelMs, easing: SHAPE_EASING, delay: travelDelay, fill: "backwards" }
    const boxAnimation = fly(deps.box, heights(before.height, after.height), boxFlight)
    if (boxAnimation) {
      const record = { animation: boxAnimation, from: before.height, to: after.height, options: boxFlight }
      this.activeBox = record
      boxAnimation.finished.then(() => {
        if (this.activeBox === record) this.activeBox = null
      }, () => {
        if (this.activeBox === record) this.activeBox = null
      })
    }
    const padTo = this.rowsForBox(after.height)
    if (padFrom !== null && padTo !== null) this.animateRows(padFrom, padTo, boxFlight)
    for (const [node, from, to] of travelFlights(deps, before, after)) {
      fly(node, [{ transform: shift(from, to) }, { transform: "none" }], travelFlight)
    }
    if (!expandedNow) fly(deps.line, heights(before.line, after.line), boxFlight)
  }

  refit(before) {
    if (!this.deps.rows || !before) return false
    this.ensureBase()
    const boxRunning = this.activeBox && liveAnimation(this.activeBox.animation)
    const padFrom = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
    if (!boxRunning) this.holdRowsPad(before, padFrom)
    const panelAfter = this.deps.panel ? this.deps.panel.offsetHeight : null
    const panelBefore = Number.isFinite(before.panel) ? before.panel : panelAfter
    const panelDelta = panelAfter !== null && panelBefore !== null ? panelAfter - panelBefore : 0
    return boxRunning ? this.retarget(panelDelta, padFrom) : this.refitPanel(panelDelta, padFrom)
  }

  retarget(panelDelta, padFrom) {
    if (panelDelta === 0) return false
    this.activeBox.to += panelDelta
    if (this.activeBox.animation.effect && typeof this.activeBox.animation.effect.setKeyframes === "function") {
      this.activeBox.animation.effect.setKeyframes(heights(this.activeBox.from, this.activeBox.to))
    }
    const target = this.rowsForBox(this.activeBox.to)
    if (target === null) return true
    this.syncActiveRows(target, padFrom)
    return true
  }

  syncActiveRows(target, padFrom) {
    const rows = this.deps.rows
    const active = this.activeRows
    if (active && liveAnimation(active.animation)) {
      active.to = target
      if (active.animation.effect && typeof active.animation.effect.setKeyframes === "function") {
        active.animation.effect.setKeyframes(rowFrames(active.from, active.to))
      }
      this.setRowsPad(active.to)
      return
    }
    if (!Number.isFinite(padFrom) || Math.abs(target - padFrom) <= 0.01) return
    const fromPad = Math.max(0, padFrom)
    this.setRowsPad(target)
    const rowAnimation = this.fly(rows, rowFrames(fromPad, target), this.activeBox.options)
    if (!rowAnimation) return
    const record = { animation: rowAnimation, from: fromPad, to: target }
    this.activeRows = record
    if (Number.isFinite(this.activeBox.animation.currentTime)) {
      try {
        rowAnimation.currentTime = this.activeBox.animation.currentTime
      } catch {}
    }
    rowAnimation.finished.then(() => {
      if (this.activeRows === record) this.activeRows = null
    }, () => {
      if (this.activeRows === record) this.activeRows = null
    })
  }

  refitPanel(panelDelta, padFrom) {
    const after = this.measure()
    if (padFrom === null) return false
    const baseTarget = this.rowsForBox(after.height)
    if (baseTarget === null) {
      this.setRowsPad(padFrom)
      return false
    }
    if (panelDelta < 0) return this.settleHide(after.height, baseTarget, padFrom)
    this.setRowsPad(baseTarget)
    return Math.abs(baseTarget - padFrom) > 0.01
  }

  settleHide(boxHeight, baseTarget, padFrom) {
    const contentBase = this.lastContent
    const contentNow = this.rowsContent()
    const initialDelta = contentBase !== null && contentNow !== null ? Math.max(0, contentNow - contentBase) : 0
    const target = Math.max(0, baseTarget - initialDelta)
    this.setRowsPad(target)
    if (contentNow !== null) this.lastContent = contentNow
    Promise.resolve().then(() => {
      const contentLater = this.rowsContent()
      if (contentLater === null || contentBase === null) return
      const delta = Math.max(0, contentLater - contentBase)
      if (delta <= initialDelta + 0.01) return
      this.setRowsPad(Math.max(0, this.rowsForBox(boxHeight) - delta))
      this.lastContent = contentLater
    })
    return Math.abs(target - padFrom) > 0.01
  }

  fly(node, keyframes, options) {
    if (typeof node.animate !== "function") return null
    const animation = node.animate(keyframes, options)
    this.flights.add(animation)
    const done = () => this.flights.delete(animation)
    animation.finished.then(done, done)
    return animation
  }

  morphMs(kind) {
    if (kind === "name" && !this.onDesktop()) return 0
    const token = typeof this.deps.morphMs === "function" ? this.deps.morphMs(kind) : Number.NaN
    return Number.isFinite(token) && token >= 0 ? token : this.settleMs()
  }

  onDesktop() {
    return typeof this.deps.desktop === "function" && this.deps.desktop() === true
  }

  settleMs() {
    const token = typeof this.deps.motionMs === "function" ? this.deps.motionMs() : Number.NaN
    return Number.isFinite(token) && token > 0 ? token : COMPOSER_SHAPE_FALLBACK_MS
  }

  release() {
    for (const animation of this.flights) animation.cancel()
    this.flights.clear()
    this.activeBox = null
    this.activeRows = null
  }

  isWide() {
    return this.deps.form.classList.contains(COMPOSER_WIDE_CLASS)
  }
}

export function createComposerShape(deps) {
  return new ComposerShape(deps)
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
    rows: els.rows,
    panel: els.runPanel,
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

function rowFrames(from, to) {
  const padKey = "padding" + "Bottom"
  return [{ [padKey]: `${from}px` }, { [padKey]: `${to}px` }]
}

function heights(from, to) {
  return [{ height: `${from}px` }, { height: `${to}px` }]
}
