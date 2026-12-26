import { t } from "./i18n.js"
import { DIGIT_ROLL_MS, FALLBACK_STEP_PX, attachNumeric, cancelFrame, cellHeightPx, easeOutCubic, makeCell, mountChildren, parseNumberValue, reduceMotion, requestFrame, resolveDocument, resolveWindow, setCellRolling } from "./status-digits.js"
import { animateStep, cancelRecordAnimations } from "./roll-motion.js"

const rollingRecords = new WeakMap()

const SPEED_TOKEN_UNIT = " tok/s"

function rollingTokens(text, absorbSpeed) {
  const source = String(text)
  const tokens = []
  let last = 0
  for (const match of source.matchAll(/\d+(?:\.\d+)?[kKmM]?/g)) {
    const start = match.index ?? 0
    if (start > last) tokens.push({ type: "text", value: source.slice(last, start) })
    let value = match[0]
    let end = start + value.length
    if (absorbSpeed && source.slice(end).startsWith(SPEED_TOKEN_UNIT)) {
      value += SPEED_TOKEN_UNIT
      end += SPEED_TOKEN_UNIT.length
    }
    tokens.push({ type: "number", value })
    last = end
  }
  if (last < source.length) tokens.push({ type: "text", value: source.slice(last) })
  return tokens
}

function rollingKey(tokens) {
  return tokens.map((token) => (token.type === "number" ? "#" : `L:${token.value}`)).join("\u0001")
}

function syncRollingLabel(element, tokens) {
  if (!element || typeof element.setAttribute !== "function") return
  const first = tokens[0]
  const labeled = Boolean(first && first.type === "text" && first.value.trim() !== "")
  if (labeled) element.setAttribute("data-labeled", "true")
  else if (typeof element.removeAttribute === "function") element.removeAttribute("data-labeled")
}

function tokenContext(tokens, index) {
  const prev = tokens[index - 1]
  const next = tokens[index + 1]
  return {
    prev: prev && prev.type === "text" ? prev.value : "",
    next: next && next.type === "text" ? next.value : "",
  }
}

function rollingSlotOf(record, tokens, index) {
  const token = tokens[index]
  const { prev, next } = tokenContext(tokens, index)
  if (token.value.includes(SPEED_TOKEN_UNIT)) return "speed"
  if (record.mode === "time") {
    let lastNumber = -1
    for (let cursor = tokens.length - 1; cursor >= 0; cursor -= 1) {
      if (tokens[cursor].type === "number") {
        lastNumber = cursor
        break
      }
    }
    return index === lastNumber ? "2" : null
  }
  if (/[kKmM]$/.test(token.value)) return "4"
  if (prev.endsWith(t("rolling-text.step")) || prev.endsWith(t("rolling-text.no"))) return "2"
  if (prev.endsWith(t("rolling-text.context")) || prev.endsWith(t("rolling-text.context-2"))) return "4"
  if (next.startsWith(t("rolling-text.s"))) return "2"
  return null
}

function rollingPaddedOf(record, tokens, index) {
  if (record.mode !== "time") return false
  const token = tokens[index]
  const { prev } = tokenContext(tokens, index)
  return prev.endsWith(":") || /^0\d/.test(token.value)
}

function rollingTimeSeconds(text) {
  const core = String(text).replace(/^本轮\s*/, "").trim()
  if (/^\d+s?$/.test(core)) return Number(core.endsWith("s") ? core.slice(0, -1) : core)
  const body = core.endsWith("s") ? core.slice(0, -1) : core
  const parts = body.split(":")
  if (parts.length < 2 || parts.length > 3) return null
  let total = 0
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    total = total * 60 + Number(part)
  }
  return total
}

