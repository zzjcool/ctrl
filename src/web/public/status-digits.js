import { SPEED_FORMAT_MS, SPEED_UNIT, assignTimelineDurations, buildSpeedUnits, updateRollFrame } from "./status-speed-roll.js"
import { cancelRecordAnimations, finishCompositorRecord, startCompositorWheels } from "./roll-motion.js"

const DIGIT_ROLL_MS = 300
const STATUS_SAMPLE_MS = 1000
const MIN_TWEEN_MS = 300
const MAX_TWEEN_MS = 700
const COMPACT_LAYOUT_KEY = "5"
const WHEEL_DIGITS = "012345678901234567890123456789"
const FALLBACK_STEP_PX = 18

const records = new WeakMap()

const speedRollKit = {
  makeCell,
  setCellRolling,
  mountChildren,
  numberKind,
  parseNumberValue,
  lengthKey,
  compactLayoutKey: COMPACT_LAYOUT_KEY,
  easeOutCubic,
  cellHeightPx,
  fallbackStepPx: FALLBACK_STEP_PX,
}

function isDigit(char) { return typeof char === "string" && char.length === 1 && char >= "0" && char <= "9" }

const positiveIntOf = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 1)

const markVisual = (node, accessible) => { if (accessible && node && typeof node.setAttribute === "function") node.setAttribute("aria-hidden", "true") }

function syncAccessible(element, record, text) {
  if (record.accessible && element && typeof element.setAttribute === "function") { element.setAttribute("role", "img"); element.setAttribute("aria-label", text) }
}

function reduceMotion(win) {
  if (!win || typeof win.matchMedia !== "function") return false
  return Boolean(win.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true)
}

const resolveWindow = (options) => (options && options.window ? options.window : typeof window !== "undefined" ? window : globalThis)

function resolveDocument(options, element) {
  if (options && options.document) return options.document
  if (element && element.ownerDocument) return element.ownerDocument
  return typeof document !== "undefined" ? document : null
}

function rememberTimer(win, record) {
  if (record.timer !== null && record.timer !== undefined) {
    if (win && typeof win.clearTimeout === "function") win.clearTimeout(record.timer)
    else if (typeof clearTimeout === "function") clearTimeout(record.timer)
  }
  record.timer = null
}

