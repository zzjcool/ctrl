const DIGIT_ROLL_MS = 240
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
  record.wheels = []
  record.numberCells = []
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

function buildPath(fromDigit, toDigit, direction) {
  const from = Number(fromDigit)
  const to = Number(toDigit)
  const steps = direction === "up" ? (to - from + 10) % 10 : (from - to + 10) % 10
  const path = []
  for (let step = 0; step <= steps; step += 1) {
    const digit = direction === "up" ? (from + step) % 10 : (from - step + 10) % 10
    path.push(String(digit))
  }
  return { path, steps }
}

function setWheelOffset(wheel, offset) {
  const steps = wheel.steps
  const clamped = Math.max(0, Math.min(steps, offset))
  const shift = wheel.direction === "up" ? -clamped * wheel.height : -(steps - clamped) * wheel.height
  if (wheel.wheelEl.style) wheel.wheelEl.style.transform = `translateY(${shift.toFixed(2)}px)`
  const index = Math.max(0, Math.min(steps, Math.round(clamped)))
  const digit = wheel.path[index]
  if (typeof wheel.cell.setAttribute === "function") {
    wheel.cell.setAttribute("data-digit", digit)
    wheel.cell.setAttribute("data-offset", clamped.toFixed(3))
  }
}

function makeWheelCell(doc, fromDigit, toDigit, direction) {
  const { path, steps } = buildPath(fromDigit, toDigit, direction)
  const cell = doc.createElement("span")
  cell.className = "num-cell is-rolling"
  if (typeof cell.setAttribute === "function") cell.setAttribute("data-dir", direction)
  const wheelEl = doc.createElement("span")
  wheelEl.className = "num-wheel"
  const domPath = direction === "down" ? path.slice().reverse() : path
  for (const digit of domPath) {
    const digitEl = doc.createElement("span")
    digitEl.className = "num-digit"
    digitEl.textContent = digit
    wheelEl.appendChild(digitEl)
  }
  cell.appendChild(wheelEl)
  const wheel = { cell, wheelEl, path, steps, direction, height: cellHeightPx(cell) }
  setWheelOffset(wheel, 0)
  return wheel
}

function numberTextFromCells(record) {
  let out = ""
  for (const cell of record.numberCells) {
    const digit = cell.getAttribute ? cell.getAttribute("data-digit") : null
    out += digit !== null ? digit : cell.textContent
  }
  return out
}

function composeDisplay(record) {
  const number = numberTextFromCells(record)
  const context = record.tweenContext
  if (context && context.space.length > 0) return `${number} ${context.unit}`
  return number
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
  record.wheels = []
  record.numberCells = []
  record.tweenContext = null
}

function renderWheelStart(element, target, record, direction, doc) {
  const targetParts = splitText(target)
  const oldNumber = splitText(record.displayText).number
  const newNumber = targetParts.number
  const key = lengthKey(newNumber)
  if (typeof element.setAttribute === "function") {
    element.setAttribute("data-len", key)
    element.setAttribute("data-dir", direction)
  }
  const fragment = doc.createDocumentFragment()
  const part = doc.createElement("span")
  part.className = "num-part"
  if (typeof part.setAttribute === "function") part.setAttribute("data-len", key)
  const wheels = []
  const numberCells = []
  for (let index = 0; index < newNumber.length; index += 1) {
    const nextChar = newNumber[index]
    let previous = oldNumber[index] ?? ""
    if (isDigit(nextChar) && previous === "") previous = "0"
    if (isDigit(nextChar) && isDigit(previous) && previous !== nextChar) {
      const wheel = makeWheelCell(doc, previous, nextChar, direction)
      part.appendChild(wheel.cell)
      wheels.push(wheel)
      numberCells.push(wheel.cell)
    } else {
      const cell = makeCell(doc, nextChar, "")
      part.appendChild(cell)
      numberCells.push(cell)
    }
  }
  fragment.appendChild(part)
  if (targetParts.space.length > 0) fragment.appendChild(makeCell(doc, " ", "is-space"))
  if (targetParts.unit.length > 0) {
    const unit = doc.createElement("span")
    unit.className = "num-unit"
    for (const char of [...targetParts.unit]) unit.appendChild(makeCell(doc, char, "is-unit"))
    fragment.appendChild(unit)
  }
  mountChildren(element, fragment)
  record.wheels = wheels
  record.numberCells = numberCells
  record.tweenContext = targetParts
  record.displayText = composeDisplay(record)
  const current = parseNumberValue(numberTextFromCells(record))
  if (current !== null) record.displayValue = current
}

function updateWheels(record, eased) {
  for (const wheel of record.wheels) setWheelOffset(wheel, eased * wheel.steps)
  record.displayText = composeDisplay(record)
  const current = parseNumberValue(numberTextFromCells(record))
  if (current !== null) record.displayValue = current
}

function finishTween(element, record, doc) {
  const target = record.targetText
  const value = record.tweenTo
  record.tweenActive = false
  record.tweenStart = null
  renderStatic(element, target, record, doc)
  record.displayValue = value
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
    const token = record.tweenToken
    record.tweenActive = true
    record.tweenDirection = direction
    record.tweenFrom = oldValue
    record.tweenTo = newValue
    record.tweenStart = null
    record.frameTick = 0
    renderWheelStart(element, target, record, direction, doc)
    if (record.wheels.length === 0) {
      finishTween(element, record, doc)
      return true
    }
    const step = (timestamp) => {
      if (token !== record.tweenToken || !record.tweenActive) return
      if (record.tweenStart === null) record.tweenStart = timestamp
      const progress = Math.min(1, Math.max(0, (timestamp - record.tweenStart) / DIGIT_ROLL_MS))
      if (progress >= 1) {
        finishTween(element, record, doc)
        return
      }
      updateWheels(record, progress)
      requestFrame(win, record, step)
    }
    requestFrame(win, record, step)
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
    tweenContext: null,
    wheels: [],
    numberCells: [],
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