function rollingDirection(record, oldText, target) {
  if (record.mode === "time") {
    const from = rollingTimeSeconds(oldText)
    const to = rollingTimeSeconds(target)
    if (from !== null && to !== null && from !== to) return to > from ? 1 : -1
  }
  const oldNumber = rollingTokens(oldText, false).find((token) => token.type === "number")
  const newNumber = rollingTokens(target, false).find((token) => token.type === "number")
  const from = oldNumber ? parseNumberValue(oldNumber.value) : null
  const to = newNumber ? parseNumberValue(newNumber.value) : null
  if (from !== null && to !== null && from !== to) return to > from ? 1 : -1
  return 1
}

function buildRollingLayer(doc, text, kind) {
  const layer = doc.createElement("span")
  layer.className = kind === "old" ? "num-roll-layer is-roll-old" : "num-roll-layer is-roll-new"
  for (const token of rollingTokens(text, false)) {
    if (token.type === "text") {
      const literal = doc.createElement("span")
      literal.className = "num-roll-lit"
      literal.textContent = token.value
      layer.appendChild(literal)
      continue
    }
    for (const char of token.value) {
      const cell = makeCell(doc, char, "")
      setCellRolling(cell, true)
      layer.appendChild(cell)
    }
  }
  return layer
}

function rollingHeight(layer) {
  const cell = typeof layer.querySelector === "function" ? layer.querySelector(".num-cell") : null
  return cell ? cellHeightPx(cell) : FALLBACK_STEP_PX
}

function stopRollingMotion(win, record) {
  cancelFrame(win, record)
  cancelRecordAnimations(record)
  record.rollToken += 1
  record.rolling = false
  record.tweenStart = null
}

function stopRollingChildren(record) {
  for (const controller of record.controllers) {
    if (controller && typeof controller.stop === "function") controller.stop()
  }
}

function renderRollingStatic(element, text, record, doc) {
  const tokens = rollingTokens(text, record.absorbSpeedUnit)
  const controllers = []
  const fragment = doc.createDocumentFragment()
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.type === "text") {
      const literal = doc.createElement("span")
      literal.className = "num-lit"
      literal.textContent = token.value
      fragment.appendChild(literal)
      continue
    }
    const child = doc.createElement("span")
    child.className = "num-token"
    const slot = rollingSlotOf(record, tokens, index)
    if (slot && typeof child.setAttribute === "function") child.setAttribute("data-slot", slot)
    const padded = rollingPaddedOf(record, tokens, index)
    child.textContent = token.value
    const numericOptions = {
      window: record.win,
      document: doc,
      accessible: true,
      padZeros: padded,
      minDigits: padded ? Math.max(2, token.value.length) : 1,
    }
    const controller = attachNumeric(child, numericOptions)
    if (controller) controllers.push(controller)
    fragment.appendChild(child)
  }
  mountChildren(element, fragment)
  syncRollingLabel(element, tokens)
  record.displayText = text
  record.targetText = text
  record.structureKey = rollingKey(tokens)
  record.controllers = controllers
  record.rolling = false
  record.tweenStart = null
  record.frameId = null
  record.frameKind = null
}