function cancelFrame(win, record) {
  if (record.frameId !== null && record.frameId !== undefined) {
    if (record.frameKind === "raf" && win && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(record.frameId)
    else if (win && typeof win.clearTimeout === "function") win.clearTimeout(record.frameId)
    else if (typeof clearTimeout === "function") clearTimeout(record.frameId)
    record.frameId = null
    record.frameKind = null
  }
}

function stopMotion(win, record) {
  cancelFrame(win, record); rememberTimer(win, record)
  record.tweenActive = false; record.settling = false
  record.tweenToken += 1; cancelRecordAnimations(record)
  record.plan = null; record.timeline = null; record.activeUnit = null; record.rollPlan = null
}

function nextFallbackTick(record) { const tick = record.frameTick; record.frameTick += 1; return tick * 16 }

function requestFrame(win, record, callback) {
  if (win && typeof win.requestAnimationFrame === "function") {
    record.frameKind = "raf"
    record.frameId = win.requestAnimationFrame((timestamp) => {
      record.frameId = null
      record.frameKind = null
      const time = typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : nextFallbackTick(record)
      callback(time)
    })
    return
  }
  if (win && typeof win.setTimeout === "function") {
    record.frameKind = "timeout"
    record.frameId = win.setTimeout(() => {
      record.frameId = null
      record.frameKind = null
      callback(nextFallbackTick(record))
    }, 16)
    return
  }
  if (typeof setTimeout === "function") {
    record.frameKind = "timeout"
    record.frameId = setTimeout(() => {
      record.frameId = null
      record.frameKind = null
      callback(nextFallbackTick(record))
    }, 16)
  }
}

function lengthKey(text) {
  return String(Math.max(1, Math.min(8, text.length)))
}

function splitText(text) {
  if (text.endsWith("%")) return { number: text.slice(0, -1), space: "", unit: "%" }
  const space = text.indexOf(" ")
  if (space < 0) return { number: text, space: "", unit: "" }
  return { number: text.slice(0, space), space: " ", unit: text.slice(space + 1) }
}
function parseNumberValue(text) {
  const cleaned = text.trim().replace(/,/g, "")
  const match = /^(-?\d+(?:\.\d+)?)([kKmM]?)$/.exec(cleaned)
  if (!match) return null
  const base = Number(match[1])
  if (!Number.isFinite(base)) return null
  const suffix = match[2].toLowerCase()
  if (suffix === "k") return base * 1000
  if (suffix === "m") return base * 1000000
  return base
}

function mod10(value) {
  return ((value % 10) + 10) % 10
}

function numberKind(numberText) {
  if (/^\d+\.\d+k$/.test(numberText)) return "decK"
  if (/^\d+k$/.test(numberText)) return "intK"
  return "plain"
}

function scaleCoord(value, mode) {
  if (mode === "decK") return value / 100
  if (mode === "intK") return value / 1000
  return value
}

function planDigitCount(mode, fromU, toU) {
  const maxU = Math.max(Math.abs(fromU), Math.abs(toU))
  const digits = String(Math.max(0, maxU)).length
  if (mode === "decK") return Math.max(2, digits)
  return Math.max(1, digits)
}

function tweenDuration(delta) {
  const scaled = MIN_TWEEN_MS + Math.log10(Math.max(1, Math.abs(delta))) * 150
  return Math.round(Math.min(MAX_TWEEN_MS, Math.max(MIN_TWEEN_MS, scaled)))
}

function easeOutCubic(progress) {
  const t = Math.min(1, Math.max(0, progress))
  const remaining = 1 - t
  return 1 - remaining * remaining * remaining
}

function placeCoordinate(fromU, toU, place, startCoord, value) {
  if (toU >= fromU) {
    const first = Math.ceil(fromU / place) * place
    const last = Math.floor(toU / place) * place
    if (value <= first) {
      if (first === fromU) return startCoord
      const span = first - fromU
      const s = Math.min(1, Math.max(0, (value - fromU) / span))
      if (first === last) return startCoord + s
      const k = Math.min(1, span / place)
      return startCoord + (2 - k) * s + (k - 1) * s * s
    }
    if (value >= last) return Math.floor(toU / place)
    return value / place
  }
  const first = Math.floor(fromU / place) * place
  const last = Math.ceil(toU / place) * place
  if (value >= first) return startCoord
  if (value <= last) {
    const endCoord = Math.floor(toU / place)
    if (last === toU) return endCoord
    const span = last - toU
    const s = Math.min(1, Math.max(0, (last - value) / span))
    if (first === last) return endCoord + 1 - s
    const k = Math.min(1, span / place)
    const blend = k * s + (1 - k) * s * s
    return endCoord + 1 - blend
  }
  return value / place
}

function mountChildren(element, fragment) {
  if (typeof element.replaceChildren === "function") {
    element.replaceChildren(fragment)
    return
  }
  while (element.firstChild) element.removeChild(element.firstChild)
  element.appendChild(fragment)
}

function makeCell(doc, char, extraClass) {
  const cell = doc.createElement("span")
  cell.className = extraClass ? `num-cell ${extraClass}` : "num-cell"
  const glyph = doc.createElement("span")
  glyph.className = "num-glyph"
  glyph.textContent = char
  cell.appendChild(glyph)
  if (isDigit(char) && typeof cell.setAttribute === "function") {
    cell.setAttribute("data-digit", char)
    cell.setAttribute("data-offset", "0")
  }
  return cell
}

function cellHeightPx(cell) {
  const rect = cell && typeof cell.getBoundingClientRect === "function" ? cell.getBoundingClientRect() : null
  const height = rect ? Number(rect.height) : 0
  return Number.isFinite(height) && height > 0 ? height : FALLBACK_STEP_PX
}

function makeWheelCell(doc, direction) {
  const cell = doc.createElement("span")
  cell.className = "num-cell"
  if (typeof cell.setAttribute === "function") cell.setAttribute("data-dir", direction)
  const wheelEl = doc.createElement("span")
  wheelEl.className = "num-wheel"
  for (const digit of WHEEL_DIGITS) {
    const digitEl = doc.createElement("span")
    digitEl.className = "num-digit"
    digitEl.textContent = digit
    wheelEl.appendChild(digitEl)
  }
  cell.appendChild(wheelEl)
  return { cell, wheelEl, height: FALLBACK_STEP_PX }
}

function addTextCell(part, descriptors, doc, char) {
  const cell = makeCell(doc, char, "")
  descriptors.push({ kind: "text", char, cell })
  part.appendChild(cell)
}

function addDigitCell(part, descriptors, doc, record, place, fromU, toU) {
  const fromFloor = Math.floor(fromU / place)
  const toFloor = Math.floor(toU / place)
  const steps = toFloor - fromFloor
  const digit = mod10(fromFloor)
  if (steps !== 0) {
    const wheel = makeWheelCell(doc, record.tweenDirection)
    descriptors.push({ kind: "digit", cell: wheel.cell, wheelEl: wheel.wheelEl, place, moving: true, startCoord: fromFloor, fromU, toU, steps, height: wheel.height, duration: record.tweenDuration, digit: "", rendered: digit })
    part.appendChild(wheel.cell)
    return
  }
  const glyph = String(digit)
  const cell = makeCell(doc, glyph, "")
  descriptors.push({ kind: "digit", cell, wheelEl: null, place, moving: false, startCoord: fromFloor, fromU, toU, steps: 0, height: FALLBACK_STEP_PX, duration: record.tweenDuration, digit: glyph, rendered: glyph })
  part.appendChild(cell)
}

function buildPlan(element, record, doc) {
  const mode = record.tweenPlanMode
  const maxDigits = record.tweenMaxDigits
  const fromU = record.tweenFromU
  const toU = record.tweenToU
  const descriptors = []
  const fragment = doc.createDocumentFragment()
  const part = doc.createElement("span")
  part.className = "num-part"
  markVisual(part, record.accessible)
  const compacts = mode === "decK" || mode === "intK"
  if (compacts && typeof part.setAttribute === "function") part.setAttribute("data-compact", "true")
  for (let index = 0; index < maxDigits; index += 1) {
    if (mode === "decK" && index === maxDigits - 1) addTextCell(part, descriptors, doc, ".")
    const place = 10 ** (maxDigits - 1 - index)
    addDigitCell(part, descriptors, doc, record, place, fromU, toU)
  }
  if (mode === "decK" || mode === "intK") addTextCell(part, descriptors, doc, "k")
  fragment.appendChild(part)
  const context = record.tweenContext
  if (context.space.length > 0) fragment.appendChild(makeCell(doc, " ", "is-space"))
  if (context.unit.length > 0) {
    const unit = doc.createElement("span")
    unit.className = "num-unit"
    for (const char of [...context.unit]) unit.appendChild(makeCell(doc, char, "is-unit"))
    fragment.appendChild(unit)
  }
  mountChildren(element, fragment)
  const layoutLen = compacts ? COMPACT_LAYOUT_KEY : lengthKey("0".repeat(Math.max(1, maxDigits)))
  record.plan = { mode, maxDigits, descriptors, part, context, layoutLen }
}

function setCellEmpty(cell, empty) {
  if (!cell.classList || typeof cell.classList.contains !== "function") return
  if (empty && !cell.classList.contains("is-empty")) cell.classList.add("is-empty")
  if (!empty && cell.classList.contains("is-empty")) cell.classList.remove("is-empty")
}

function setCellRolling(cell, rolling) {
  if (!cell.classList || typeof cell.classList.contains !== "function") return
  if (rolling && !cell.classList.contains("is-rolling")) cell.classList.add("is-rolling")
  if (!rolling && cell.classList.contains("is-rolling")) cell.classList.remove("is-rolling")
}

function updateDigitCell(desc, elapsed) {
  if (!desc.moving) {
    if (typeof desc.cell.setAttribute === "function") {
      desc.cell.setAttribute("data-digit", desc.digit)
      desc.cell.setAttribute("data-offset", "0")
    }
    return desc.digit
  }
  const duration = desc.duration <= 0 ? 1 : desc.duration
  const progress = Math.min(1, Math.max(0, elapsed / duration))
  const eased = easeOutCubic(progress)
  const value = desc.fromU + (desc.toU - desc.fromU) * eased
  const coord = placeCoordinate(desc.fromU, desc.toU, desc.place, desc.startCoord, value)
  const digit = String(mod10(Math.floor(coord + 1e-9)))
  const t = mod10(coord) + 10
  if (desc.wheelEl.style) desc.wheelEl.style.transform = `translateY(${(-t * desc.height).toFixed(4)}px)`
  if (typeof desc.cell.setAttribute === "function") {
    desc.cell.setAttribute("data-digit", digit)
    desc.cell.setAttribute("data-offset", (coord - desc.startCoord).toFixed(6))
  }
  setCellRolling(desc.cell, true)
  return digit
}

function updatePlanFrame(element, record, elapsed, doc) {
  const plan = record.plan
  const digitDescs = []
  for (const desc of plan.descriptors) {
    if (desc.kind === "text") continue
    desc.rendered = updateDigitCell(desc, elapsed)
    digitDescs.push(desc)
  }
  let first = digitDescs.findIndex((desc) => desc.rendered !== "0")
  if (first < 0) first = Math.max(0, digitDescs.length - 1)
  if (record.padZeros) first = 0
  if (plan.mode === "decK") {
    const integerDigits = Math.max(1, digitDescs.length - 1)
    if (first > integerDigits - 1) first = integerDigits - 1
  }
  let digitIndex = 0
  let visible = ""
  for (const desc of plan.descriptors) {
    if (desc.kind === "text") {
      visible += desc.char
      continue
    }
    const hidden = digitIndex < first
    desc.hidden = hidden
    setCellEmpty(desc.cell, hidden)
    digitIndex += 1
    if (!hidden) visible += desc.rendered
  }
  const key = plan.layoutLen
  if (typeof element.setAttribute === "function") element.setAttribute("data-len", key)
  if (typeof plan.part.setAttribute === "function") plan.part.setAttribute("data-len", key)
  const context = plan.context
  record.displayText = context.space.length > 0 ? `${visible} ${context.unit}` : visible
  const parsed = parseNumberValue(visible)
  if (parsed !== null) record.displayValue = parsed
}

function measurePlanHeights(record) {
  for (const desc of record.plan.descriptors) if (desc.kind === "digit" && desc.moving) desc.height = cellHeightPx(desc.cell)
}

function updateNumericFrame(element, record, elapsed, doc) {
  if (!record.plan || record.plan.mode !== record.tweenPlanMode) { buildPlan(element, record, doc); measurePlanHeights(record) }
  updatePlanFrame(element, record, elapsed, doc)
}

function renderStatic(element, text, record, doc) {
  const parts = splitText(text)
  const kind = numberKind(parts.number)
  const compact = kind === "decK" || kind === "intK"
  const key = compact ? COMPACT_LAYOUT_KEY : lengthKey(parts.number)
  if (typeof element.setAttribute === "function") element.setAttribute("data-len", key)
  const fragment = doc.createDocumentFragment()
  const part = doc.createElement("span")
  part.className = "num-part"
  markVisual(part, record.accessible)
  if (compact && typeof part.setAttribute === "function") part.setAttribute("data-compact", "true")
  if (typeof part.setAttribute === "function") part.setAttribute("data-len", key)
  for (const char of parts.number) part.appendChild(makeCell(doc, char, ""))
  fragment.appendChild(part)
  if (parts.space.length > 0) fragment.appendChild(makeCell(doc, " ", "is-space"))
  if (parts.unit.length > 0) {
    const unit = doc.createElement("span")
    unit.className = "num-unit"
    for (const char of [...parts.unit]) unit.appendChild(makeCell(doc, char, "is-unit"))
    fragment.appendChild(unit)
  }
  mountChildren(element, fragment)
  record.displayText = text
  record.plan = null
  syncAccessible(element, record, text)
}

function finishTween(element, record, doc, win) {
  const target = record.targetText
  const value = record.tweenTo
  updateNumericFrame(element, record, record.tweenDuration, doc)
  record.settling = true
  const token = record.tweenToken
  requestFrame(win, record, () => {
    if (token !== record.tweenToken || record.settling !== true) return
    record.settling = false
    record.tweenActive = false
    record.tweenStart = null
    renderStatic(element, target, record, doc)
    record.displayValue = value
  })
}

function renderTimelineFrame(element, record, elapsed, doc) {
  const timeline = record.timeline
  if (!timeline) return
  let unit = timeline.units[timeline.units.length - 1]
  for (const candidate of timeline.units) {
    if (elapsed < candidate.end - 0.0001) {
      unit = candidate
      break
    }
  }
  if (!unit) return
  if (record.activeUnit !== unit) {
    record.activeUnit = unit
    record.plan = null
    record.rollPlan = null
    if (unit.type === "count") {
      record.tweenPlanMode = unit.mode
      record.tweenFromU = unit.mode === "decK" ? Math.floor(unit.a / 100) : Math.round(scaleCoord(unit.a, unit.mode))
      record.tweenToU = unit.mode === "decK" ? Math.round(unit.b / 100) : Math.round(scaleCoord(unit.b, unit.mode))
      record.tweenMaxDigits = planDigitCount(unit.mode, record.tweenFromU, record.tweenToU)
      record.tweenDuration = unit.dur
    }
  }
  const local = unit.dur <= 0 ? 1 : Math.min(1, Math.max(0, (elapsed - unit.start) / unit.dur))
  if (unit.type === "roll") {
    updateRollFrame(speedRollKit, element, record, unit, local, doc)
    return
  }
  updateNumericFrame(element, record, local * unit.dur, doc)
}

function finishTimeline(element, record, doc, win) {
  const target = record.targetText
  const value = record.tweenTo
  if (record.timeline) renderTimelineFrame(element, record, record.timeline.total, doc)
  record.settling = true
  const token = record.tweenToken
  requestFrame(win, record, () => {
    if (token !== record.tweenToken || record.settling !== true) return
    record.settling = false
    record.tweenActive = false
    record.tweenStart = null
    record.timeline = null
    record.activeUnit = null
    record.rollPlan = null
    renderStatic(element, target, record, doc)
    record.displayValue = value
  })
}

function startSpeedTimeline(element, record, target, oldText, oldValue, newValue, fromKind, toKind, direction, doc, win) {
  const units = buildSpeedUnits(oldValue, newValue, fromKind, toKind)
  if (units.length === 0) {
    renderStatic(element, target, record, doc)
    record.displayValue = newValue
    return
  }
  const duration = units.some((unit) => unit.type === "roll") ? SPEED_FORMAT_MS : tweenDuration(newValue - oldValue)
  const total = assignTimelineDurations(units, duration)
  const token = record.tweenToken
  record.tweenActive = true
  record.settling = false
  record.tweenDirection = direction
  record.tweenFrom = oldValue
  record.tweenTo = newValue
  record.tweenStart = null
  record.frameTick = 0
  record.tweenDuration = total
  record.timeline = { units, total }
  record.activeUnit = null
  record.plan = null
  record.rollPlan = null
  record.fromKind = fromKind
  record.toKind = toKind
  const step = (timestamp) => {
    if (token !== record.tweenToken || !record.tweenActive) return
    if (record.tweenStart === null) record.tweenStart = timestamp
    const elapsed = Math.max(0, timestamp - record.tweenStart)
    if (elapsed >= total) {
      finishTimeline(element, record, doc, win)
      return
    }
    renderTimelineFrame(element, record, elapsed, doc)
    requestFrame(win, record, step)
  }
  requestFrame(win, record, step)
}

function startTween(element, record, target, oldText, oldValue, newValue, direction, doc, win) {
  const oldKind = numberKind(splitText(oldText).number)
  const newKind = numberKind(splitText(target).number)
  const planMode =
    oldKind === "plain" && newKind === "plain"
      ? "plain"
      : oldKind === "intK" && newKind === "intK"
        ? "intK"
        : oldKind === "decK" && newKind === "decK"
          ? "decK"
          : "decK"
  const fromU = planMode === "decK" ? Math.floor(oldValue / 100) : Math.round(scaleCoord(oldValue, planMode))
  let toU = planMode === "decK" ? Math.round(newValue / 100) : Math.round(scaleCoord(newValue, planMode))
  if (planMode === "decK" && newKind === "plain") {
    const rounded = Math.round(newValue / 100)
    toU = rounded === fromU ? Math.floor(newValue / 100) : rounded
  }
  const maxDigits = Math.max(planDigitCount(planMode, fromU, toU), record.minDigits)
  const duration = tweenDuration(newValue - oldValue)
  const token = record.tweenToken
  record.tweenActive = true
  record.settling = false
  record.tweenDirection = direction
  record.tweenFrom = oldValue
  record.tweenTo = newValue
  record.tweenStart = null
  record.frameTick = 0
  record.tweenDuration = duration
  record.tweenPlanMode = planMode
  record.tweenFromU = fromU
  record.tweenToU = toU
  record.tweenMaxDigits = maxDigits
  record.fromKind = oldKind
  record.toKind = newKind
  record.plan = null
  if (typeof element.animate === "function") {
    buildPlan(element, record, doc)
    updatePlanFrame(element, record, 0, doc)
    const animations = startCompositorWheels(record)
    if (animations !== null) {
      const current = record.tweenToken
      Promise.all(animations.map((animation) => animation.finished.catch(() => null))).then(() => {
        if (current !== record.tweenToken || !record.tweenActive) return
        finishCompositorRecord(record, () => renderStatic(element, record.targetText, record, doc))
      })
      return
    }
    measurePlanHeights(record)
  }
  const step = (timestamp) => {
    if (token !== record.tweenToken || !record.tweenActive) return
    if (record.tweenStart === null) record.tweenStart = timestamp
    const elapsed = Math.max(0, timestamp - record.tweenStart)
    if (elapsed >= record.tweenDuration) {
      finishTween(element, record, doc, win)
      return
    }
    updateNumericFrame(element, record, elapsed, doc)
    requestFrame(win, record, step)
  }
  requestFrame(win, record, step)
}

function applyTarget(element, nextText, record, animate, doc, win) {
  const target = String(nextText)
  const oldText = typeof record.displayText === "string" ? record.displayText : ""
  const liveValue = record.tweenActive && typeof record.displayValue === "number" && Number.isFinite(record.displayValue) ? record.displayValue : null
  stopMotion(win, record)
  let oldValue = parseNumberValue(splitText(oldText).number)
  if (oldValue !== null && liveValue !== null) oldValue = liveValue
  const newValue = parseNumberValue(splitText(target).number)
  record.targetText = target
  syncAccessible(element, record, target)
  if (oldValue !== null && newValue !== null) {
    if (newValue === oldValue) {
      if (typeof element.removeAttribute === "function") element.removeAttribute("data-dir")
      renderStatic(element, target, record, doc)
      record.displayValue = newValue
      return true
    }
    const direction = newValue > oldValue ? "up" : "down"
    if (typeof element.setAttribute === "function") element.setAttribute("data-dir", direction)
    if (!animate || reduceMotion(win)) {
      renderStatic(element, target, record, doc)
      record.displayValue = newValue
      return true
    }
    const oldParts = splitText(oldText)
    const newParts = splitText(target)
    record.tweenContext = newParts
    if (oldParts.unit === SPEED_UNIT && newParts.unit === SPEED_UNIT && numberKind(oldParts.number) !== numberKind(newParts.number)) {
      startSpeedTimeline(
        element,
        record,
        target,
        oldText,
        oldValue,
        newValue,
        numberKind(oldParts.number),
        numberKind(newParts.number),
        direction,
        doc,
        win,
      )
      return true
    }
    startTween(element, record, target, oldText, oldValue, newValue, direction, doc, win)
    return true
  }
  const direction = oldValue === null && newValue !== null && oldText.length > 0 ? "up" : null
  if (direction !== null) {
    if (typeof element.setAttribute === "function") element.setAttribute("data-dir", direction)
  } else if (typeof element.removeAttribute === "function") {
    element.removeAttribute("data-dir")
  }
  renderStatic(element, target, record, doc)
  record.displayValue = newValue
  return true
}

function statusInterval(options) {
  const raw = options && options.intervalMs
  if (raw === 0) return 0
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.max(1, Math.floor(raw))
  return STATUS_SAMPLE_MS
}

function createStatusSampler(interval, options) {
  const win = resolveWindow(options)
  const now = options && typeof options.now === "function" ? options.now : () => Date.now()
  const pending = new Map()
  let timer = null
  let lastFlush = Number.NEGATIVE_INFINITY
  const clearPendingTimer = () => {
    if (timer === null) return
    if (win && typeof win.clearTimeout === "function") win.clearTimeout(timer)
    else if (typeof clearTimeout === "function") clearTimeout(timer)
    timer = null
  }
  const flush = () => {
    timer = null
    const batch = [...pending.values()]
    pending.clear()
    for (const job of batch) {
      job.record.pendingText = null
      if (job.text === job.record.targetText) continue
      applyTarget(job.element, job.text, job.record, true, job.doc, job.win)
    }
    lastFlush = now()
  }
  const schedule = () => {
    if (timer !== null) return
    const elapsed = now() - lastFlush
    const wait = Number.isFinite(elapsed) ? Math.max(0, interval - elapsed) : 0
    if (win && typeof win.setTimeout === "function") timer = win.setTimeout(flush, wait)
    else if (typeof setTimeout === "function") timer = setTimeout(flush, wait)
  }
  const enqueue = (element, record, text, doc, winArg) => {
    pending.set(element, { element, record, text, doc, win: winArg })
    schedule()
  }
  enqueue.remove = (element) => {
    pending.delete(element)
    if (pending.size === 0) clearPendingTimer()
  }
  return enqueue
}

function submitTarget(element, record, text, doc, win) {
  if (typeof record.enqueue === "function") {
    if (text === record.pendingText) return false
    if (record.pendingText === null && text === record.targetText) return false
    record.pendingText = text
    record.enqueue(element, record, text, doc, win)
    return true
  }
  if (text === record.targetText) return false
  applyTarget(element, text, record, true, doc, win)
  return true
}

function bindText(element, record, doc, win) {
  let owner = element
  let descriptor = null
  while (owner && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(owner, "textContent")
    owner = Object.getPrototypeOf(owner)
  }
  if (!descriptor || typeof descriptor.get !== "function" || typeof descriptor.set !== "function") return false
  record.rawText = () => descriptor.get.call(element)
  Object.defineProperty(element, "textContent", {
    configurable: true,
    enumerable: descriptor.enumerable === true,
    get() {
      return record.displayText
    },
    set(value) {
      submitTarget(element, record, String(value), doc, win)
    },
  })
  return true
}

export function attachNumeric(element, options = {}) {
  if (!element) return null
  const existing = records.get(element)
  if (existing && existing.controller) return existing.controller
  const win = resolveWindow(options)
  const doc = resolveDocument(options, element)
  if (!doc) return null
  const Observer =
    options.MutationObserver ||
    (win && win.MutationObserver) ||
    (typeof MutationObserver === "function" ? MutationObserver : null)
  if (!Observer) return null
  const initial = typeof element.textContent === "string" ? element.textContent : ""
  const record = {
    targetText: initial,
    displayText: initial,
    displayValue: parseNumberValue(splitText(initial).number),
    tweenActive: false,
    settling: false,
    pendingText: null,
    enqueue: typeof options.enqueue === "function" ? options.enqueue : null,
    tweenToken: 0,
    tweenFrom: 0,
    tweenTo: 0,
    minDigits: positiveIntOf(options.minDigits), padZeros: options.padZeros === true, accessible: options.accessible === true,
    tweenStart: null,
    tweenDirection: null,
    tweenContext: { number: "", space: "", unit: "" },
    tweenDuration: DIGIT_ROLL_MS,
    tweenPlanMode: "plain",
    tweenFromU: 0,
    tweenToU: 0,
    tweenMaxDigits: 1,
    fromKind: "plain",
    toKind: "plain",
    plan: null,
    timeline: null,
    activeUnit: null,
    rollPlan: null,
    frameId: null,
    frameKind: null,
    frameTick: 0,
    timer: null,
    observer: null,
    controller: null,
    rawText: null,
  }
  records.set(element, record)
  if (element.classList && typeof element.classList.add === "function") element.classList.add("status-num")
  if (record.accessible && typeof element.setAttribute === "function") element.setAttribute("role", "img")
  renderStatic(element, initial, record, doc)
  bindText(element, record, doc, win)
  const observer = new Observer(() => {
    const part = typeof element.querySelector === "function" ? element.querySelector(".num-part") : null
    if (part !== null) return
    const raw = typeof record.rawText === "function" ? record.rawText() : typeof element.textContent === "string" ? element.textContent : ""
    if (raw === record.displayText) return
    submitTarget(element, record, raw, doc, win)
  })
  observer.observe(element, { childList: true, characterData: true, subtree: true })
  record.observer = observer
  const controller = {
    element,
    update(text) {
      return submitTarget(element, record, String(text), doc, win)
    },
    stop() { stopMotion(win, record) },
    disconnect() {
      stopMotion(win, record)
      if (typeof record.enqueue === "function" && typeof record.enqueue.remove === "function") record.enqueue.remove(element)
      record.pendingText = null
      if (typeof observer.disconnect === "function") observer.disconnect()
      record.observer = null
    },
  }
  record.controller = controller
  return controller
}

export function wireStatusDigits(elements, options = {}) {
  const list = Array.isArray(elements) ? elements : [elements]
  const interval = statusInterval(options)
  const defaults = options.accessible === undefined ? { ...options, accessible: true } : options
  const attachOptions = interval <= 0 ? defaults : { ...defaults, enqueue: createStatusSampler(interval, defaults) }
  return list
    .filter(Boolean)
    .map((element) => attachNumeric(element, attachOptions))
    .filter(Boolean)
}

export { DIGIT_ROLL_MS, STATUS_SAMPLE_MS, easeOutCubic, tweenDuration, FALLBACK_STEP_PX, parseNumberValue, resolveWindow, resolveDocument, reduceMotion, makeCell, setCellRolling, mountChildren, cellHeightPx, requestFrame, cancelFrame }
