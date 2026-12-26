import { formatDuration } from "./time-format.js"
import { easeOutCubic, tweenDuration } from "./status-digits.js"
import { SPEED_FORMAT_MS } from "./status-speed-roll.js"

const TICK_MS = 100
const WHEEL_DIGITS = "012345678901234567890123456789"
const CELL_HEIGHT = 18

function formatToolDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—"
  return formatDuration(Math.round(ms))
}
function normalizeValue(ms) {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : null
}
function parseFormattedMs(text) {
  const raw = String(text)
  let match = /^(\d+)ms$/.exec(raw)
  if (match) return Number(match[1])
  match = /^(\d+(?:\.\d+)?)s$/.exec(raw)
  if (match) return Math.round(Number(match[1]) * 1000)
  match = /^(\d+)m(\d{2})s$/.exec(raw)
  if (match) return (Number(match[1]) * 60 + Number(match[2])) * 1000
  match = /^(\d+)h(\d{2})m$/.exec(raw)
  if (match) return Number(match[1]) * 3600000 + Number(match[2]) * 60000
  return null
}
function formatKind(text) {
  if (/^\d+ms$/.test(text)) return "ms"
  if (/^\d+\.\ds$/.test(text)) return "decS"
  if (/^\d+s$/.test(text)) return "intS"
  if (/^\d+m\d{2}s$/.test(text)) return "min"
  if (/^\d+h\d{2}m$/.test(text)) return "hour"
  return "other"
}
function needsFormatSwitch(fromValue, toValue, fromText, toText) {
  const fromKind = formatKind(fromText)
  const toKind = formatKind(toText)
  if (fromKind !== toKind) return true
  if (toKind === "min" && Math.floor(Math.round(fromValue) / 60000) !== Math.floor(Math.round(toValue) / 60000)) return true
  if (toKind === "hour" && Math.floor(Math.round(fromValue) / 3600000) !== Math.floor(Math.round(toValue) / 3600000)) return true
  return false
}
function reducedMotion(win) {
  if (!win || typeof win.matchMedia !== "function") return false
  const query = win.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}
