export const SPEED_FORMAT_MS = 460
export const SPEED_UNIT = "tok/s"

function speedPlainText(value) {
  const rounded = Math.round(value)
  return rounded < 1 ? "0" : String(rounded)
}

function speedDecKText(value) {
  return `${(Math.round(value) / 1000).toFixed(1)}k`
}

function speedIntKText(value) {
  return `${Math.min(999, Math.round(value / 1000))}k`
}

function nearestHundred(value) {
  return Math.round(value / 100) * 100
}

export function buildSpeedUnits(from, to, fromKind, toKind) {
  const units = []
  const up = to >= from
  const dir = up ? 1 : -1
  const pushRoll = (fromText, toText) => {
    if (fromText !== toText) units.push({ type: "roll", fromText, toText, dir })
  }
  const pushCount = (a, b, mode) => {
    if (Math.abs(b - a) > 0.001) units.push({ type: "count", a, b, dir, mode })
  }
  if (fromKind === toKind) {
    pushCount(from, to, fromKind)
    return units
  }
  if (fromKind === "plain" && toKind === "decK") {
    if (from < 1000 && to >= 1000) {
      const kStart = nearestHundred(from)
      pushRoll(speedPlainText(from), speedDecKText(kStart))
      pushCount(kStart, to, "decK")
    } else {
      pushRoll(speedPlainText(from), speedDecKText(to))
    }
    return units
  }
  if (fromKind === "decK" && toKind === "plain") {
    if (from < 1000 && to < 1000) {
      pushRoll(speedDecKText(from), speedPlainText(to))
      return units
    }
    const kEnd = nearestHundred(to)
    if (from !== kEnd) pushCount(from, kEnd, "decK")
    pushRoll(speedDecKText(kEnd), speedPlainText(to))
    return units
  }
  if (fromKind === "decK" && toKind === "intK") {
    if (from < 9900) pushCount(from, 9900, "decK")
    pushRoll(speedDecKText(Math.max(from, 9900)), speedIntKText(10000))
    pushCount(10000, to, "intK")
    return units
  }
  if (fromKind === "intK" && toKind === "decK") {
    if (from > 10000) pushCount(from, 10000, "intK")
    pushRoll(speedIntKText(10000), speedDecKText(9900))
    pushCount(9900, to, "decK")
    return units
  }
  if (fromKind === "intK" && toKind === "plain") {
    if (from > 10000) pushCount(from, 10000, "intK")
    pushRoll(speedIntKText(10000), speedDecKText(9900))
    const kEnd = nearestHundred(to)
    if (9900 !== kEnd) pushCount(9900, kEnd, "decK")
    pushRoll(speedDecKText(kEnd), speedPlainText(to))
    return units
  }
  if (fromKind === "plain" && toKind === "intK") {
    const kStart = nearestHundred(from)
    pushRoll(speedPlainText(from), speedDecKText(kStart))
    if (kStart < 9900) pushCount(kStart, 9900, "decK")
    pushRoll(speedDecKText(9900), speedIntKText(10000))
    pushCount(10000, to, "intK")
    return units
  }
  pushCount(from, to, toKind)
  return units
}

export function assignTimelineDurations(units, total) {
  const rolls = units.filter((unit) => unit.type === "roll")
  const counts = units.filter((unit) => unit.type === "count")
  for (const unit of counts) {
    const divisor = unit.mode === "intK" ? 1000 : unit.mode === "decK" ? 100 : 1
    const raw = Math.max(1, Math.round(Math.abs(unit.b - unit.a) / divisor))
    unit.steps = unit.mode === "plain" ? Math.min(6, raw) : raw > 12 ? 8 : raw
  }
  if (counts.length === 0) {
    const duration = total / Math.max(1, rolls.length)
    for (const unit of rolls) unit.dur = duration
  } else {
    const rollMs = rolls.length === 0 ? 0 : rolls.length === 1 ? 190 : 105
    const countTotal = Math.max(0, total - rolls.length * rollMs)
    const weightSum = counts.reduce((sum, unit) => sum + unit.steps, 0) || counts.length
    for (const unit of counts) unit.dur = Math.max(22, (countTotal * unit.steps) / weightSum)
    const assigned = counts.reduce((sum, unit) => sum + unit.dur, 0)
    if (assigned > 0 && Math.abs(assigned - countTotal) > 0.01) {
      const scale = countTotal / assigned
      for (const unit of counts) unit.dur *= scale
    }
    for (const unit of rolls) unit.dur = rollMs
  }
  let cursor = 0
  for (const unit of units) {
    unit.start = cursor
    cursor += unit.dur
    unit.end = cursor
  }
  return cursor
}

