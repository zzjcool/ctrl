import { t, onLocaleChange } from "./i18n.js"
import { HTML_REFLOW_MESSAGE, htmlFit, htmlMount } from "./html.js"
import { iconMarkup } from "./icons.js"
import { attachmentDisplayName, mediaUrl } from "./images.js"
import { previewVideoLoad, videoAttachment, videoPause } from "./video-media.js"
import { previewParse } from "./markdown.js"
import { PASTE_PREVIEW_MODE, pastePreviewAttachment, pastePreviewChrome, pastePreviewMount, pastePreviewTitle } from "./preview-paste.js"
import { escapeTaken, overlayDepth } from "./overlay.js"
import { createSheetDrawer, prepareSheet } from "./drawer.js"
import { previewConceal, previewContentBusy, previewDeadline, previewEnterContent, previewHideDone, previewLeaveContent, previewReduced, previewReveal, previewSleep } from "./preview-motion.js"
import { withReadingLayout } from "./reading-layout.js"

const PREVIEW_SRC = "data-preview-src"
const PREVIEW_IMAGE = "data-preview-image"
const PREVIEW_IMAGE_URL = "data-preview-image-url"
const PREVIEW_KIND = "data-preview-kind"
const PREVIEW_URL = "data-preview-url"
const PREVIEW_ATTACHMENT_PREFIX = "/api/v1/preview?attachment="
const PREVIEW_HTML_MODE = "html"
const PREVIEW_ATTACHMENT_HTML_MODE = "attach-html"
const PREVIEW_IMAGE_MODE = "image"
const PREVIEW_TEXT_MODE = "text"
const PREVIEW_PDF_MODE = "pdf"
const PREVIEW_TEXT_CLASS = "preview-text"
const PREVIEW_PDF_CLASS = "preview-pdf-frame"
const PREVIEW_FENCE = ".fence-preview"
const PREVIEW_IMAGE_CLASS = "preview-image"
const PREVIEW_IMAGE_ICON = "image"
const PREVIEW_STATE = "data-preview-state"
const PREVIEW_PATHS = "data-preview-paths"
const PREVIEW_PATH = "data-preview-path"
const PREVIEW_CARD = "preview-card"
const PREVIEW_PANEL = "preview-panel"
const PREVIEW_BODY = "preview-panel-body"
const PREVIEW_NAME = "preview-panel-name"
const PREVIEW_BACK = "preview-back"
const PREVIEW_RELOAD = "preview-reload"
const PREVIEW_TAB = "preview-open-tab"
const PREVIEW_MAX = "preview-max"
const PREVIEW_DOC = "preview-doc"
const PREVIEW_REQUEST = "/api/v1/preview?path="
const PREVIEW_OPEN_CLASS = "is-open"
const PREVIEW_SPLIT_CLASS = "has-preview"
const PREVIEW_SHEET_CLASS = "preview-sheet-open"
const PREVIEW_MAX_CLASS = "has-preview-max"
const PREVIEW_MAX_KEY = "preview.fullscreen."
const PREVIEW_MAX_ICON = "maximize"
const PREVIEW_MAX_EXIT_ICON = "compress"
const PREVIEW_STAGE = ".stage"
const PREVIEW_NOT_FOUND = "404"
const PREVIEW_SRC_LIMIT = 64
const PREVIEW_SRC_LISTED = 3
const PREVIEW_TOKEN = "data-html-token"
const PREVIEW_REFLOW_STEP = 40
const PREVIEW_SLIDE_MS = 120
const PREVIEW_WIDE_MIN = 920
const PREVIEW_TIMEOUT_MS = 20_000
export const PREVIEW_FILE_LIMIT = 1310720
const PREVIEW_HEIGHT_LIMIT = 100000
const PREVIEW_FILE_CEILING = `${PREVIEW_FILE_LIMIT / (1024 * 1024)}MB`