function resolveWindow(options) {
  if (options && options.window) return options.window
  if (typeof window !== "undefined") return window
  return globalThis
}
function resolveDocument(options, element) {
  if (options && Object.prototype.hasOwnProperty.call(options, "document")) {
    const doc = options.document
    return doc && typeof doc.createElement === "function" ? doc : null
  }
  if (element && element.ownerDocument && typeof element.ownerDocument.createElement === "function") return element.ownerDocument
  if (typeof document !== "undefined" && document && typeof document.createElement === "function") return document
  return null
}
function unrefHandle(handle) {
  if (handle && typeof handle.unref === "function") handle.unref()
  return handle
}
function cancelTick(record) {
  const handle = record.tickHandle
  if (handle === null || handle === undefined) return
  const win = record.win
  if (record.tickKind === "ticker") {
    if (typeof handle === "function") handle()
    record.tickHandle = null
    record.tickKind = null
    return
  }
  if (record.tickKind === "interval") {
    if (win && typeof win.clearInterval === "function") win.clearInterval(handle)
    else if (typeof clearInterval === "function") clearInterval(handle)
    else if (win && typeof win.clearTimeout === "function") win.clearTimeout(handle)
  } else if (win && typeof win.clearTimeout === "function") win.clearTimeout(handle)
  else if (typeof clearTimeout === "function") clearTimeout(handle)
  record.tickHandle = null
  record.tickKind = null
}
function cancelFrame(record) {
  const handle = record.frameHandle
  if (handle === null || handle === undefined) return
  const win = record.win
  if (record.frameKind === "raf") {
    if (win && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(handle)
    else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle)
    else if (win && typeof win.clearTimeout === "function") win.clearTimeout(handle)
    else if (typeof clearTimeout === "function") clearTimeout(handle)
  } else if (win && typeof win.clearTimeout === "function") win.clearTimeout(handle)
  else if (typeof clearTimeout === "function") clearTimeout(handle)
  record.frameHandle = null
  record.frameKind = null
}
function stopMotion(record) {
  cancelFrame(record)
  record.token += 1
  record.motion = null
  record.plan = null
  record.frameTick = 0
}
function stopTick(record) {
  cancelTick(record)
  record.running = false
}
function tickValue(record) {
  const raw = record.now() - record.startAt
  return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0
}
function scheduleTick(record) {
  if (record.ticker) {
    record.tickKind = "ticker"
    record.tickHandle = unrefHandle(
      record.ticker.subscribe(() => {
        if (record.running) applyTarget(record, tickValue(record), true)
      }, { fast: true }),
    )
    return
  }
  const win = record.win
  if (win && typeof win.setInterval === "function") {
    record.tickKind = "interval"
    record.tickHandle = unrefHandle(
      win.setInterval(() => {
        if (!record.running) return
        applyTarget(record, tickValue(record), true)
      }, TICK_MS),
    )
    return
  }
  const arm = () => {
    if (!record.running) return
    const timeout = win && typeof win.setTimeout === "function" ? win.setTimeout.bind(win) : typeof setTimeout === "function" ? setTimeout : null
    if (!timeout) return
    record.tickKind = "timeout"
    record.tickHandle = unrefHandle(
      timeout(() => {
        record.tickHandle = null
        if (!record.running) return
        applyTarget(record, tickValue(record), true)
        arm()
      }, TICK_MS),
    )
  }
  arm()
}
function nextFallbackTime(record) {
  const time = record.frameTick * 16
  record.frameTick += 1
  return time
}
function requestFrame(record, callback) {
  const win = record.win
  if (win && typeof win.requestAnimationFrame === "function") {
    record.frameKind = "raf"
    record.frameHandle = unrefHandle(
      win.requestAnimationFrame((timestamp) => {
        record.frameHandle = null
        record.frameKind = null
        const time = typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : nextFallbackTime(record)
        callback(time)
      }),
    )
    return
  }
  const timeout = win && typeof win.setTimeout === "function" ? win.setTimeout.bind(win) : typeof setTimeout === "function" ? setTimeout : null
  if (!timeout) return
  record.frameKind = "timeout"
  record.frameHandle = unrefHandle(
    timeout(() => {
      record.frameHandle = null
      record.frameKind = null
      callback(nextFallbackTime(record))
    }, 16),
  )
}
function addClass(node, name) {
  if (!node) return
  if (node.classList && typeof node.classList.add === "function") {
    if (typeof node.classList.contains !== "function" || !node.classList.contains(name)) node.classList.add(name)
    return
  }
  const list = String(node.className || "").split(/\s+/).filter(Boolean)
  if (!list.includes(name)) node.className = [...list, name].join(" ")
}
function removeClass(node, name) {
  if (!node) return
  if (node.classList && typeof node.classList.remove === "function") {
    if (typeof node.classList.contains !== "function" || node.classList.contains(name)) node.classList.remove(name)
    return
  }
  const list = String(node.className || "").split(/\s+/).filter((entry) => entry !== name)
  node.className = list.join(" ")
}
function hasClass(node, name) {
  if (!node) return false
  if (node.classList && typeof node.classList.contains === "function") return node.classList.contains(name)
  return String(node.className || "").split(/\s+/).includes(name)
}
function setAttr(node, name, value) {
  if (node && typeof node.setAttribute === "function") node.setAttribute(name, value)
}
function removeAttr(node, name) {
  if (node && typeof node.removeAttribute === "function") node.removeAttribute(name)
}
function setTransform(node, value) {
  if (node && node.style) node.style.transform = value
}
function makeEl(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = String(text)
  return node
}
function clearChildren(element) {
  if (!element) return
  if (typeof element.replaceChildren === "function") {
    element.replaceChildren()
    return
  }
  if (typeof element.removeChild === "function") {
    while (element.firstChild) element.removeChild(element.firstChild)
  }
  if (Array.isArray(element.children)) element.children.length = 0
}
function mountChild(element, child) {
  if (!element) return
  if (typeof element.replaceChildren === "function") {
    element.replaceChildren(child)
    return
  }
  clearChildren(element)
  if (typeof element.appendChild === "function") element.appendChild(child)
}

