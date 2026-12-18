const DIGIT_ROLL_MS = 240
const MIN_ROLL_MS = 220
const MAX_ROLL_MS = 300
const WHEEL_DIGITS = "012345678901234567890123456789"
const FALLBACK_STEP_PX = 18

const records = new WeakMap()

function isDigit(char) {
  return typeof char === "string" && char.length === 1 && char >= "0" && char <= "9"
}

function reduceMotion(win) {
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
  if (options && options.document) return options.document
  if (element && element.ownerDocument) return element.ownerDocument
  if (typeof document !== "undefined") return document
  return null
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
  cancelFrame(win, record)
  rememberTimer(win, record)
  record.tweenActive = false
  record.tweenToken += 1
  record.plan = null
}

function nextFallbackTick(record) {
  const tick = record.frameTick
  record.frameTick += 1
  return tick * 16
}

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

function rollDuration(from, to) {
  const delta = Math.abs(to - from)
  const scaled = MIN_ROLL_MS + Math.log10(1 + Math.max(0, delta)) * 24
  return Math.round(Math.min(MAX_ROLL_MS, Math.max(MIN_ROLL_MS, scaled)))
}

function mod10(value) {
  return ((value % 10) + 10) % 10
}

function placeCoord(value, place) {
  if (place <= 1) return value
  const boundary = Math.ceil(value / place) * place
  if (value >= boundary - 1) {
    const base = boundary / place - 1
    return base + (value - (boundary - 1))
  }
  return Math.floor(value / place)
}

function numberKind(numberText) {
  if (/^\d+\.\d+k$/.test(numberText)) return "decK"
  if (/^\d+k$/.test(numberText)) return "intK"
  return "plain"
}

function modeForValue(record, value) {
  if (!record.tweenContext || record.tweenContext.unit !== "tok/s") return "plain"
  if (record.fromKind === record.toKind) return record.fromKind === "decK" || record.fromKind === "intK" ? record.fromKind : "plain"
  const rounded = Math.round(value)
  if (rounded < 1000) return "plain"
  if (rounded < 10000) return "decK"
  return "intK"
}

function modeRange(record, mode) {
  const low = Math.min(record.tweenFrom, record.tweenTo)
  const high = Math.max(record.tweenFrom, record.tweenTo)
  if (record.tweenContext.unit !== "tok/s" || record.fromKind === record.toKind) return { low, high }
  if (mode === "plain") return { low, high: Math.min(high, 999.499999) }
  if (mode === "decK") return { low: Math.max(low, 999.5), high: Math.min(high, 9999.499999) }
  return { low: Math.max(low, 9999.5), high }
}

function modeU(value, mode) {
  if (mode === "decK") return value / 100
  if (mode === "intK") return value / 1000
  return value
}

function planDigits(record, mode, range) {
  const uLow = modeU(range.low, mode)
  const uHigh = modeU(range.high, mode)
  const maxU = Math.max(Math.abs(Math.round(uLow)), Math.abs(Math.round(uHigh)))
  const digits = String(Math.max(0, maxU)).length
  if (mode === "decK") return Math.max(2, digits)
  return Math.max(1, digits)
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
  if (cell && typeof cell.getBoundingClientRect === "function") {
    const rect = cell.getBoundingClientRect()
    const height = rect ? Number(rect.height) : 0
    if (Number.isFinite(height) && height > 0) return height
  }
  return FALLBACK_STEP_PX
}

function makeWheelCell(doc, direction) {
  const cell = doc.createElement("span")
  cell.className = "num-cell is-rolling"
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
  return { cell, wheelEl, height: cellHeightPx(cell) }
}

function addTextCell(part, descriptors, doc, char) {
  const cell = makeCell(doc, char, "")
  descriptors.push({ kind: "text", char, cell })
  part.appendChild(cell)
}

function addDigitCell(part, descriptors, doc, record, mode, place, uLow, uHigh) {
  const cLow = placeCoord(uLow, place)
  const cHigh = placeCoord(uHigh, place)
  const moving = Math.round(cHigh) !== Math.round(cLow)
  if (moving) {
    const wheel = makeWheelCell(doc, record.tweenDirection)
    const startCoord = record.tweenDirection === "up" ? cLow : cHigh
    descriptors.push({ kind: "digit", cell: wheel.cell, wheelEl: wheel.wheelEl, place, moving: true, startCoord, height: wheel.height, digit: "" })
    part.appendChild(wheel.cell)
    return
  }
  const digit = String(mod10(Math.round(cLow)))
  const cell = makeCell(doc, digit, "")
  descriptors.push({ kind: "digit", cell, wheelEl: null, place, moving: false, startCoord: cLow, height: FALLBACK_STEP_PX, digit })
  part.appendChild(cell)
}

