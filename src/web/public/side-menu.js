export const NARROW_BREAKPOINT_PX = 900

export const ESCAPE_ORDER = ["work", "sideMenu", "jobDrawer", "drawer", "proposalDrawer", "settingsDrawer", "panel"]

export function nextEscapeTarget(layers) {
  if (!layers) return null
  for (const name of ESCAPE_ORDER) {
    if (layers[name] === true) return name
  }
  return null
}

export function createSideMenuState(options = {}) {
  const onOpen = options.onOpen || (() => {})
  const onClose = options.onClose || (() => {})

  let openId = null

  function open(id) {
    if (id === null || id === undefined || id === openId) return openId
    const previous = openId
    openId = id
    if (previous !== null) onClose(previous)
    onOpen(id)
    return openId
  }

  function close() {
    if (openId === null) return null
    const id = openId
    openId = null
    onClose(id)
    return null
  }

  function toggle(id) {
    if (id === null || id === undefined) return openId
    return id === openId ? close() : open(id)
  }

  return {
    openId() {
      return openId
    },

    open,

    close,

    toggle,
  }
}