function updateAttrs(record) {
  setAttr(record.element, "data-text", record.targetText)
  setAttr(record.element, "aria-label", record.targetText)
}

function paintPlainText(record, text) {
  record.displayText = text
  if (!record.textBinding && record.element) record.element.textContent = text
}

function renderStatic(record, text) {
  record.motion = null
  record.plan = null
  record.displayText = text
  if (!record.domReady) {
    paintPlainText(record, text)
    return
  }
  const doc = record.doc
  const part = makeEl(doc, "span", "tool-dur-part")
  for (const char of [...String(text)]) {
    const cell = makeEl(doc, "span", char === " " ? "tool-dur-cell tool-dur-space" : "tool-dur-cell")
    cell.appendChild(makeEl(doc, "span", "tool-dur-glyph", char))
    part.appendChild(cell)
  }
  mountChild(record.element, part)
}

function fixedCell(doc, char) {
  const cell = makeEl(doc, "span", "tool-dur-cell")
  cell.appendChild(makeEl(doc, "span", "tool-dur-glyph", char))
  return cell
}

function createWheelCell(doc) {
  const cell = makeEl(doc, "span", "tool-dur-cell tool-dur-rolling")
  const wheel = makeEl(doc, "span", "tool-dur-wheel")
  for (const char of WHEEL_DIGITS) wheel.appendChild(makeEl(doc, "span", "tool-dur-digit", char))
  cell.appendChild(wheel)
  setAttr(cell, "data-digit", "0")
  setAttr(cell, "data-offset", "0")
  return { cell, wheel, height: CELL_HEIGHT }
}

function parseSimpleText(text, kind) {
  if (kind === "ms") {
    const match = /^(\d+)ms$/.exec(text)
    return match ? { int: match[1], unit: "ms" } : null
  }
  if (kind === "decS") {
    const match = /^(\d+)\.(\d)s$/.exec(text)
    return match ? { int: match[1], unit: "s", dot: true } : null
  }
  if (kind === "intS") {
    const match = /^(\d+)s$/.exec(text)
    return match ? { int: match[1], unit: "s" } : null
  }
  if (kind === "min") {
    const match = /^(\d+)m(\d{2})s$/.exec(text)
    return match ? { lead: match[1], pad: match[2] } : null
  }
  if (kind === "hour") {
    const match = /^(\d+)h(\d{2})m$/.exec(text)
    return match ? { lead: match[1], pad: match[2] } : null
  }
  return null
}

function buildSimpleDigitsPlan(record, kind, fromText, toText, fromValue) {
  const from = parseSimpleText(fromText, kind)
  const to = parseSimpleText(toText, kind)
  if (!from || !to) return null
  const doc = record.doc
  const part = makeEl(doc, "span", "tool-dur-part")
  const descriptors = []
  const intDescriptors = []
  const scale = kind === "ms" ? 1 : 1000
  const intDigits = Math.max(from.int.length, to.int.length, 1)
  for (let index = 0; index < intDigits; index += 1) {
    const place = 10 ** (intDigits - 1 - index)
    const coord = (value) => value / scale / place
    const wheel = createWheelCell(doc)
    const descriptor = {
      type: "digit",
      group: "int",
      cell: wheel.cell,
      wheel: wheel.wheel,
      height: wheel.height,
      coord,
      startCoord: Math.floor(coord(fromValue)),
    }
    intDescriptors.push(descriptor)
    descriptors.push(descriptor)
    part.appendChild(wheel.cell)
  }
  if (to.dot) {
    const dotCell = fixedCell(doc, ".")
    descriptors.push({ type: "text", char: ".", cell: dotCell })
    part.appendChild(dotCell)
    const coord = (value) => value / scale / 0.1
    const wheel = createWheelCell(doc)
    descriptors.push({
      type: "digit",
      group: "frac",
      cell: wheel.cell,
      wheel: wheel.wheel,
      height: wheel.height,
      coord,
      startCoord: Math.floor(coord(fromValue)),
    })
    part.appendChild(wheel.cell)
  }
  for (const char of to.unit) {
    const cell = fixedCell(doc, char)
    descriptors.push({ type: "text", char, cell })
    part.appendChild(cell)
  }
  mountChild(record.element, part)
  return { descriptors, intDescriptors, part }
}

