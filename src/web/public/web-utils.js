import { t } from "./i18n.js"
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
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
  const button = el("button", "ui-retry", t("boot.retry"))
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

let pageLoadSettled = null

let pageLoadWaiters = []

function watchPageLoad() {
  if (typeof window === "undefined" || typeof document === "undefined") return
  if (document.readyState === "complete" || typeof window.addEventListener !== "function" || typeof window.setTimeout !== "function") {
    pageLoadSettled = true
    return
  }
  pageLoadSettled = false
  window.addEventListener(
    "load",
    () => {
      window.setTimeout(() => {
        pageLoadSettled = true
        const waiters = pageLoadWaiters
        pageLoadWaiters = []
        for (const run of waiters) {
          try {
            run()
          } catch {}
        }
      }, 0)
    },
    { once: true },
  )
}

watchPageLoad()

function whenPageLoaded(run) {
  if (pageLoadSettled === null) watchPageLoad()
  if (pageLoadSettled !== false) {
    run()
    return () => {}
  }
  let cancelled = false
  const waiter = () => {
    if (!cancelled) run()
  }
  pageLoadWaiters.push(waiter)
  return () => {
    cancelled = true
    const at = pageLoadWaiters.indexOf(waiter)
    if (at >= 0) pageLoadWaiters.splice(at, 1)
  }
}

export { el, oneLine, fill, setBusy, retryButton, isEnterKey, isComposingEnter, createCompositionEnterGuard, whenPageLoaded }