let previewListening = null
let previewTrigger = null
let previewFile = ""
let previewImages = []
let previewMode = PREVIEW_HTML_MODE
let previewUrl = ""
let previewFailed = false
let previewSeq = 0
let previewObserver = null
let previewOverlay = null
let previewOverlayDoc = null
let previewReturn = null
let previewHideTimer = 0
let previewHideWindow = null
let previewSheetCovered = false
function previewWindow() {
  return typeof window === "undefined" ? null : window
}
function previewDocument() {
  const win = previewWindow()
  return win && win.document ? win.document : typeof document === "undefined" ? null : document
}
function previewElement(doc, id) {
  return doc && typeof doc.getElementById === "function" ? (doc.getElementById(id) ?? null) : null
}
function previewWide(doc) {
  const views = [doc && doc.defaultView, previewWindow()]
  for (const win of views) {
    if (win && typeof win.innerWidth === "number" && win.innerWidth > 0) return win.innerWidth >= PREVIEW_WIDE_MIN
  }
  for (const win of views) {
    if (!win || typeof win.matchMedia !== "function") continue
    const query = win.matchMedia(`(min-width: ${PREVIEW_WIDE_MIN}px)`)
    if (query && typeof query.matches === "boolean") return query.matches
  }
  const root = doc && doc.documentElement
  return Boolean(root && typeof root.clientWidth === "number" && root.clientWidth >= PREVIEW_WIDE_MIN)
}

function previewOverlayFor(doc) {
  if (previewOverlay !== null && previewOverlayDoc === doc) return previewOverlay
  previewOverlayDoc = doc
  previewOverlay = createSheetDrawer({
    id: "preview",
    doc,
    trap: () => (previewWide(doc) ? "none" : undefined),
    surface: () => previewElement(doc, PREVIEW_PANEL),
    closeDelay: previewReduced(doc) ? 0 : PREVIEW_SLIDE_MS,
    returnFocusTo: () => previewReturn,
    onClose: () => previewFinish(doc),
  })
  return previewOverlay
}

function previewStage(doc) {
  return doc && typeof doc.querySelector === "function" ? (doc.querySelector(PREVIEW_STAGE) ?? null) : null
}

function previewPage(doc) {
  return doc && typeof doc.querySelector === "function" ? (doc.querySelector(".page") ?? null) : null
}

export function previewName(file) {
  const parts = String(file ?? "").split("/").filter((part) => part !== "")
  return parts.length === 0 ? "" : parts[parts.length - 1]
}

function previewDisplayName(file) {
  return attachmentDisplayName(file) || previewName(file)
}

export function previewRequest(file) {
  return PREVIEW_REQUEST + encodeURIComponent(previewName(file))
}

function previewStore(doc) {
  for (const win of [doc && doc.defaultView, previewWindow()]) {
    const store = win && win.localStorage ? win.localStorage : null
    if (!store) continue
    if (typeof store.getItem !== "function" || typeof store.setItem !== "function" || typeof store.removeItem !== "function") continue
    return store
  }
  return null
}

function previewMaxKey(file) {
  return PREVIEW_MAX_KEY + previewName(file)
}

function previewMaxStored(doc, file) {
  const store = previewStore(doc)
  if (!store) return false
  try {
    return store.getItem(previewMaxKey(file)) === "1"
  } catch {
    return false
  }
}

function previewMaxRemember(doc, file, max) {
  const store = previewStore(doc)
  if (!store || file === "") return false
  try {
    if (max) store.setItem(previewMaxKey(file), "1")
    else store.removeItem(previewMaxKey(file))
  } catch {
    return false
  }
  return true
}

function previewMaxPaint(doc, max) {
  const button = previewElement(doc, PREVIEW_MAX)
  if (!button) return null
  if (typeof button.setAttribute === "function") {
    button.setAttribute("aria-pressed", max ? "true" : "false")
    button.setAttribute("aria-label", max ? t("preview.exit-full-screen") : t("preview.full-screen"))
  }
  button.innerHTML = iconMarkup(max ? PREVIEW_MAX_EXIT_ICON : PREVIEW_MAX_ICON)
  return button
}

function previewMaxApply(stage, doc, max) {
  return withReadingLayout(() => {
    const panel = previewElement(doc, PREVIEW_PANEL)
    if (panel) panel.classList.toggle("is-max", max)
    if (stage) {
      if (max) stage.classList.add(PREVIEW_MAX_CLASS)
      else stage.classList.remove(PREVIEW_MAX_CLASS)
    }
    previewMaxPaint(doc, max)
    return stage !== null && stage !== undefined
  })
}

