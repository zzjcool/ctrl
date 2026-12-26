import { t } from "./i18n.js"
export const SPEED_IDLE_MS = 1500

const lifecycles = new WeakMap()

function normalizeRate(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function isActive(rate) {
  return Math.round(normalizeRate(rate)) >= 1
}

export function formatTokenSpeed(tps) {
  const rate = normalizeRate(tps)
  const rounded = Math.round(rate)
  if (rounded < 1) return "0 tok/s"
  if (rate < 1000) return `${rounded} tok/s`
  if (rate < 10000) return `${(rate / 1000).toFixed(1)}k tok/s`
  const k = Math.min(999, Math.round(rate / 1000))
  return `${k}k tok/s`
}

function nodesOf(els) {
  if (els && typeof els === "object") {
    return {
      item: els.item ?? els.speedItem ?? null,
      value: els.value ?? els.speed ?? null,
    }
  }
  const doc = typeof document === "undefined" ? null : document
  const read = doc && typeof doc.getElementById === "function" ? (id) => doc.getElementById(id) : () => null
  return { item: read("status-speed-item"), value: read("status-speed") }
}

function setAttributeOf(node, name, value) {
  if (value === "") {
    if (typeof node.removeAttribute === "function") node.removeAttribute(name)
    else if (typeof node.setAttribute === "function") node.setAttribute(name, "")
    else node[name] = ""
    return
  }
  if (typeof node.setAttribute === "function") node.setAttribute(name, value)
  else node[name] = value
}

function resolveWindow(options) {
  if (options && options.window) return options.window
  if (typeof window !== "undefined") return window
  return globalThis
}

function armTimer(win, callback, ms) {
  let id = null
  if (win && typeof win.setTimeout === "function") id = win.setTimeout(callback, ms)
  else if (typeof setTimeout === "function") id = setTimeout(callback, ms)
  if (id && typeof id.unref === "function") id.unref()
  return id
}

function cancelTimer(win, id) {
  if (id === null || id === undefined) return
  if (win && typeof win.clearTimeout === "function") win.clearTimeout(id)
  else if (typeof clearTimeout === "function") clearTimeout(id)
}

function paintTokenSpeed(tps, els) {
  const active = isActive(tps)
  const text = formatTokenSpeed(tps)
  const { item, value } = nodesOf(els)
  if (item) {
    item.hidden = false
    item.title = text
    setAttributeOf(item, "data-active", active ? "true" : "false")
    setAttributeOf(item, "aria-label", t("speed.site-wide-generation-speed-0", [text]))
  }
  if (value) value.textContent = text
  return active
}

export class TokenSpeedLifecycle {
  constructor(options = {}) {
    this.window = resolveWindow(options)
    this.idleMs =
      typeof options.idleMs === "number" && Number.isFinite(options.idleMs) && options.idleMs > 0
        ? options.idleMs
        : SPEED_IDLE_MS
    this.onChange = typeof options.onChange === "function" ? options.onChange : () => {}
    this.timer = null
    this.tps = 0
  }

  apply(input) {
    const reset = Boolean(input && typeof input === "object" && input.reset === true)
    const raw = reset ? 0 : input && typeof input === "object" ? input.tps : input
    const tps = normalizeRate(raw)
    this.clear()
    this.tps = tps
    if (isActive(tps)) {
      this.timer = armTimer(
        this.window,
        () => {
          this.timer = null
          this.expire()
        },
        this.idleMs,
      )
    }
    this.onChange(tps)
    return tps
  }

  expire() {
    if (!isActive(this.tps)) return
    this.tps = 0
    this.onChange(0)
  }

  reset() {
    return this.apply({ tps: 0, reset: true })
  }

  stop() {
    this.clear()
    this.tps = 0
  }

  clear() {
    cancelTimer(this.window, this.timer)
    this.timer = null
  }

  timerArmed() {
    return this.timer !== null && this.timer !== undefined
  }
}

function lifecycleFor(item, value, options) {
  const key = value || item
  if (!key) return null
  const existing = lifecycles.get(key)
  if (existing) return existing
  const lifecycle = new TokenSpeedLifecycle({
    ...(options && typeof options === "object" ? options : {}),
    onChange: (tps) => paintTokenSpeed(tps, { item, value }),
  })
  lifecycles.set(key, lifecycle)
  return lifecycle
}

export function applyTokenSpeed(input, els, options) {
  const { item, value } = nodesOf(els)
  const lifecycle = lifecycleFor(item, value, options)
  if (!lifecycle) {
    const reset = Boolean(input && typeof input === "object" && input.reset === true)
    const raw = reset ? 0 : input && typeof input === "object" ? input.tps : input
    paintTokenSpeed(raw, { item, value })
    return
  }
  lifecycle.apply(input)
}
