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

function isEnterKey(event) {
  return Boolean(event) && (event.key === "Enter" || event.keyCode === 13)
}

function isComposingEnter(event) {
  return isEnterKey(event) && (Boolean(event.isComposing) || event.keyCode === 229)
}

function createCompositionEnterGuard() {
  let composedEnter = false
  return {
    note(event) {
      if (isComposingEnter(event)) composedEnter = true
    },
    blocked(event) {
      if (!isEnterKey(event)) return false
      if (isComposingEnter(event)) {
        composedEnter = true
        return true
      }
      if (composedEnter) {
        composedEnter = false
        return true
      }
      return false
    },
  }
}

function fill(node, rows) {
  if (!node) return
  node.replaceChildren(...rows)
}

export { el, sleep, oneLine, fill, setBusy, retryButton, isEnterKey, isComposingEnter, createCompositionEnterGuard }