function previewRemeasure(doc) {
  const body = previewElement(doc, PREVIEW_BODY)
  const host = body && typeof body.querySelector === "function" ? body.querySelector(`.${PREVIEW_DOC}`) : null
  if (!host) return false
  return previewReflow(host)
}

function previewRemeasureSoon(doc) {
  const win = (doc && doc.defaultView) || previewWindow()
  if (win && typeof win.requestAnimationFrame === "function") {
    win.requestAnimationFrame(() => previewRemeasure(doc))
    return true
  }
  return previewRemeasure(doc)
}

function previewMaxToggle(doc) {
  const stage = previewStage(doc)
  if (!stage) return false
  const max = !stage.classList.contains(PREVIEW_MAX_CLASS)
  return withReadingLayout(() => {
    previewMaxApply(stage, doc, max)
    previewMaxRemember(doc, previewFile, max)
    previewRemeasureSoon(doc)
    return true
  })
}

function previewText(value) {
  const text = String(value ?? "")
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;")
}

function previewCard(doc, file, image, meta) {
  const card = doc.createElement("button")
  card.className = PREVIEW_CARD
  card.setAttribute("type", "button")
  card.setAttribute(PREVIEW_PATH, file)
  card.setAttribute("title", file)
  if (image) card.setAttribute(PREVIEW_IMAGE, "1")
  const info = meta !== null && typeof meta === "object" ? meta : null
  const note = info !== null && typeof info.note === "string" ? info.note.trim() : ""
  const label = info !== null && typeof info.label === "string" && info.label !== "" ? info.label : t("tools.preview")
  const name = previewText(previewDisplayName(file))
  if (note === "") {
    card.innerHTML =
      iconMarkup(image ? PREVIEW_IMAGE_ICON : "file", "preview-icon") +
      `<span class="preview-file">${name}</span>` +
      `<span class="preview-open">${previewText(label)}</span>` +
      iconMarkup("chevron-right", "preview-chevron")
    return card
  }
  card.classList.add("preview-card-rich")
  card.innerHTML =
    iconMarkup(image ? PREVIEW_IMAGE_ICON : "file", "preview-icon") +
    `<span class="preview-card-body"><span class="preview-file">${name}</span><span class="preview-meta">${previewText(note)}</span></span>` +
    `<span class="preview-open">${previewText(label)}</span>` +
    iconMarkup("chevron-right", "preview-chevron")
  return card
}

export function previewCardNode(doc, file, meta) {
  const owner = doc !== null && doc !== undefined ? doc : previewDocument()
  if (!owner) return null
  return previewCard(owner, file, false, meta)
}

export function previewBind() {
  previewListen()
}

export function previewPaint(host) {
  if (!host || typeof host.getAttribute !== "function" || typeof host.hasAttribute !== "function") return null
  if (!host.hasAttribute(PREVIEW_SRC)) return null
  const source = String(host.getAttribute(PREVIEW_SRC) ?? "")
  if (host.getAttribute(PREVIEW_PATHS) === source) {
    const painted = typeof host.querySelector === "function" ? host.querySelector(`.${PREVIEW_CARD}`) : null
    if (painted) return null
  }
  const checked = previewParse(source)
  if (!checked.ok) {
    host.setAttribute(PREVIEW_STATE, "invalid")
    return null
  }
  const doc = host.ownerDocument ?? previewDocument()
  if (!doc || typeof doc.createElement !== "function") return null
  const image = host.hasAttribute(PREVIEW_IMAGE)
  const box = doc.createElement("div")
  box.className = "preview-cards"
  for (const file of checked.paths) box.appendChild(previewCard(doc, file, image))
  const code = typeof host.querySelector === "function" ? host.querySelector("pre") : null
  if (code && typeof host.replaceChild === "function") host.replaceChild(box, code)
  else if (typeof host.appendChild === "function") host.appendChild(box)
  else return null
  host.setAttribute(PREVIEW_STATE, "ok")
  host.setAttribute(PREVIEW_PATHS, source)
  previewListen()
  return box
}

function previewStopWatch() {
  if (previewObserver && typeof previewObserver.disconnect === "function") previewObserver.disconnect()
  previewObserver = null
}