function buildGroupedDigitsPlan(record, kind, fromText, toText, fromValue) {
  const from = parseSimpleText(fromText, kind)
  const to = parseSimpleText(toText, kind)
  if (!from || !to) return null
  const doc = record.doc
  const part = makeEl(doc, "span", "tool-dur-part")
  const descriptors = []
  for (const char of to.lead) {
    const cell = fixedCell(doc, char)
    descriptors.push({ type: "text", char, cell })
    part.appendChild(cell)
  }
  const leadUnit = kind === "min" ? "m" : "h"
  const leadCell = fixedCell(doc, leadUnit)
  descriptors.push({ type: "text", char: leadUnit, cell: leadCell })
  part.appendChild(leadCell)
  const base = kind === "min" ? 60000 : 3600000
  const leadValue = kind === "min" ? Number(to.lead) : Number(to.lead)
  const baseCoord = (value) => value / base - leadValue
  for (const place of [10, 1]) {
    const coord = (value) => (baseCoord(value) * 60) / place
    const wheel = createWheelCell(doc)
    descriptors.push({
      type: "digit",
      group: "pad",
      cell: wheel.cell,
      wheel: wheel.wheel,
      height: wheel.height,
      coord,
      startCoord: Math.floor(coord(fromValue)),
    })
    part.appendChild(wheel.cell)
  }
  const tailUnit = kind === "min" ? "s" : "m"
  const tailCell = fixedCell(doc, tailUnit)
  descriptors.push({ type: "text", char: tailUnit, cell: tailCell })
  part.appendChild(tailCell)
  mountChild(record.element, part)
  return { descriptors, intDescriptors: [], part }
}

function buildDigitsPlan(record, fromText, toText, fromValue) {
  const kind = formatKind(toText)
  if (kind === "ms" || kind === "decS" || kind === "intS") return buildSimpleDigitsPlan(record, kind, fromText, toText, fromValue)
  if (kind === "min" || kind === "hour") return buildGroupedDigitsPlan(record, kind, fromText, toText, fromValue)
  return null
}

function fillFormatLayer(doc, layer, text) {
  const glyphs = []
  for (const char of [...String(text)]) {
    const cell = makeEl(doc, "span", "tool-dur-cell tool-dur-rolling")
    const glyph = makeEl(doc, "span", "tool-dur-glyph", char)
    cell.appendChild(glyph)
    layer.appendChild(cell)
    glyphs.push(glyph)
  }
  return glyphs
}

function buildFormatPlan(record, fromText, toText) {
  const doc = record.doc
  const part = makeEl(doc, "span", "tool-dur-part tool-dur-format-rolling")
  const oldLayer = makeEl(doc, "span", "tool-dur-roll-layer tool-dur-roll-old")
  const newLayer = makeEl(doc, "span", "tool-dur-roll-layer tool-dur-roll-new")
  const oldGlyphs = fillFormatLayer(doc, oldLayer, fromText)
  const newGlyphs = fillFormatLayer(doc, newLayer, toText)
  part.appendChild(oldLayer)
  part.appendChild(newLayer)
  mountChild(record.element, part)
  return { fromText, toText, oldGlyphs, newGlyphs, height: CELL_HEIGHT }
}

