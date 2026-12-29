let hooks = { onBegin: () => {}, onEnd: () => {} }
let depth = 0

export function setReadingLayoutHooks(next) {
  const source = next && typeof next === "object" ? next : {}
  if (typeof source.onBegin === "function") hooks = { ...hooks, onBegin: source.onBegin }
  if (typeof source.onEnd === "function") hooks = { ...hooks, onEnd: source.onEnd }
}

export function beginReadingLayout() {
  if (depth === 0) {
    try {
      hooks.onBegin()
    } catch {}
  }
  depth += 1
  return depth
}

export function endReadingLayout() {
  if (depth <= 0) return 0
  depth -= 1
  if (depth === 0) {
    try {
      hooks.onEnd()
    } catch {}
  }
  return depth
}

export function withReadingLayout(fn) {
  beginReadingLayout()
  try {
    return fn()
  } finally {
    endReadingLayout()
  }
}