function previewReflow(host) {
  if (!host || typeof host.getAttribute !== "function") return false
  htmlFit(host)
  const token = String(host.getAttribute(PREVIEW_TOKEN) ?? "")
  if (token === "") return false
  if (host.isConnected === false) return false
  const frame = typeof host.querySelector === "function" ? host.querySelector("iframe") : null
  const target = frame ? frame.contentWindow : null
  if (!target || typeof target.postMessage !== "function") return false
  target.postMessage({ type: HTML_REFLOW_MESSAGE, token }, "*")
  return true
}

function previewWatch(body, host) {
  previewStopWatch()
  const win = previewWindow()
  const Observer = win && typeof win.ResizeObserver === "function" ? win.ResizeObserver : null
  if (!Observer) return null
  let width = 0
  let height = 0
  const observer = new Observer((entries) => {
    const entry = entries && entries.length > 0 ? entries[0] : null
    const rect = entry && entry.contentRect ? entry.contentRect : null
    const next = rect ? Number(rect.width) : 0
    const tall = rect ? Number(rect.height) : 0
    if (!Number.isFinite(next) || next <= 0) return
    if (width === 0) {
      width = next
      if (Number.isFinite(tall) && tall > 0) height = tall
      return
    }
    const wide = Math.abs(next - width) > PREVIEW_REFLOW_STEP
    const grown = height > 0 && Number.isFinite(tall) && Math.abs(tall - height) > PREVIEW_REFLOW_STEP
    if (!wide && !grown) return
    width = next
    if (height > 0 && Number.isFinite(tall) && tall > 0) height = tall
    previewReflow(host)
  })
  if (typeof observer.observe !== "function") return null
  previewObserver = observer
  observer.observe(body)
  return observer
}

function previewImageName(source) {
  const marker = "?path="
  const at = source.indexOf(marker)
  if (at < 0) return previewName(source)
  try {
    return previewName(decodeURIComponent(source.slice(at + marker.length)))
  } catch {
    return previewName(source)
  }
}

function previewImageList(trigger) {
  const host = trigger && typeof trigger.closest === "function" ? trigger.closest(PREVIEW_FENCE) : null
  if (!host || typeof host.hasAttribute !== "function" || !host.hasAttribute(PREVIEW_IMAGE)) return []
  const checked = previewParse(String(host.getAttribute(PREVIEW_SRC) ?? ""))
  return checked.ok ? checked.paths.map((file) => mediaUrl(file)) : []
}

function previewDirectImage(trigger) {
  if (!trigger || typeof trigger.getAttribute !== "function") return ""
  const raw = String(trigger.getAttribute(PREVIEW_IMAGE_URL) ?? "").trim()
  return raw.startsWith("/") ? raw : ""
}

function previewAttachment(trigger) {
  if (!trigger || typeof trigger.getAttribute !== "function") return null
  const kind = String(trigger.getAttribute(PREVIEW_KIND) ?? "")
  if (kind === PASTE_PREVIEW_MODE) return pastePreviewAttachment(trigger)
  if (kind === "video") return videoAttachment(trigger)
  if (kind !== "text" && kind !== "html" && kind !== "pdf") return null
  const raw = String(trigger.getAttribute(PREVIEW_URL) ?? "")
  if (!raw.startsWith(PREVIEW_ATTACHMENT_PREFIX)) return null
  const name = raw.slice(PREVIEW_ATTACHMENT_PREFIX.length)
  return /^[A-Za-z0-9%._~-]+$/.test(name) ? { kind, url: raw } : null
}

function previewImageSrc(img) {
  const attribute = img && typeof img.getAttribute === "function" ? img.getAttribute("src") : ""
  const raw = typeof attribute === "string" && attribute !== "" ? attribute : img && typeof img.src === "string" ? img.src : ""
  const text = String(raw ?? "").trim()
  return text.length > PREVIEW_SRC_LIMIT ? `${text.slice(0, PREVIEW_SRC_LIMIT)}…` : text
}

function previewImageBroken(failed) {
  const listed = failed.slice(0, PREVIEW_SRC_LISTED).join(t("format.listSeparator"))
  if (failed.length <= 1) return t("format.colon", [`${t("preview.failed-to-load-file")}${t("preview.network-error")}`, listed])
  return t("preview.0-1-2-3-failed", [t("preview.failed-to-load-file"), t("preview.network-error"), listed, failed.length])
}