function updateFormatFrame(record, plan, fromValue, toValue, eased) {
  const up = toValue >= fromValue
  const height = plan.height
  const oldY = up ? -height * eased : height * eased
  const newY = up ? height * (1 - eased) : -height * (1 - eased)
  for (const glyph of plan.oldGlyphs) setTransform(glyph, `translateY(${oldY.toFixed(4)}px)`)
  for (const glyph of plan.newGlyphs) setTransform(glyph, `translateY(${newY.toFixed(4)}px)`)
  record.displayText = eased < 0.5 ? plan.fromText : plan.toText
}

function digitMod10(value) {
  return ((value % 10) + 10) % 10
}

function updateDigitFrame(record, plan, value) {
  const hidden = new Set()
  if (plan.intDescriptors.length > 0) {
    let first = plan.intDescriptors.findIndex((desc) => desc.rendered !== "0")
    if (first < 0) first = Math.max(0, plan.intDescriptors.length - 1)
    for (let index = 0; index < first; index += 1) hidden.add(plan.intDescriptors[index])
  }
  let text = ""
  let intIndex = 0
  for (const desc of plan.descriptors) {
    if (desc.type === "text") {
      text += desc.char
      continue
    }
    const coord = desc.coord(value)
    const rendered = String(digitMod10(Math.floor(coord + 1e-9)))
    desc.rendered = rendered
    if (desc.group === "int") {
      if (intIndex < hidden.size) addClass(desc.cell, "tool-dur-empty")
      else removeClass(desc.cell, "tool-dur-empty")
      intIndex += 1
      if (!hidden.has(desc)) {
        setDigit(desc, coord, rendered)
        text += rendered
      }
      continue
    }
    setDigit(desc, coord, rendered)
    text += rendered
  }
  record.displayText = text
}

function setDigit(desc, coord, rendered) {
  const shift = digitMod10(coord) + 10
  setTransform(desc.wheel, `translateY(${(-shift * desc.height).toFixed(4)}px)`)
  setAttr(desc.cell, "data-digit", rendered)
  setAttr(desc.cell, "data-offset", (coord - desc.startCoord).toFixed(6))
}

function startTween(record, fromValue, toValue, fromText, toText, formatSwitch) {
  stopMotion(record)
  const token = record.token
  let mode = formatSwitch ? "format" : "digits"
  let plan = mode === "digits" ? buildDigitsPlan(record, fromText, toText, fromValue) : null
  if (!plan) {
    mode = "format"
    plan = buildFormatPlan(record, fromText, toText)
  }
  const duration = mode === "format" ? SPEED_FORMAT_MS : tweenDuration(toValue - fromValue)
  const motion = { token, fromValue, toValue, fromText, toText, duration, startedAt: null, mode, plan }
  record.motion = motion
  record.plan = mode === "digits" ? plan : null
  record.displayValue = fromValue
  if (mode === "format") updateFormatFrame(record, plan, fromValue, toValue, 0)
  else updateDigitFrame(record, plan, fromValue)
  const step = (timestamp) => {
    if (record.token !== token || record.motion !== motion) return
    if (motion.startedAt === null) motion.startedAt = timestamp
    const elapsed = Math.max(0, timestamp - motion.startedAt)
    if (elapsed >= motion.duration) {
      record.motion = null
      record.plan = null
      record.displayValue = toValue
      renderStatic(record, toText)
      return
    }
    const progress = Math.min(1, Math.max(0, elapsed / motion.duration))
    const eased = easeOutCubic(progress)
    const current = motion.fromValue + (motion.toValue - motion.fromValue) * eased
    record.displayValue = current
    if (motion.mode === "format") updateFormatFrame(record, motion.plan, motion.fromValue, motion.toValue, eased)
    else updateDigitFrame(record, motion.plan, current)
    requestFrame(record, step)
  }
  requestFrame(record, step)
}

