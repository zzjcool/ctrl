export const OPEN_DELAY_MS = 120

export const CLOSE_DELAY_MS = 400

export const NARROW_BREAKPOINT_PX = 900

export const ESCAPE_ORDER = ["hoverMenu", "jobDrawer", "drawer", "proposalDrawer", "settingsDrawer", "panel"]

function isPoint(value) {
  return Boolean(value) && Number.isFinite(value.x) && Number.isFinite(value.y)
}

function cross(origin, first, second) {
  return (first.x - origin.x) * (second.y - origin.y) - (first.y - origin.y) * (second.x - origin.x)
}

function insideRect(target, rect) {
  if (!isPoint(target) || !rect) return false
  return target.x >= rect.left && target.x <= rect.right && target.y >= rect.top && target.y <= rect.bottom
}

function delayOf(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

export function inSafeTriangle(pointer, trigger, menuNearEdgeA, menuNearEdgeB) {
  if (!isPoint(pointer) || !isPoint(trigger) || !isPoint(menuNearEdgeA) || !isPoint(menuNearEdgeB)) return false
  if (cross(trigger, menuNearEdgeA, menuNearEdgeB) === 0) return false
  const atTrigger = cross(pointer, trigger, menuNearEdgeA)
  const atNearEdge = cross(pointer, menuNearEdgeA, menuNearEdgeB)
  const atReturn = cross(pointer, menuNearEdgeB, trigger)
  const below = atTrigger < 0 || atNearEdge < 0 || atReturn < 0
  const above = atTrigger > 0 || atNearEdge > 0 || atReturn > 0
  return !(below && above)
}

export function nearEdgeEndpoints(trigger, menu) {
  if (!trigger || !menu) return null
  const triggerMidX = (trigger.left + trigger.right) / 2
  const triggerMidY = (trigger.top + trigger.bottom) / 2
  const menuMidX = (menu.left + menu.right) / 2
  const menuMidY = (menu.top + menu.bottom) / 2
  const stacked = Math.abs(menuMidY - triggerMidY) >= Math.abs(menuMidX - triggerMidX)
  if (stacked) {
    const edgeY = menuMidY >= triggerMidY ? menu.top : menu.bottom
    return [
      { x: menu.left, y: edgeY },
      { x: menu.right, y: edgeY },
    ]
  }
  const edgeX = menuMidX >= triggerMidX ? menu.left : menu.right
  return [
    { x: edgeX, y: menu.top },
    { x: edgeX, y: menu.bottom },
  ]
}

export function hoverWiringEnabled(signals) {
  if (!signals || signals.canHover !== true) return false
  const width = Number(signals.width)
  return Number.isFinite(width) && width > NARROW_BREAKPOINT_PX
}

export function nextEscapeTarget(layers) {
  if (!layers) return null
  for (const name of ESCAPE_ORDER) {
    if (layers[name] === true) return name
  }
  return null
}

export function createHoverController(options = {}) {
  const openDelayMs = delayOf(options.openDelayMs, OPEN_DELAY_MS)
  const closeDelayMs = delayOf(options.closeDelayMs, CLOSE_DELAY_MS)
  const setTimer = options.setTimer || ((run, ms) => setTimeout(run, ms))
  const clearTimer = options.clearTimer || ((handle) => clearTimeout(handle))
  const onOpen = options.onOpen || (() => {})
  const onClose = options.onClose || (() => {})
  const geometryFor = options.geometryFor || (() => null)

  let openId = null
  let geometry = null
  let pendingId = null
  let openTimer = null
  let closeTimer = null

  function cancelOpen() {
    if (openTimer !== null) clearTimer(openTimer)
    openTimer = null
    pendingId = null
  }

  function cancelClose() {
    if (closeTimer !== null) clearTimer(closeTimer)
    closeTimer = null
  }

  function inTriangle(target) {
    if (geometry === null) return false
    return inSafeTriangle(target, geometry.anchor, geometry.nearEdgeA, geometry.nearEdgeB)
  }

  function inOpenArea(target) {
    if (geometry === null) return false
    return insideRect(target, geometry.trigger) || insideRect(target, geometry.menu)
  }

  function commitOpen() {
    openTimer = null
    const id = pendingId
    pendingId = null
    if (id === null || id === openId) return
    const previous = openId
    openId = id
    geometry = null
    if (previous !== null) onClose(previous)
    onOpen(id)
    geometry = geometryFor(id) || null
  }

  function commitClose() {
    closeTimer = null
    if (openId === null) return
    const id = openId
    openId = null
    geometry = null
    onClose(id)
  }

  return {
    openId() {
      return openId
    },

    pendingOpenId() {
      return pendingId
    },

    open(id) {
      if (id === null || id === undefined || id === openId) return openId
      cancelOpen()
      cancelClose()
      pendingId = id
      commitOpen()
      return openId
    },

    closeNow() {
      cancelOpen()
      cancelClose()
      commitClose()
      return openId
    },

    pointerAt(pointer, hoveredId) {
      const id = hoveredId === undefined || hoveredId === null ? null : hoveredId
      if (id !== null) {
        if (id === openId) {
          cancelClose()
          return "stay"
        }
        if (inTriangle(pointer)) {
          cancelOpen()
          cancelClose()
          return "protected"
        }
        if (pendingId === id) {
          cancelClose()
          return "pending"
        }
        cancelOpen()
        cancelClose()
        pendingId = id
        openTimer = setTimer(commitOpen, openDelayMs)
        return "scheduled"
      }
      if (openId === null) return "idle"
      if (inTriangle(pointer)) {
        cancelClose()
        return "protected"
      }
      if (inOpenArea(pointer)) {
        cancelClose()
        return "inside"
      }
      if (closeTimer === null) closeTimer = setTimer(commitClose, closeDelayMs)
      return "closing"
    },

    dispose() {
      cancelOpen()
      cancelClose()
    },
  }
}