function previewImageMount(doc, body, sources, seq) {
  if (sources.length === 0 || sources.includes("")) {
    previewStatus(doc, body, t("preview.failed-to-load-file") + PREVIEW_NOT_FOUND, true)
    return null
  }
  body.replaceChildren()
  const host = doc.createElement("div")
  host.className = PREVIEW_IMAGE_CLASS
  host.setAttribute(PREVIEW_IMAGE, "1")
  body.appendChild(host)
  const failed = []
  for (const source of sources) {
    const img = doc.createElement("img")
    img.setAttribute("src", source)
    img.setAttribute("alt", previewDisplayName(previewImageName(source)))
    img.addEventListener("error", () => {
      if (seq !== previewSeq) return
      const broken = previewImageSrc(img)
      if (!failed.includes(broken)) failed.push(broken)
      previewStatus(doc, body, previewImageBroken(failed), true)
    })
    host.appendChild(img)
  }
  previewEnterContent(body, doc)
  return host
}

export function previewSourceTooLarge(source) {
  const text = String(source ?? "")
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length > PREVIEW_FILE_LIMIT
  return text.length > PREVIEW_FILE_LIMIT
}

function previewStatus(doc, body, text, retry) {
  previewFailed = text !== t("preview.loading")
  videoPause(doc)
  body.replaceChildren()
  const line = doc.createElement("p")
  line.className = "preview-status"
  line.setAttribute("role", "status")
  line.textContent = text
  body.appendChild(line)
  if (retry !== true) { previewEnterContent(body, doc); return line }
  const button = doc.createElement("button")
  button.className = "preview-retry"
  button.setAttribute("type", "button")
  button.textContent = t("boot.retry")
  button.addEventListener("click", () => {
    previewSeq += 1
    void previewLoad(doc, previewFile, previewSeq)
  })
  body.appendChild(button)
  previewEnterContent(body, doc)
  return line
}

function previewPdfMount(doc, body, url, seq) {
  if (url === "") {
    previewStatus(doc, body, t("preview.failed-to-load-file") + PREVIEW_NOT_FOUND, true)
    return null
  }
  body.replaceChildren()
  const frame = doc.createElement("iframe")
  frame.className = PREVIEW_PDF_CLASS
  frame.setAttribute("title", previewDisplayName(previewFile))
  frame.setAttribute("src", url)
  if (typeof frame.addEventListener === "function") {
    frame.addEventListener("error", () => {
      if (seq !== previewSeq) return
      previewStatus(doc, body, t("preview.failed-to-load-file") + t("preview.network-error"), true)
    })
  }
  body.appendChild(frame)
  previewEnterContent(body, doc)
  previewFailed = false
  return frame
}