function applyTarget(record, ms, animate) {
  const value = normalizeValue(ms)
  if (value === null) {
    stopMotion(record)
    record.targetValue = null
    record.targetText = "—"
    record.displayValue = null
    updateAttrs(record)
    renderStatic(record, "—")
    return
  }
  const targetText = formatToolDuration(value)
  const previousValue = record.displayValue
  record.targetValue = value
  record.targetText = targetText
  updateAttrs(record)
  if (previousValue === null) {
    stopMotion(record)
    record.displayValue = value
    renderStatic(record, targetText)
    return
  }
  const animateOn = animate === true && !reducedMotion(record.win) && record.domReady === true
  if (!animateOn) {
    stopMotion(record)
    record.displayValue = value
    renderStatic(record, targetText)
    return
  }
  const fromText = formatToolDuration(Math.round(previousValue))
  if (fromText === targetText || value === previousValue) {
    stopMotion(record)
    record.displayValue = value
    renderStatic(record, targetText)
    return
  }
  const formatSwitch = needsFormatSwitch(previousValue, value, fromText, targetText)
  startTween(record, previousValue, value, fromText, targetText, formatSwitch)
}

function startLocal(record, initialElapsedMs) {
  stopTick(record)
  stopMotion(record)
  record.hasTimed = true
  const offset = normalizeValue(initialElapsedMs) ?? 0
  const start = record.now()
  record.startAt = (Number.isFinite(start) ? start : 0) - offset
  const initialValue = Math.round(offset)
  const initialText = formatToolDuration(initialValue)
  record.targetValue = initialValue
  record.targetText = initialText
  record.displayValue = initialValue
  updateAttrs(record)
  renderStatic(record, initialText)
  record.running = true
  scheduleTick(record)
}

function finishLocal(record, ms, options) {
  stopTick(record)
  const animate = options && options.animate === false ? false : true
  const value = normalizeValue(ms)
  if (value === null) {
    stopMotion(record)
    record.targetValue = null
    record.targetText = "—"
    record.displayValue = null
    updateAttrs(record)
    renderStatic(record, "—")
    return
  }
  const targetText = formatToolDuration(value)
  const previousValue = record.displayValue
  const canAnimate = animate && record.hasTimed === true && previousValue !== null && !reducedMotion(record.win) && record.domReady === true
  record.targetValue = value
  record.targetText = targetText
  updateAttrs(record)
  if (!canAnimate) {
    stopMotion(record)
    record.displayValue = value
    renderStatic(record, targetText)
    return
  }
  const fromText = formatToolDuration(Math.round(previousValue))
  if (fromText === targetText || value === previousValue) {
    stopMotion(record)
    record.displayValue = value
    renderStatic(record, targetText)
    return
  }
  const formatSwitch = needsFormatSwitch(previousValue, value, fromText, targetText)
  startTween(record, previousValue, value, fromText, targetText, formatSwitch)
}

function setStatic(record, ms) {
  stopTick(record)
  stopMotion(record)
  record.hasTimed = false
  const value = normalizeValue(ms)
  if (value === null) {
    record.targetValue = null
    record.targetText = "—"
    record.displayValue = null
    updateAttrs(record)
    renderStatic(record, "—")
    return
  }
  const text = formatToolDuration(value)
  record.targetValue = value
  record.targetText = text
  record.displayValue = value
  updateAttrs(record)
  renderStatic(record, text)
}

function stopAll(record) {
  stopTick(record)
  stopMotion(record)
}

function findTextDescriptor(element) {
  let owner = element
  let descriptor = null
  while (owner && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(owner, "textContent")
    owner = Object.getPrototypeOf(owner)
  }
  return descriptor
}

