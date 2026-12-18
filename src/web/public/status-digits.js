const DIGIT_ROLL_MS = 240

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

function settleCells(element) {
  const cells = typeof element.querySelectorAll === "function" ? element.querySelectorAll(".num-cell") : []
  for (const cell of cells) {
    if (cell.classList && typeof cell.classList.remove === "function") cell.classList.remove("is-rolling")
    if (typeof cell.removeAttribute === "function") {
      cell.removeAttribute("data-old")
      cell.removeAttribute("data-dir")
    }
  }
}

function bindText(element, record) {
  let owner = element
  let descriptor = null
  while (owner && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(owner, "textContent")
    owner = Object.getPrototypeOf(owner)
  }
  if (!descriptor || typeof descriptor.get !== "function" || typeof descriptor.set !== "function") return false
  Object.defineProperty(element, "textContent", {
    configurable: true,
    enumerable: descriptor.enumerable === true,
    get() {
      return descriptor.get.call(this)
    },
    set(value) {
      const text = String(value)
      if (descriptor.get.call(this) === text) return
      if (record && record.tweenActive && text === record.targetText) return
      descriptor.set.call(this, text)
    },
  })
  return true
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

function formatTweenNumber(value, context) {
  if (context.unit === "tok/s") {
    const rate = Number.isFinite(value) ? Math.max(0, value) : 0
    const rounded = Math.round(rate)
    if (rounded < 1) return "0"
    if (rounded < 1000) return String(rounded)
    if (rate < 10000) return `${(rate / 1000).toFixed(1)}k`
    return `${Math.min(999, Math.round(rate / 1000))}k`
  }
  return String(Math.round(value))
}

function makeCell(doc, char, extraClass) {
  const cell = doc.createElement("span")
  cell.className = extraClass ? `num-cell ${extraClass}` : "num-cell"
  const glyph = doc.createElement("span")
  glyph.className = "num-glyph"
  glyph.textContent = char
  cell.appendChild(glyph)
  return cell
}

function applyCellState(cell, char, plan) {
  const glyph = cell.querySelector(".num-glyph")
  if (glyph && glyph.textContent !== char) glyph.textContent = char
  if (!plan || !plan.rolling) {
    cell.className = cell.className.includes("is-space") ? "num-cell is-space" : cell.className.includes("is-unit") ? "num-cell is-unit" : "num-cell"
    if (typeof cell.removeAttribute === "function") {
      cell.removeAttribute("data-old")
      cell.removeAttribute("data-dir")
    }
    return
  }
  cell.className = "num-cell is-rolling"
  if (typeof cell.setAttribute === "function") {
    cell.setAttribute("data-dir", plan.direction)
    if (plan.ghost !== "") cell.setAttribute("data-old", plan.ghost)
    else cell.removeAttribute("data-old")
  }
}

function planCells(numberText, oldText, config) {
  const oldNumber = splitText(oldText).number
  const offset = oldNumber.length - numberText.length
  const plans = []
  for (let index = 0; index < numberText.length; index += 1) {
    const char = numberText[index]
    const oldIndex = index + offset
    const oldChar = oldIndex >= 0 && oldIndex < oldNumber.length ? oldNumber[oldIndex] : ""
    const changed = oldChar !== char
    let rolling = false
    if (config.rolling === true) {
      if (config.allRolling === true) rolling = true
      else rolling = isDigit(char) && changed
    }
    let ghost = ""
    if (rolling && isDigit(oldChar)) {
      if (config.ghostAll === true) ghost = oldChar
      else if (changed) ghost = oldChar
    }
    plans.push({ char, rolling, direction: config.direction, ghost })
  }
  return plans
}

function renderText(element, nextText, record, config, doc) {
  const parts = splitText(nextText)
  const key = lengthKey(parts.number)
  const partData = planCells(parts.number, config.previousText ?? "", config)
  const hasSpace = parts.space.length > 0
  const unitChars = [...parts.unit]
  const existingPart = typeof element.querySelector === "function" ? element.querySelector(".num-part") : null
  const existingCells = existingPart ? existingPart.querySelectorAll(".num-cell") : []
  const existingSpace = typeof element.querySelector === "function" ? element.querySelector(".is-space") : null
  const existingUnit = typeof element.querySelector === "function" ? element.querySelector(".num-unit") : null
  const existingUnitCells = existingUnit ? existingUnit.querySelectorAll(".num-cell") : []
  const canReuse =
    existingPart !== null &&
    existingCells.length === parts.number.length &&
    (hasSpace ? existingSpace !== null : existingSpace === null) &&
    (unitChars.length > 0 ? existingUnitCells.length === unitChars.length : existingUnit === null)
  if (typeof element.setAttribute === "function") element.setAttribute("data-len", key)
  if (canReuse) {
    if (typeof existingPart.setAttribute === "function") existingPart.setAttribute("data-len", key)
    for (let index = 0; index < existingCells.length; index += 1) {
      const cell = existingCells[index]
      if (config.preserve === true) {
        const glyph = cell.querySelector(".num-glyph")
        if (glyph && glyph.textContent !== parts.number[index]) glyph.textContent = parts.number[index]
      } else {
        applyCellState(cell, parts.number[index], partData[index])
      }
    }
    if (config.preserve !== true) {
      for (let index = 0; index < existingUnitCells.length; index += 1) applyCellState(existingUnitCells[index], unitChars[index], null)
    }
    record.displayText = nextText
    return
  }
  const fragment = doc.createDocumentFragment()
  const part = doc.createElement("span")
  part.className = "num-part"
  if (typeof part.setAttribute === "function") part.setAttribute("data-len", key)
  for (let index = 0; index < parts.number.length; index += 1) {
    const plan = partData[index]
    const cell = makeCell(doc, plan.char)
    applyCellState(cell, plan.char, plan)
    part.appendChild(cell)
  }
  fragment.appendChild(part)
  if (hasSpace) fragment.appendChild(makeCell(doc, " ", "is-space"))
  if (unitChars.length > 0) {
    const unit = doc.createElement("span")
    unit.className = "num-unit"
    for (const char of unitChars) unit.appendChild(makeCell(doc, char, "is-unit"))
    fragment.appendChild(unit)
  }
  if (typeof element.replaceChildren === "function") element.replaceChildren(fragment)
  else {
    element.textContent = ""
    element.appendChild(fragment)
  }
  record.displayText = nextText
}

function finishTween(element, record, doc) {
  const target = record.targetText
  renderText(element, target, record, { mode: "static", previousText: record.displayText, direction: null, rolling: false }, doc)
  record.displayText = target
  record.displayValue = record.tweenTo
  record.tweenActive = false
  record.tweenStart = null
}

function applyTarget(element, nextText, record, animate, doc, win) {
  const target = String(nextText)
  const oldText = typeof record.displayText === "string" ? record.displayText : ""
  stopMotion(win, record)
  const oldParts = splitText(oldText)
  const newParts = splitText(target)
  const oldValue = parseNumberValue(oldParts.number)
  const newValue = parseNumberValue(newParts.number)
  record.targetText = target
  if (oldValue !== null && newValue !== null) {
    if (newValue === oldValue) {
      if (typeof element.removeAttribute === "function") element.removeAttribute("data-dir")
      renderText(element, target, record, { mode: "static", previousText: oldText, direction: null, rolling: false }, doc)
      record.displayText = target
      record.displayValue = newValue
      return true
    }
    const direction = newValue > oldValue ? "up" : "down"
    if (!animate || reduceMotion(win)) {
      if (typeof element.setAttribute === "function") element.setAttribute("data-dir", direction)
      renderText(element, target, record, { mode: "static", previousText: oldText, direction: null, rolling: false }, doc)
      record.displayText = target
      record.displayValue = newValue
      return true
    }
    if (typeof element.setAttribute === "function") element.setAttribute("data-dir", direction)
    const token = record.tweenToken
    record.tweenActive = true
    record.tweenDirection = direction
    record.tweenFrom = oldValue
    record.tweenTo = newValue
    record.tweenStart = null
    record.tweenContext = { space: newParts.space, unit: newParts.unit }
    record.frameTick = 0
    renderText(element, oldText, record, { mode: "tween", previousText: oldText, direction, rolling: true, allRolling: true, ghostAll: true }, doc)
    const step = (timestamp) => {
      if (token !== record.tweenToken || !record.tweenActive) return
      if (record.tweenStart === null) record.tweenStart = timestamp
      const elapsed = timestamp - record.tweenStart
      const progress = Math.min(1, Math.max(0, elapsed / DIGIT_ROLL_MS))
      if (progress >= 1) {
        finishTween(element, record, doc)
        return
      }
      const eased = 1 - Math.pow(1 - progress, 3)
      const value = record.tweenFrom + (record.tweenTo - record.tweenFrom) * eased
      let text = oldText
      if (progress > 0) {
        const numberText = formatTweenNumber(value, record.tweenContext)
        text = record.tweenContext.space ? `${numberText} ${record.tweenContext.unit}` : numberText
      }
      if (text !== record.displayText) {
        renderText(element, text, record, { mode: "tween", previousText: record.displayText, direction, rolling: true, allRolling: true, ghostAll: true, preserve: true }, doc)
      }
      record.displayValue = parseNumberValue(splitText(text).number) ?? value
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
  const shouldRoll = animate === true && direction !== null && !reduceMotion(win) && oldText.length > 0
  renderText(element, target, record, { mode: shouldRoll ? "roll" : "static", previousText: oldText, direction, rolling: shouldRoll }, doc)
  record.displayText = target
  record.displayValue = newValue
  if (shouldRoll) {
    const timer = () => {
      record.timer = null
      settleCells(element)
    }
    if (win && typeof win.setTimeout === "function") record.timer = win.setTimeout(timer, DIGIT_ROLL_MS)
    else if (typeof setTimeout === "function") record.timer = setTimeout(timer, DIGIT_ROLL_MS)
  }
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
    tweenContext: { space: "", unit: "" },
    frameId: null,
    frameKind: null,
    frameTick: 0,
    timer: null,
    observer: null,
    controller: null,
  }
  records.set(element, record)
  if (element.classList && typeof element.classList.add === "function") element.classList.add("status-num")
  renderText(element, initial, record, { mode: "static", previousText: initial, direction: null, rolling: false }, doc)
  bindText(element, record)
  const observer = new Observer(() => {
    const next = typeof element.textContent === "string" ? element.textContent : ""
    if (next === record.displayText) {
      const intact =
        next.length === 0 ||
        typeof element.querySelector !== "function" ||
        element.querySelector(".num-cell") !== null
      if (intact) return
      renderText(element, record.displayText, record, { mode: "static", previousText: record.displayText, direction: null, rolling: false }, doc)
      return
    }
    if (record.tweenActive && next === record.targetText) {
      renderText(element, record.displayText, record, { mode: "tween", previousText: record.displayText, direction: record.tweenDirection, rolling: true, allRolling: true, ghostAll: true }, doc)
      return
    }
    applyTarget(element, next, record, true, doc, win)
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