async function previewLoad(doc, file, seq) {
  const body = previewElement(doc, PREVIEW_BODY)
  if (!body || typeof body.replaceChildren !== "function") return null
  previewStopWatch()
  if (previewMode === PASTE_PREVIEW_MODE) return pastePreviewMount(doc, body, previewTrigger)
  const leave = previewContentBusy(body) ? previewLeaveContent(body, doc) : 0
  if (leave === 0) previewStatus(doc, body, t("preview.loading"), false)
  if (previewImages.length > 0) {
    if (leave > 0) await previewSleep(doc, leave)
    if (seq !== previewSeq) return null
    return previewImageMount(doc, body, previewImages, seq)
  }
  if (previewMode === PREVIEW_PDF_MODE) {
    if (leave > 0) await previewSleep(doc, leave)
    if (seq !== previewSeq) return null
    return previewPdfMount(doc, body, previewUrl, seq)
  }
  if (previewMode === "video") return previewVideoLoad(doc, body, previewUrl, previewDisplayName(file), leave, seq, () => previewSeq)
  const requestUrl = previewMode === PREVIEW_HTML_MODE ? previewRequest(file) : previewUrl
  const view = doc.defaultView || previewWindow()
  const controller = typeof AbortController === "function" ? new AbortController() : null
  const { deadline, disarm } = previewDeadline(view, controller, PREVIEW_TIMEOUT_MS)
  const request = fetch(requestUrl, controller === null ? undefined : { signal: controller.signal })
  request.catch(() => undefined)
  if (leave > 0) {
    await previewSleep(doc, leave)
    if (seq !== previewSeq) { disarm(); return null }
    previewStatus(doc, body, t("preview.loading"), false)
  }
  let response
  try {
    response = await Promise.race([request, deadline])
  } catch {
    disarm()
    if (seq === previewSeq) previewStatus(doc, body, t("preview.failed-to-load-file") + t("preview.network-error"), true)
    return null
  }
  if (seq !== previewSeq) { disarm(); return null }
  if (!response || response.ok !== true) {
    disarm()
    if (response && response.status === 413) { previewStatus(doc, body, t("preview.file-exceeds-0-1-bytes-server-preview-limit", [PREVIEW_FILE_CEILING, PREVIEW_FILE_LIMIT]), false); return null }
    const status = response && Number.isFinite(response.status) ? response.status : 0
    previewStatus(doc, body, t("preview.failed-to-load-file") + status, true)
    return null
  }
  const source = await Promise.race([response.text(), deadline]).catch(() => null)
  disarm()
  if (seq !== previewSeq) return null
  if (source === null) { previewStatus(doc, body, t("preview.failed-to-load-file") + t("preview.network-error"), true); return null }
  if (previewSourceTooLarge(source)) {
    previewStatus(doc, body, t("preview.file-exceeds-0-1-bytes-server-preview-limit", [PREVIEW_FILE_CEILING, PREVIEW_FILE_LIMIT]), true); return null
  }
  body.replaceChildren()
  if (previewMode === PREVIEW_TEXT_MODE) {
    const pre = doc.createElement("pre")
    pre.className = PREVIEW_TEXT_CLASS
    pre.textContent = source
    body.appendChild(pre)
    previewEnterContent(body, doc)
    previewFailed = false
    return pre
  }
  const host = doc.createElement("div")
  host.className = PREVIEW_DOC
  body.appendChild(host)
  const mounted = htmlMount(host, source, true, PREVIEW_FILE_LIMIT, PREVIEW_HEIGHT_LIMIT)
  if (mounted !== null) {
    previewFailed = false
    previewWatch(body, host)
    previewEnterContent(body, doc)
    return mounted
  }
  if (seq !== previewSeq) return null
  if (typeof body.querySelectorAll === "function" && body.querySelectorAll("iframe").length > 0) return null
  const note = typeof host.querySelector === "function" ? host.querySelector(".fence-note") : null
  const text = note === null ? "" : String(note.textContent ?? "").trim()
  if (text === "") return null
  previewStatus(doc, body, text, true)
  return null
}
export function openPreview(file, trigger) {
  const doc = previewDocument()
  const panel = previewElement(doc, PREVIEW_PANEL)
  if (!doc || !panel) return null
  if ((trigger === null || trigger === undefined) && overlayDepth() > 0 && !previewOverlayFor(doc).isOpen()) return null
  const path = String(file ?? "").trim()
  const direct = previewDirectImage(trigger)
  const attachment = previewAttachment(trigger)
  const mode =
    direct !== ""
      ? PREVIEW_IMAGE_MODE
      : attachment === null
        ? PREVIEW_HTML_MODE
        : attachment.kind === "html"
          ? PREVIEW_ATTACHMENT_HTML_MODE
          : attachment.kind
  const nextImages = direct !== "" ? [direct] : previewImageList(trigger)
  const nextUrl = direct !== "" ? direct : attachment === null ? previewRequest(path) : attachment.url
  const visible = !panel.hidden && panel.classList.contains(PREVIEW_OPEN_CLASS)
  if (visible && !previewFailed && previewFile === path && previewMode === mode && previewUrl === nextUrl) {
    if (previewTrigger && previewTrigger !== trigger) previewTrigger.setAttribute("aria-expanded", "false")
    previewTrigger = trigger ?? null
    if (previewTrigger) previewTrigger.setAttribute("aria-expanded", "true")
    previewReturn = trigger ?? null
    return null
  }

  return withReadingLayout(() => {
  if (previewTrigger && previewTrigger !== trigger) previewTrigger.setAttribute("aria-expanded", "false")
  previewTrigger = trigger ?? null
  if (previewTrigger) previewTrigger.setAttribute("aria-expanded", "true")
  previewFile = path
  previewMode = mode
  previewUrl = nextUrl
  previewFailed = false
  previewSheetCovered = Boolean(!previewWide(doc) && doc.body && doc.body.classList && typeof doc.body.classList.contains === "function" && doc.body.classList.contains("panel-open"))
  if (previewSheetCovered && typeof doc.body.classList.add === "function") doc.body.classList.add(PREVIEW_SHEET_CLASS)
  previewImages = nextImages
  previewSeq += 1
  const seq = previewSeq
  const stage = previewStage(doc)
  if (stage) stage.classList.add(PREVIEW_SPLIT_CLASS)
  const page = previewPage(doc)
  if (page) page.classList.add(PREVIEW_SPLIT_CLASS)
  previewMaxApply(stage, doc, previewMaxStored(doc, path))
  previewReturn = trigger ?? null
  previewHideStop(doc)
  panel.hidden = false
  if (typeof panel.setAttribute === "function") panel.setAttribute("aria-modal", previewWide(doc) ? "false" : "true")
  previewReveal(panel, doc)
  if (typeof panel.focus === "function") panel.focus({ preventScroll: true })
  previewOverlayFor(doc).open()
  panel.setAttribute("aria-hidden", "false")
  const label = previewElement(doc, PREVIEW_NAME)
  if (label) label.textContent = pastePreviewTitle(trigger, previewDisplayName(direct !== "" ? previewImageName(direct) : path))
  const tab = previewElement(doc, PREVIEW_TAB)
  if (tab) {
    const imageHref = previewImages.length > 0 && path !== "" ? mediaUrl(path) : ""
    const href = direct !== "" ? direct : previewImages.length > 0 ? (imageHref !== "" ? imageHref : previewImages[0]) : attachment !== null ? attachment.url : previewRequest(path)
    tab.setAttribute("href", href)
  }
  pastePreviewChrome(doc, trigger)
  previewListen()
  return previewLoad(doc, path, seq)
  })
}

