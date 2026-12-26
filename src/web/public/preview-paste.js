import { t, onLocaleChange } from "./i18n.js"
export const PASTE_PREVIEW_MODE = "paste"

const PASTE_PREVIEW_KIND = "data-preview-kind"

const PASTE_PREVIEW_TEXT = "data-preview-text"

const PASTE_PREVIEW_META = "data-preview-meta"

const PASTE_PREVIEW_TITLE = "data-preview-title"

let COPY_LABEL = t("preview-paste.copy-full-text")
onLocaleChange(() => { COPY_LABEL = t("preview-paste.copy-full-text") })

let COPIED_LABEL = t("tools.copied")
onLocaleChange(() => { COPIED_LABEL = t("tools.copied") })

let COPY_FAILED_LABEL = t("focus.copy-failed")
onLocaleChange(() => { COPY_FAILED_LABEL = t("focus.copy-failed") })

const COPY_RESET_MS = 1200

function isPasteTrigger(trigger) {
  if (!trigger || typeof trigger.getAttribute !== "function") return false
  return String(trigger.getAttribute(PASTE_PREVIEW_KIND) ?? "") === PASTE_PREVIEW_MODE
}

function triggerText(trigger) {
  if (!isPasteTrigger(trigger)) return ""
  const text = trigger.getAttribute(PASTE_PREVIEW_TEXT)
  return typeof text === "string" ? text : ""
}

function metaText(text) {
  const chars = [...String(text ?? "")].length
  const lines = String(text ?? "").split(/\r\n|\r|\n/u).length
  return t("composer.0-chars-1-lines", [chars, lines])
}

export function pastePreviewAttachment(trigger) {
  if (!isPasteTrigger(trigger)) return null
  if (triggerText(trigger) === "") return null
  return { kind: PASTE_PREVIEW_MODE, url: "" }
}

export function pastePreviewTitle(trigger, fallback) {
  if (!isPasteTrigger(trigger)) return fallback
  const title = trigger.getAttribute(PASTE_PREVIEW_TITLE)
  return typeof title === "string" && title !== "" ? title : t("composer.pasted-text-0", [metaText(triggerText(trigger))])
}

export function pastePreviewChrome(doc, trigger) {
  if (!doc) return
  const paste = isPasteTrigger(trigger)
  const tab = typeof doc.getElementById === "function" ? doc.getElementById("preview-open-tab") : null
  const reload = typeof doc.getElementById === "function" ? doc.getElementById("preview-reload") : null
  if (tab) {
    tab.hidden = paste
    if (paste && typeof tab.removeAttribute === "function") tab.removeAttribute("href")
  }
  if (reload) reload.hidden = paste
}

async function copyPasteText(text, doc) {
  const view = doc.defaultView || (typeof window !== "undefined" ? window : null)
  const clipboard = view && view.navigator ? view.navigator.clipboard : null
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  if (typeof doc.execCommand !== "function" || !doc.body) return false
  const area = doc.createElement("textarea")
  area.className = "preview-copy-input"
  area.value = text
  area.setAttribute("readonly", "")
  doc.body.appendChild(area)
  if (typeof area.select === "function") area.select()
  let ok = false
  try {
    ok = Boolean(doc.execCommand("copy"))
  } catch {
    ok = false
  }
  area.remove()
  return ok
}

function bindCopy(button, trigger, doc) {
  let timer = 0
  button.addEventListener("click", async () => {
    const text = triggerText(trigger)
    const copied = await copyPasteText(text, doc)
    button.textContent = copied ? COPIED_LABEL : COPY_FAILED_LABEL
    const view = doc.defaultView || (typeof window !== "undefined" ? window : null)
    if (view && typeof view.clearTimeout === "function" && timer) view.clearTimeout(timer)
    if (view && typeof view.setTimeout === "function") {
      timer = view.setTimeout(() => {
        button.textContent = COPY_LABEL
      }, COPY_RESET_MS)
    }
  })
}

export function pastePreviewMount(doc, body, trigger) {
  if (!body || typeof body.replaceChildren !== "function") return null
  const source = triggerText(trigger)
  const meta = trigger.getAttribute(PASTE_PREVIEW_META)
  const host = doc.createElement("div")
  host.className = "preview-paste"
  const bar = doc.createElement("div")
  bar.className = "preview-paste-bar"
  const count = doc.createElement("span")
  count.className = "preview-paste-meta"
  count.textContent = typeof meta === "string" && meta !== "" ? meta : metaText(source)
  const copy = doc.createElement("button")
  copy.type = "button"
  copy.className = "preview-copy"
  copy.textContent = COPY_LABEL
  copy.setAttribute("aria-label", t("preview-paste.copy-full-pasted-text"))
  copy.setAttribute("aria-live", "polite")
  bindCopy(copy, trigger, doc)
  bar.appendChild(count)
  bar.appendChild(copy)
  const pre = doc.createElement("pre")
  pre.className = "preview-text"
  pre.textContent = source
  host.appendChild(bar)
  host.appendChild(pre)
  body.replaceChildren(host)
  return pre
}
