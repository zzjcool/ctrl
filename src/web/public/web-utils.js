function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function setBusy(button, busy) {
  if (!button) return
  const on = busy === true
  button.disabled = on
  button.classList.toggle("is-busy", on)
  button.setAttribute("aria-busy", on ? "true" : "false")
}

function oneLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim()
}

function retryButton(onRetry) {
  const button = el("button", "ui-retry", "重试")
  button.type = "button"
  button.addEventListener("click", onRetry)
  return button
}

function fill(node, rows) {
  if (!node) return
  node.replaceChildren(...rows)
}

export { el, sleep, oneLine, fill, setBusy, retryButton }