function previewHideSoon(doc, panel, seq) {
  const win = (doc && doc.defaultView) || previewWindow()
  previewHideStop(doc)
  const hide = () => {
    if (previewSeq !== seq) return
    previewHideTimer = 0
    previewHideWindow = null
    withReadingLayout(() => {
      previewHideDone(panel, doc)
      previewSplitOff(doc)
    })
  }
  if (previewReduced(doc)) { hide(); return false }
  if (win && typeof win.setTimeout === "function") {
    previewHideWindow = win
    previewHideTimer = win.setTimeout(hide, PREVIEW_SLIDE_MS)
    return true
  }
  hide()
  return false
}

function previewHideStop(doc) {
  const id = previewHideTimer
  const win = previewHideWindow || (doc && doc.defaultView) || previewWindow()
  previewHideTimer = 0
  previewHideWindow = null
  if (id === 0) return false
  if (win && typeof win.clearTimeout === "function") win.clearTimeout(id)
  return true
}

export function closePreview() {
  const doc = previewDocument()
  const trigger = previewTrigger
  previewReturn = trigger ?? null
  if (!previewOverlayFor(doc).close()) previewFinish(doc)
  return trigger ?? null
}

export function closePreviewFor(file, url) {
  const doc = previewDocument()
  const panel = previewElement(doc, PREVIEW_PANEL)
  if (!panel || panel.hidden) return false
  const name = String(file ?? "")
  const source = String(url ?? "")
  const sameFile = name !== "" && previewFile === name
  const sameUrl = source !== "" && previewUrl === source
  if (!sameFile && !sameUrl) return false
  closePreview()
  return true
}