function buildPlan(element, record, mode, doc) {
  const range = modeRange(record, mode)
  const maxDigits = planDigits(record, mode, range)
  const uLow = modeU(range.low, mode)
  const uHigh = modeU(range.high, mode)
  const descriptors = []
  const fragment = doc.createDocumentFragment()
  const part = doc.createElement("span")
  part.className = "num-part"
  for (let index = 0; index < maxDigits; index += 1) {
    if (mode === "decK" && index === maxDigits - 1) addTextCell(part, descriptors, doc, ".")
    const place = 10 ** (maxDigits - 1 - index)
    addDigitCell(part, descriptors, doc, record, mode, place, uLow, uHigh)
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
  record.plan = { mode, maxDigits, range, descriptors, part, context }
}

function updatePlanFrame(element, record, value, doc) {
  const plan = record.plan
  const u = modeU(value, plan.mode)
  let visible = ""
  for (const desc of plan.descriptors) {
    if (desc.kind === "text") {
      visible += desc.char
      continue
    }
    const coord = placeCoord(u, desc.place)
    const digit = String(mod10(Math.round(coord)))
    desc.digit = digit
    if (desc.moving) {
      const t = mod10(coord) + 10
      if (desc.wheelEl.style) desc.wheelEl.style.transform = `translateY(${(-t * desc.height).toFixed(2)}px)`
      if (typeof desc.cell.setAttribute === "function") {
        desc.cell.setAttribute("data-digit", digit)
        desc.cell.setAttribute("data-offset", (coord - desc.startCoord).toFixed(3))
      }
    } else if (typeof desc.cell.setAttribute === "function") {
      desc.cell.setAttribute("data-digit", digit)
      desc.cell.setAttribute("data-offset", "0")
      const glyph = desc.cell.querySelector(".num-glyph")
      if (glyph && glyph.textContent !== digit) glyph.textContent = digit
    }
    const hidden = desc.place > 1 && Math.round(u) < desc.place && Math.round(coord) === 0
    desc.hidden = hidden
    if (desc.cell.classList && typeof desc.cell.classList.contains === "function") {
      if (hidden && !desc.cell.classList.contains("is-empty")) desc.cell.classList.add("is-empty")
      if (!hidden && desc.cell.classList.contains("is-empty")) desc.cell.classList.remove("is-empty")
    }
    if (!hidden) visible += digit
  }
  const key = lengthKey(visible)
  if (typeof element.setAttribute === "function") element.setAttribute("data-len", key)
  if (typeof plan.part.setAttribute === "function") plan.part.setAttribute("data-len", key)
  const context = plan.context
  record.displayText = context.space.length > 0 ? `${visible} ${context.unit}` : visible
  const parsed = parseNumberValue(visible)
  if (parsed !== null) record.displayValue = parsed
}

function updateNumericFrame(element, record, value, doc) {
  const mode = modeForValue(record, value)
  if (!record.plan || record.plan.mode !== mode) buildPlan(element, record, mode, doc)
  updatePlanFrame(element, record, value, doc)
}

function renderStatic(element, text, record, doc) {
  const parts = splitText(text)
  const key = lengthKey(parts.number)
  if (typeof element.setAttribute === "function") element.setAttribute("data-len", key)
  const fragment = doc.createDocumentFragment()
  const part = doc.createElement("span")
  part.className = "num-part"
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
}

function finishTween(element, record, doc) {
  const target = record.targetText
  const value = record.tweenTo
  record.tweenActive = false
  record.tweenStart = null
  renderStatic(element, target, record, doc)
  record.displayValue = value
}

function startTween(element, record, target, oldText, oldValue, newValue, direction, doc, win) {
  const oldKind = numberKind(splitText(oldText).number)
  const newKind = numberKind(splitText(target).number)
  const token = record.tweenToken
  record.tweenActive = true
  record.tweenDirection = direction
  record.tweenFrom = oldValue
  record.tweenTo = newValue
  record.tweenStart = null
  record.frameTick = 0
  record.tweenDuration = rollDuration(oldValue, newValue)
  record.fromKind = oldKind
  record.toKind = newKind
  record.plan = null
  updateNumericFrame(element, record, oldValue, doc)
  const step = (timestamp) => {
    if (token !== record.tweenToken || !record.tweenActive) return
    if (record.tweenStart === null) record.tweenStart = timestamp
    const progress = Math.min(1, Math.max(0, (timestamp - record.tweenStart) / record.tweenDuration))
    if (progress >= 1) {
      finishTween(element, record, doc)
      return
    }
    const value = oldValue + (newValue - oldValue) * progress
    updateNumericFrame(element, record, value, doc)
    requestFrame(win, record, step)
  }
  requestFrame(win, record, step)
}

function applyTarget(element, nextText, record, animate, doc, win) {
  const target = String(nextText)
  const oldText = typeof record.displayText === "string" ? record.displayText : ""
  stopMotion(win, record)
  const oldValue = parseNumberValue(splitText(oldText).number)
  const newValue = parseNumberValue(splitText(target).number)
  record.targetText = target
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
    record.tweenContext = splitText(target)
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
      const text = String(value)
      if (text === record.targetText) return
      applyTarget(element, text, record, true, doc, win)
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
    tweenToken: 0,
    tweenFrom: 0,
    tweenTo: 0,
    tweenStart: null,
    tweenDirection: null,
    tweenContext: { number: "", space: "", unit: "" },
    tweenDuration: DIGIT_ROLL_MS,
    fromKind: "plain",
    toKind: "plain",
    plan: null,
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
  renderStatic(element, initial, record, doc)
  bindText(element, record, doc, win)
  const observer = new Observer(() => {
    const part = typeof element.querySelector === "function" ? element.querySelector(".num-part") : null
    if (part !== null) return
    const raw = typeof record.rawText === "function" ? record.rawText() : typeof element.textContent === "string" ? element.textContent : ""
    if (raw === record.displayText) return
    applyTarget(element, raw, record, true, doc, win)
  })
  observer.observe(element, { childList: true, characterData: true, subtree: true })
  record.observer = observer
  const controller = {
    element,
    update(text) {
      const next = String(text)
      if (next === record.targetText) return false
      applyTarget(element, next, record, true, doc, win)
      return true
    },
    disconnect() {
      stopMotion(win, record)
      if (typeof observer.disconnect === "function") observer.disconnect()
      record.observer = null
    },
  }
  record.controller = controller
  return controller
}

export function wireStatusDigits(elements, options = {}) {
  const list = Array.isArray(elements) ? elements : [elements]
  return list
    .filter(Boolean)
    .map((element) => attachNumeric(element, options))
    .filter(Boolean)
}

export { DIGIT_ROLL_MS }