function bindText(element, record) {
  const descriptor = findTextDescriptor(element)
  if (!descriptor || descriptor.configurable === false) return null
  let rawGet
  let rawSet
  if (typeof descriptor.get === "function" && typeof descriptor.set === "function") {
    rawGet = () => descriptor.get.call(element)
    rawSet = (value) => descriptor.set.call(element, value)
  } else if ("value" in descriptor) {
    let rawValue = descriptor.value
    rawGet = () => rawValue
    rawSet = (value) => {
      rawValue = String(value)
    }
  } else {
    return null
  }
  const own = Object.prototype.hasOwnProperty.call(element, "textContent")
  Object.defineProperty(element, "textContent", {
    configurable: true,
    enumerable: descriptor.enumerable === true,
    get() {
      return record.displayText
    },
    set(value) {
      if (record.destroyed) {
        rawSet(String(value))
        return
      }
      applyTextAssignment(record, String(value))
    },
  })
  return { descriptor, own, rawGet, rawSet }
}

function unbindText(record) {
  const binding = record.textBinding
  if (!binding) return
  record.textBinding = null
  try {
    binding.rawSet("")
  } catch {}
  clearChildren(record.element)
  if (binding.own) {
    const restored = { ...binding.descriptor }
    if ("value" in restored) restored.value = ""
    Object.defineProperty(record.element, "textContent", restored)
  } else {
    delete record.element.textContent
  }
}

function applyTextAssignment(record, text) {
  stopTick(record)
  stopMotion(record)
  record.hasTimed = false
  const value = parseFormattedMs(text)
  record.targetValue = value
  record.targetText = text
  record.displayValue = value
  updateAttrs(record)
  renderStatic(record, text)
}

function destroyRecord(record) {
  stopTick(record)
  stopMotion(record)
  record.destroyed = true
  record.motion = null
  record.plan = null
  record.targetValue = null
  record.targetText = ""
  record.displayValue = null
  record.displayText = ""
  removeAttr(record.element, "data-text")
  removeAttr(record.element, "aria-label")
  if (record.textBinding) {
    unbindText(record)
    return
  }
  clearChildren(record.element)
  if (record.element) record.element.textContent = ""
}

export function createToolDuration(element, options = {}) {
  if (!element) return null
  const nowSource = options && typeof options.now === "function" ? options.now : () => Date.now()
  const ticker =
    options && options.ticker && typeof options.ticker.subscribe === "function" ? options.ticker : null
  const record = {
    element,
    win: resolveWindow(options),
    doc: resolveDocument(options, element),
    ticker,
    now: () => {
      const value = Number(nowSource())
      return Number.isFinite(value) ? value : 0
    },
    targetValue: null,
    targetText: "—",
    displayValue: null,
    displayText: "—",
    running: false,
    hasTimed: false,
    startAt: 0,
    token: 0,
    tickHandle: null,
    tickKind: null,
    frameHandle: null,
    frameKind: null,
    frameTick: 0,
    motion: null,
    plan: null,
    destroyed: false,
    textBinding: null,
    domReady: false,
  }
  record.textBinding = bindText(element, record)
  record.domReady = Boolean(record.doc && record.textBinding)
  updateAttrs(record)
  renderStatic(record, "—")
  return {
    element,
    start(initialElapsedMs = 0) {
      if (!record.destroyed) startLocal(record, initialElapsedMs)
    },
    finish(ms, finishOptions = {}) {
      if (!record.destroyed) finishLocal(record, ms, finishOptions)
    },
    set(ms) {
      if (!record.destroyed) setStatic(record, ms)
    },
    setTarget(ms, targetOptions = {}) {
      if (record.destroyed) return
      stopTick(record)
      const animate = targetOptions && targetOptions.animate === false ? false : true
      applyTarget(record, ms, animate)
    },
    stop() {
      stopAll(record)
    },
    destroy() {
      if (!record.destroyed) destroyRecord(record)
    },
    get text() {
      return record.targetText
    },
    get value() {
      return record.targetValue
    },
    get running() {
      return record.running
    },
  }
}

export { formatToolDuration }
