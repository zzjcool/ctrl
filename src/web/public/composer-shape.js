const SHAPE_EASING = "cubic-bezier(0.33, 1, 0.68, 1)"

const COMPOSER_SHAPE_FALLBACK_MS = 400

const COMPOSER_DESKTOP_QUERY = "(min-width: 901px)"

const RESIZE_EASING = "linear"

const RESIZE_FIELD_FALLBACK_MS = 400

const RESIZE_MIN_MS = 120

const RESIZE_PX_PER_MS = 0.9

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

function nodeHeight(node) {
  if (!node) return null
  if (typeof node.getBoundingClientRect === "function") {
    const rect = node.getBoundingClientRect()
    if (rect && Number.isFinite(rect.height)) return rect.height
  }
  if (typeof node.offsetHeight === "number") return node.offsetHeight
  return null
}

function measuredMaxHeight(node) {
  if (!node || typeof getComputedStyle !== "function") return null
  const raw = getComputedStyle(node).maxHeight
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

function inlineHeight(node) {
  if (!node || !node.style) return null
  const raw = node.style.height
  if (typeof raw !== "string" || !raw.endsWith("px")) return null
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) ? value : null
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
    this.activeInput = null
    this.guardHeld = false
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
    if (next !== this.expanded) {
      const before = this.expanded !== null ? (held ?? this.measure()) : null
      this.expanded = next
      deps.form.classList.toggle("is-expanded", next)
      if (before !== null && !deps.reducedMotion()) this.play(before, next)
      else if (before !== null) this.reconcilePad(before)
      this.guardHeld = false
      if (typeof deps.onToggle === "function") deps.onToggle(next)
      return true
    }
    const before = held ?? this.measure()
    const changed = this.fit(before)
    if (changed && typeof deps.onResize === "function") deps.onResize()
    return changed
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

  fit(before) {
    const deps = this.deps
    if (!deps.rows || !before) {
      this.guardHeld = false
      return false
    }
    const input = deps.input
    const boxRunning = this.activeBox && liveAnimation(this.activeBox.animation)
    const inputRunning = this.activeInput && liveAnimation(this.activeInput.animation)
    const inputTarget = inlineHeight(input)
    const beforeTarget = Number.isFinite(before.inputTarget) ? before.inputTarget : null
    if (!boxRunning && !this.guardHeld) {
      if (inputTarget === null || beforeTarget === null || Math.abs(inputTarget - beforeTarget) <= 0.01) {
        if (inputRunning) return false
        const visual = Number.isFinite(before.input) ? before.input : null
        if (visual === null || inputTarget === null || Math.abs(visual - inputTarget) <= 0.5) return false
      }
    }
    if (boxRunning) {
      if (inputTarget === null || beforeTarget === null) {
        this.guardHeld = false
        return false
      }
      const delta = inputTarget - beforeTarget
      if (Math.abs(delta) <= 0.01) {
        this.guardHeld = false
        return false
      }
      this.activeBox.to += delta
      if (this.activeBox.animation.effect && typeof this.activeBox.animation.effect.setKeyframes === "function") {
        this.activeBox.animation.effect.setKeyframes(heights(this.activeBox.from, this.activeBox.to))
      }
      const target = this.rowsForBox(this.activeBox.to)
      const padFrom = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
      if (target !== null) this.syncActiveRows(target, padFrom)
      this.animateInput(before.input, inputTarget, this.activeBox.options, this.activeBox.animation)
      this.guardHeld = false
      return true
    }
    if (!this.guardHeld) this.guard(before)
    const padFrom = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
    this.cancelInput()
    const after = this.measure()
    const boxBefore = Number.isFinite(before.height) ? before.height : after.height
    const boxDelta = after.height - boxBefore
    const beforeInput = Number.isFinite(before.input) ? before.input : null
    const afterInput = Number.isFinite(after.input) ? after.input : null
    const inputDelta = beforeInput !== null && afterInput !== null ? afterInput - beforeInput : 0
    const changed = Math.abs(boxDelta) > 0.5 || Math.abs(inputDelta) > 0.5
    if (!changed) {
      if (padFrom !== null) this.setRowsPad(padFrom)
      this.guardHeld = false
      return false
    }
    if (deps.reducedMotion() || !input || typeof input.animate !== "function" || beforeInput === null || afterInput === null || Math.abs(inputDelta) <= 0.01) {
      if (padFrom !== null) this.setRowsPad(padFrom)
      this.guardHeld = false
      return true
    }
    const duration = this.resizeMs(Math.max(Math.abs(boxDelta), Math.abs(inputDelta)))
    const options = { duration, easing: RESIZE_EASING, fill: "backwards" }
    this.animateInput(beforeInput, afterInput, options)
    if (padFrom !== null) this.setRowsPad(padFrom)
    this.guardHeld = false
    return true
  }

  resizeMs(delta) {
    const field = typeof this.deps.fieldMs === "function" ? this.deps.fieldMs() : Number.NaN
    const cap = Number.isFinite(field) && field > 0 ? field : RESIZE_FIELD_FALLBACK_MS
    const wanted = Math.max(RESIZE_MIN_MS, Math.abs(delta) / RESIZE_PX_PER_MS)
    return Math.round(Math.min(cap, wanted))
  }

  animateInput(from, to, options, syncWith) {
    const input = this.deps.input
    if (!input || typeof input.animate !== "function") return null
    if (!Number.isFinite(from) || !Number.isFinite(to) || Math.abs(to - from) <= 0.01) return null
    this.cancelInput()
    const keyframes = heights(from, to)
    const cap = measuredMaxHeight(input)
    if (cap !== null && Math.max(from, to) > cap + 0.5) {
      const allow = `${Math.max(from, to)}px`
      Object.assign(keyframes[0], { maxHeight: allow })
      Object.assign(keyframes[1], { maxHeight: allow })
    }
    const animation = this.fly(input, keyframes, options)
    if (!animation) return null
    if (syncWith && Number.isFinite(syncWith.currentTime)) {
      try {
        animation.currentTime = syncWith.currentTime
      } catch {}
    }
    const record = { animation }
    this.activeInput = record
    animation.finished.then(() => {
      if (this.activeInput === record) this.activeInput = null
    }, () => {
      if (this.activeInput === record) this.activeInput = null
    })
    return animation
  }

  cancelInput() {
    const record = this.activeInput
    if (!record) return
    this.activeInput = null
    try {
      record.animation.cancel()
    } catch {}
    this.flights.delete(record.animation)
  }

  measure() {
    const deps = this.deps
    const height = deps.box.offsetHeight
    const line = deps.line.offsetHeight
    const rest = { height, line, attach: rect(deps.attach), send: rect(deps.send), expand: deps.expand ? rect(deps.expand) : null }
    if (deps.rows) rest.pad = this.rowsPad()
    if (deps.panel) rest.panel = deps.panel.offsetHeight
    const inputHeight = nodeHeight(deps.input)
    if (inputHeight !== null) rest.input = inputHeight
    const targetHeight = inlineHeight(deps.input)
    if (targetHeight !== null) rest.inputTarget = targetHeight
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

  guard(before, field) {
    if (!this.deps.rows || !before) return
    const boxRunning = this.activeBox && liveAnimation(this.activeBox.animation)
    if (!boxRunning && !this.guardHeld) {
      const pad = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
      this.holdRowsPad(before, pad)
      this.guardHeld = true
    }
    if (field === true) this.cancelInput()
  }

  reconcilePad(before) {
    if (!this.deps.rows) return
    const from = Number.isFinite(before.pad) ? before.pad : this.rowsPad()
    this.holdRowsPad(before, from)
    this.release()
    const after = this.measure()
    this.guardHeld = false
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
    this.guardHeld = false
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
    if (Number.isFinite(before.input) && Number.isFinite(after.input) && Math.abs(after.input - before.input) > 0.01) {
      this.animateInput(before.input, after.input, boxFlight)
    }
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
    this.guardHeld = false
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
    this.activeInput = null
    this.guardHeld = false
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
    fieldMs: () => motionTokenMs(els.composerBox, "--composer-morph-field"),
    morphMs: (kind) => {
      const token = MORPH_TOKENS[group()][kind]
      return typeof token === "string" ? motionTokenMs(els.composerBox, token) : Number.NaN
    },
    watch: (run) => {
      if (typeof MutationObserver !== "function") return
      new MutationObserver(run).observe(els.composer, { attributes: true, attributeFilter: ["class"] })
    },
    onToggle: hooks.onToggle,
    onResize: hooks.onResize,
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