function makeRollLayer(doc, numberText, compact, kit) {
  const layer = doc.createElement("span")
  layer.className = "num-roll-layer"
  if (kit.accessible) layer.setAttribute("aria-hidden", "true")
  if (compact && typeof layer.setAttribute === "function") layer.setAttribute("data-compact", "true")
  for (const char of numberText) {
    const cell = kit.makeCell(doc, char, "")
    kit.setCellRolling(cell, true)
    layer.appendChild(cell)
  }
  return layer
}

export function buildRollPlan(kit, element, record, unit, doc) {
  const part = doc.createElement("span")
  part.className = "num-part is-format-rolling"
  if (record.accessible === true && typeof part.setAttribute === "function") part.setAttribute("aria-hidden", "true")
  const oldCompact = kit.numberKind(unit.fromText) !== "plain"
  const newCompact = kit.numberKind(unit.toText) !== "plain"
  const kitWithA11y = { ...kit, accessible: record.accessible === true }
  const oldLayer = makeRollLayer(doc, unit.fromText, oldCompact, kitWithA11y)
  const newLayer = makeRollLayer(doc, unit.toText, newCompact, kitWithA11y)
  oldLayer.className = "num-roll-layer is-roll-old"
  newLayer.className = "num-roll-layer is-roll-new"
  part.appendChild(oldLayer)
  part.appendChild(newLayer)
  const fragment = doc.createDocumentFragment()
  fragment.appendChild(part)
  const context = record.tweenContext
  if (context.space.length > 0) fragment.appendChild(kit.makeCell(doc, " ", "is-space"))
  if (context.unit.length > 0) {
    const unitEl = doc.createElement("span")
    unitEl.className = "num-unit"
    for (const char of [...context.unit]) unitEl.appendChild(kit.makeCell(doc, char, "is-unit"))
    fragment.appendChild(unitEl)
  }
  kit.mountChildren(element, fragment)
  if (typeof element.setAttribute === "function") {
    const layoutLen = newCompact ? kit.compactLayoutKey : kit.lengthKey(unit.toText)
    element.setAttribute("data-len", layoutLen)
  }
  record.rollPlan = { unit, part, oldLayer, newLayer, height: kit.cellHeightPx(part) }
  record.plan = null
}

function offsetLayerGlyphs(layer, y) {
  for (const cell of layer.querySelectorAll(".num-cell")) {
    const glyph = cell.querySelector(".num-glyph")
    if (glyph && glyph.style) glyph.style.transform = `translateY(${y.toFixed(4)}px)`
  }
}

export function updateRollFrame(kit, element, record, unit, progress, doc) {
  if (!record.rollPlan || record.rollPlan.unit !== unit) buildRollPlan(kit, element, record, unit, doc)
  const plan = record.rollPlan
  const eased = kit.easeOutCubic(progress)
  const height = plan.height > 0 ? plan.height : kit.fallbackStepPx
  const oldY = unit.dir > 0 ? -height * eased : height * eased
  const newY = unit.dir > 0 ? height * (1 - eased) : -height * (1 - eased)
  offsetLayerGlyphs(plan.oldLayer, oldY)
  offsetLayerGlyphs(plan.newLayer, newY)
  const fromValue = kit.parseNumberValue(unit.fromText)
  const toValue = kit.parseNumberValue(unit.toText)
  if (fromValue !== null && toValue !== null) record.displayValue = fromValue + (toValue - fromValue) * eased
  const visibleText = progress < 0.5 ? unit.fromText : unit.toText
  const context = record.tweenContext
  record.displayText = context.space.length > 0 ? `${visibleText} ${context.unit}` : visibleText
}
