function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function oneLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim()
}

export { el, sleep, oneLine }
