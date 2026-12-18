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

function settleCells(element) {
  const cells = typeof element.querySelectorAll === "function" ? element.querySelectorAll(".num-cell") : []
  for (const cell of cells) {
    if (cell.classList && typeof cell.classList.remove === "function") cell.classList.remove("is-rolling")
    if (typeof cell.removeAttribute === "function") cell.removeAttribute("data-old")
  }
}

function bindText(element) {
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
      descriptor.set.call(this, text)
    },
  })
  return true
}

function paint(element, nextText, record, animate, doc, win) {
  const previous = typeof record.lastText === "string" ? record.lastText : ""
  record.lastText = nextText
  const rolling = animate === true && !reduceMotion(win)
  const offset = previous.length - nextText.length
  const fragment = doc.createDocumentFragment()
  let animated = false
  for (let index = 0; index < nextText.length; index += 1) {
    const char = nextText[index]
    const oldIndex = index + offset
    const oldChar = oldIndex >= 0 && oldIndex < previous.length ? previous[oldIndex] : ""
    const cell = doc.createElement("span")
    cell.className = "num-cell"
    const glyph = doc.createElement("span")
    glyph.className = "num-glyph"
    glyph.textContent = char
    cell.appendChild(glyph)
    if (rolling && isDigit(char) && oldChar !== char) {
      cell.className = "num-cell is-rolling"
      if (isDigit(oldChar)) cell.setAttribute("data-old", oldChar)
      animated = true
    }
    fragment.appendChild(cell)
  }
  rememberTimer(win, record)
  if (typeof element.replaceChildren === "function") element.replaceChildren(fragment)
  else {
    element.textContent = ""
    element.appendChild(fragment)
  }
  if (animated) {
    const timer = () => {
      record.timer = null
      settleCells(element)
    }
    if (win && typeof win.setTimeout === "function") record.timer = win.setTimeout(timer, DIGIT_ROLL_MS)
    else if (typeof setTimeout === "function") record.timer = setTimeout(timer, DIGIT_ROLL_MS)
  }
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
  const record = { lastText: null, timer: null, observer: null, controller: null }
  records.set(element, record)
  if (element.classList && typeof element.classList.add === "function") element.classList.add("status-num")
  bindText(element)
  const initial = typeof element.textContent === "string" ? element.textContent : ""
  paint(element, initial, record, false, doc, win)
  let applying = false
  const observer = new Observer(() => {
    if (applying) return
    const next = typeof element.textContent === "string" ? element.textContent : ""
    if (next === record.lastText) {
      const intact =
        next.length === 0 ||
        typeof element.querySelector !== "function" ||
        element.querySelector(".num-cell") !== null
      if (intact) return
      applying = true
      paint(element, next, record, false, doc, win)
      applying = false
      return
    }
    applying = true
    paint(element, next, record, true, doc, win)
    applying = false
  })
  observer.observe(element, { childList: true, characterData: true, subtree: true })
  record.observer = observer
  const controller = {
    element,
    update(text) {
      const next = String(text)
      if (next === record.lastText) return false
      paint(element, next, record, true, doc, win)
      return true
    },
    disconnect() {
      rememberTimer(win, record)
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