function startRollingStructureRoll(element, record, oldText, target, doc, win) {
  const oldLayer = buildRollingLayer(doc, oldText, "old")
  const newLayer = buildRollingLayer(doc, target, "new")
  const stage = doc.createElement("span")
  stage.className = "num-roll-stage"
  if (typeof stage.setAttribute === "function") stage.setAttribute("aria-hidden", "true")
  stage.appendChild(oldLayer)
  stage.appendChild(newLayer)
  mountChildren(element, stage)
  record.structureKey = ""
  record.controllers = []
  record.rolling = true
  record.tweenStart = null
  record.frameTick = 0
  const token = record.rollToken
  const direction = rollingDirection(record, oldText, target)
  const duration = DIGIT_ROLL_MS
  if (typeof oldLayer.animate === "function" && typeof newLayer.animate === "function") {
    const up = direction > 0
    const motions = [animateStep(oldLayer, 0, up ? -1 : 1, duration), animateStep(newLayer, up ? 1 : -1, 0, duration)].filter(Boolean)
    if (motions.length === 2) {
      record.animations = motions
      Promise.all(motions.map((animation) => animation.finished.catch(() => null))).then(() => {
        if (token !== record.rollToken || !record.rolling) return
        cancelRecordAnimations(record)
        record.rolling = false
        renderRollingStatic(element, target, record, doc)
      })
      return
    }
  }
  const height = rollingHeight(newLayer) > 0 ? rollingHeight(newLayer) : FALLBACK_STEP_PX
  const step = (timestamp) => {
    if (token !== record.rollToken || !record.rolling) return
    if (record.tweenStart === null) record.tweenStart = timestamp
    const elapsed = Math.max(0, timestamp - record.tweenStart)
    if (elapsed >= duration) {
      record.rolling = false
      record.frameId = null
      record.frameKind = null
      renderRollingStatic(element, target, record, doc)
      return
    }
    const eased = easeOutCubic(elapsed / duration)
    const oldY = direction > 0 ? -height * eased : height * eased
    const newY = direction > 0 ? height * (1 - eased) : -height * (1 - eased)
    if (oldLayer.style) oldLayer.style.transform = `translateY(${oldY.toFixed(4)}px)`
    if (newLayer.style) newLayer.style.transform = `translateY(${newY.toFixed(4)}px)`
    requestFrame(win, record, step)
  }
  requestFrame(win, record, step)
}

function applyRollingTarget(element, nextText, record, animate, doc, win) {
  const target = String(nextText)
  if (target === record.targetText) return false
  const tokens = rollingTokens(target, record.absorbSpeedUnit)
  const key = rollingKey(tokens)
  const oldText = record.displayText
  stopRollingMotion(win, record)
  if (key === record.structureKey && record.controllers.length > 0) {
    record.targetText = target
    record.displayText = target
    let numberIndex = 0
    for (const token of tokens) {
      if (token.type !== "number") continue
      const controller = record.controllers[numberIndex]
      numberIndex += 1
      if (controller) controller.update(token.value)
    }
    return true
  }
  stopRollingChildren(record)
  syncRollingLabel(element, tokens)
  record.targetText = target
  record.displayText = target
  if (!animate || reduceMotion(win) || oldText === "" || target === "" || oldText === target) {
    renderRollingStatic(element, target, record, doc)
    return true
  }
  startRollingStructureRoll(element, record, oldText, target, doc, win)
  return true
}

function bindRollingText(element, record, doc, win) {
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
      applyRollingTarget(element, String(value), record, true, doc, win)
    },
  })
  return true
}

export function attachRollingText(element, options = {}) {
  if (!element) return null
  const existing = rollingRecords.get(element)
  if (existing && existing.controller) return existing.controller
  const win = resolveWindow(options)
  const doc = resolveDocument(options, element)
  if (!doc) return null
  const initial = typeof element.textContent === "string" ? element.textContent : ""
  const record = {
    element,
    win,
    doc,
    mode: options.mode === "time" ? "time" : "detail",
    absorbSpeedUnit: options.absorbSpeedUnit === true,
    displayText: initial,
    targetText: initial,
    structureKey: "",
    controllers: [],
    rolling: false,
    rollToken: 0,
    tweenStart: null,
    frameId: null,
    frameKind: null,
    frameTick: 0,
    animations: [],
    rawText: null,
    controller: null,
  }
  rollingRecords.set(element, record)
  if (element.classList && typeof element.classList.add === "function") element.classList.add("status-roll")
  renderRollingStatic(element, initial, record, doc)
  bindRollingText(element, record, doc, win)
  const controller = {
    element,
    update(text) {
      return applyRollingTarget(element, String(text), record, true, doc, win)
    },
    stop() {
      stopRollingMotion(win, record)
      stopRollingChildren(record)
    },
    disconnect() {
      stopRollingMotion(win, record)
      stopRollingChildren(record)
    },
  }
  record.controller = controller
  return controller
}