function previewFinish(doc) {
  const panel = previewElement(doc, PREVIEW_PANEL)
  previewSeq += 1
  const seq = previewSeq
  previewFile = ""
  previewMode = PREVIEW_HTML_MODE
  previewUrl = ""
  previewFailed = false
  previewImages = []
  const coveredSheet = previewSheetCovered
  if (previewSheetCovered) {
    if (doc && doc.body && doc.body.classList && typeof doc.body.classList.remove === "function") {
      doc.body.classList.remove(PREVIEW_SHEET_CLASS)
    }
    previewSheetCovered = false
  }
  previewStopWatch()
  videoPause(doc)
  const trigger = previewTrigger
  previewTrigger = null
  if (trigger && typeof trigger.setAttribute === "function") trigger.setAttribute("aria-expanded", "false")
  previewRepaint(doc)
  const refocus = () => {
    if (!trigger || typeof trigger.focus !== "function") return
    const active = doc ? doc.activeElement : null
    if (active === trigger) return
    const panelNode = previewElement(doc, PREVIEW_PANEL)
    const insidePanel = Boolean(active && panelNode && typeof panelNode.contains === "function" && panelNode.contains(active))
    if (!active || active === doc.body || active === doc.documentElement || insidePanel) trigger.focus()
  }
  refocus()
  const win = (doc && doc.defaultView) || previewWindow()
  if (win && typeof win.setTimeout === "function") {
    win.setTimeout(refocus, 0)
    if (coveredSheet) win.setTimeout(refocus, PREVIEW_SLIDE_MS)
  }
  if (panel) previewHideSoon(doc, panel, seq)
  return trigger
}

function previewRepaint(doc) {
  return withReadingLayout(() => {
  const panel = previewElement(doc, PREVIEW_PANEL)
  if (panel) {
    previewConceal(panel, doc)
    panel.classList.remove("is-max")
    panel.setAttribute("aria-hidden", "true")
    panel.setAttribute("aria-modal", "false")
  }
  const stage = previewStage(doc)
  if (stage) stage.classList.remove(PREVIEW_MAX_CLASS)
  previewMaxPaint(doc, false)
  const tab = previewElement(doc, PREVIEW_TAB)
  if (tab) tab.removeAttribute("href")
  previewReturn = null
  return true

  })
}

function previewSplitOff(doc) {
  const stage = previewStage(doc)
  if (stage) stage.classList.remove(PREVIEW_SPLIT_CLASS)
  const page = previewPage(doc)
  if (page) page.classList.remove(PREVIEW_SPLIT_CLASS)
}

export function previewClick(event) {
  const target = event ? event.target : null
  if (!target || typeof target.closest !== "function") return false
  const video = target.closest('[data-preview-trigger="video"]')
  const card = video || target.closest(`.${PREVIEW_CARD}`)
  if (!card || typeof card.getAttribute !== "function") return false
  const file = String(card.getAttribute(video ? "data-preview-file" : PREVIEW_PATH) ?? "")
  if (file === "") return false
  openPreview(file, card)
  return true
}

export function closePreviewNow() {
  const doc = previewDocument()
  const panel = previewElement(doc, PREVIEW_PANEL)
  previewHideStop(doc)
  videoPause(doc)
  withReadingLayout(() => {
    previewHideDone(panel, doc)
    previewMode = PREVIEW_HTML_MODE
    previewUrl = ""
    previewFailed = false
    previewImages = []
    previewSplitOff(doc)
  })
  return true
}

export function previewKeydown(event) {
  if (!event || event.key !== "Escape") return false
  if (escapeTaken(event)) return false
  const doc = previewDocument()
  const panel = previewElement(doc, PREVIEW_PANEL)
  if (!panel || panel.hidden) return false
  if (event.cancelable) event.preventDefault()
  closePreview()
  return true
}

function previewListen() {
  const doc = previewDocument()
  if (!doc || previewListening === doc || typeof doc.addEventListener !== "function") return
  previewListening = doc
  prepareSheet(doc, previewElement(doc, PREVIEW_PANEL), { head: ".preview-panel-head", close: `#${PREVIEW_BACK}` })
  doc.addEventListener("click", previewClick)
  doc.addEventListener("keydown", previewKeydown)
  const back = previewElement(doc, PREVIEW_BACK)
  if (back && typeof back.addEventListener === "function") back.addEventListener("click", () => closePreview())
  const max = previewElement(doc, PREVIEW_MAX)
  if (max && typeof max.addEventListener === "function") max.addEventListener("click", () => previewMaxToggle(doc))
  const reload = previewElement(doc, PREVIEW_RELOAD)
  if (!reload || typeof reload.addEventListener !== "function") return
  reload.addEventListener("click", () => {
    if (previewFile === "") return
    previewSeq += 1
    void previewLoad(doc, previewFile, previewSeq)
  })
}
