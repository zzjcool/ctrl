import { t, onLocaleChange } from "./i18n.js"
import { iconMarkup } from "./icons.js"
import { attachmentDisplayName, attachmentKind, attachmentNameInfo, bareExtension, previewTarget, rememberAttachmentName } from "./images.js"
import { closePreviewFor, openPreview } from "./preview.js"
import { videoChipNode } from "./video-media.js"
import { byteText } from "./upload.js"

const MARKER = /\[(image|file):([^\]\n]*)\]/gu

const PLACEHOLDER = /^[\s.．。…·]*$/u

const HOVER_DELAY_MS = 150

const HOVER_FRESH_MS = 80

let UNAVAILABLE_TEXT = t("composer.preview-is-not-supported-for-this-file-type")
onLocaleChange(() => { UNAVAILABLE_TEXT = t("composer.preview-is-not-supported-for-this-file-type") })

let held = []

let paint = () => {}

let notify = () => {}

let quoteFormatter = null

let pasteFormatter = null

const hoverTimers = new Set()

function timerHost() {
  return typeof window !== "undefined" && typeof window.setTimeout === "function" ? window : globalThis
}

function startTimer(run, ms) {
  const host = timerHost()
  if (!host || typeof host.setTimeout !== "function") return 0
  const id = host.setTimeout(() => {
    hoverTimers.delete(id)
    run()
  }, ms)
  hoverTimers.add(id)
  return id
}

function stopTimer(id) {
  if (!id) return
  hoverTimers.delete(id)
  const host = timerHost()
  if (host && typeof host.clearTimeout === "function") host.clearTimeout(id)
}

function clearTimers() {
  for (const id of [...hoverTimers]) stopTimer(id)
}

function hoverCapable() {
  if (typeof window === "undefined") return false
  if (typeof window.matchMedia === "function") {
    if (window.matchMedia("(hover: none)").matches && window.matchMedia("(pointer: coarse)").matches) return false
    if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) return true
  }
  return typeof window.innerWidth === "number" && window.innerWidth >= 920
}

const pointerTrack = { x: 0, y: 0, at: 0, seen: false, watching: false }

const pointerPress = { at: 0 }

function pointerNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

function notePointer(event) {
  if (!event || typeof event.clientX !== "number" || typeof event.clientY !== "number") return
  pointerTrack.x = event.clientX
  pointerTrack.y = event.clientY
  pointerTrack.at = pointerNow()
  pointerTrack.seen = true
}

function notePress() {
  pointerPress.at = pointerNow()
}

function hoverRecentPress() {
  return pointerPress.at > 0 && pointerNow() - pointerPress.at < 350
}

function watchPointer() {
  if (pointerTrack.watching || typeof document === "undefined" || !document || typeof document.addEventListener !== "function") return
  document.addEventListener("mousemove", notePointer, true)
  document.addEventListener("pointermove", notePointer, true)
  document.addEventListener("pointerdown", notePress, true)
  pointerTrack.watching = true
}

function hoverEnterAllowed() {
  if (!pointerTrack.seen) return false
  return pointerNow() - pointerTrack.at <= HOVER_FRESH_MS
}

export function basenameOf(file) {
  const raw = String(file ?? "")
  return raw.split("/").pop() || raw
}

export function markerOf(attachment) {
  if (attachment && attachment.kind === "paste") return ""
  const kind = attachment && attachment.kind === "image" ? "image" : "file"
  return `[${kind}:${attachment.path}]`
}

export function chipText(file, bytes) {
  const label = attachmentDisplayName(file) || basenameOf(file)
  const size = Number(bytes)
  return Number.isFinite(size) && size > 0 ? `${label} · ${byteText(size)}` : label
}

function pasteChipChars(text) {
  return [...String(text ?? "")].length
}

function pasteChipLines(text) {
  return String(text ?? "").split(/\r\n|\r|\n/u).length
}

function pasteChipPreview(text) {
  const flat = String(text ?? "").replace(/\s+/gu, " ").trim()
  if (flat === "") return t("composer.blank-text")
  const chars = [...flat]
  if (chars.length <= 56) return chars.join("")
  return `${chars.slice(0, 55).join("")}…`
}

function pasteChipMeta(text) {
  return t("composer.0-chars-1-lines", [pasteChipChars(text), pasteChipLines(text)])
}

function cloneItem(item) {
  if (!item) return item
  if (item.kind === "paste") return { kind: "paste", id: item.id, text: item.text, at: item.at, order: item.order }
  return {
    path: item.path,
    kind: item.kind,
    bytes: item.bytes,
    ...(item.name ? { name: item.name } : {}),
    ...(item.displayName ? { displayName: item.displayName } : {}),
  }
}

function nameFields(attachment, path) {
  const explicitName = typeof attachment.name === "string" && attachment.name !== "" ? attachment.name : ""
  const explicitDisplay = typeof attachment.displayName === "string" && attachment.displayName !== "" ? attachment.displayName : ""
  const known = attachmentNameInfo(path)
  const name = explicitName || explicitDisplay || known?.originalName || ""
  const displayName = explicitDisplay || known?.displayName || name
  if (name === "" && displayName === "") return {}
  rememberAttachmentName(path, name || displayName, displayName || name)
  return {
    ...(name === "" ? {} : { name }),
    ...(displayName === "" ? {} : { displayName }),
  }
}

function displayNameOf(attachment, path) {
  return (
    (typeof attachment.displayName === "string" && attachment.displayName) ||
    (typeof attachment.name === "string" && attachment.name) ||
    attachmentDisplayName(path) ||
    basenameOf(path)
  )
}

function validPasteItem(item) {
  if (!item || item.kind !== "paste" || typeof item.id !== "string" || item.id === "") return null
  if (typeof item.text !== "string" || item.text === "") return null
  const rawAt = Number(item.at)
  const rawOrder = Number(item.order)
  return {
    kind: "paste",
    id: item.id,
    text: item.text,
    at: Number.isFinite(rawAt) ? Math.max(0, Math.trunc(rawAt)) : 0,
    order: Number.isFinite(rawOrder) ? rawOrder : 0,
  }
}

export function messageText(prose, attachments) {
  const markers = (attachments || []).map(markerOf).filter((mark) => mark !== "").join(" ")
  const words = String(prose ?? "").trim()
  if (markers === "") return words
  if (words === "") return markers
  return `${markers} ${words}`
}

function tidy(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/gu, " ").trim())
    .join("\n")
    .trim()
}

export function readMarkers(text) {
  const attachments = []
  const prose = String(text ?? "").replace(MARKER, (whole, kind, payload) => {
    const path = String(payload).trim()
    if (path === "" || PLACEHOLDER.test(path)) return whole
    attachments.push({ kind, path })
    return " "
  })
  return { prose: tidy(prose), attachments }
}

function stripBox() {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById("composer-attach")
}

function mediaNode(target) {
  const box = document.createElement("span")
  box.className = "composer-chip-media"
  box.setAttribute("aria-hidden", "true")
  const icon = () => {
    const mark = document.createElement("span")
    mark.className = "composer-chip-icon"
    mark.innerHTML = iconMarkup(target && target.kind === "image" ? "image" : target && target.kind === "paste" ? "pencil" : "file")
    return mark
  }
  if (target && target.kind === "video" && target.url !== "") {
    const video = videoChipNode(target.url)
    if (video) {
      if (typeof video.addEventListener === "function") {
        video.addEventListener(
          "error",
          () => {
            const fallback = icon()
            if (typeof video.replaceWith === "function") video.replaceWith(fallback)
            else if (typeof box.replaceChildren === "function") box.replaceChildren(fallback)
          },
          { once: true },
        )
      }
      box.appendChild(video)
      return box
    }
  }
  if (target && target.image && target.url !== "") {
    const img = document.createElement("img")
    img.className = "composer-chip-thumb"
    img.alt = ""
    img.decoding = "async"
    img.src = target.url
    if (typeof img.addEventListener === "function") {
      img.addEventListener(
        "error",
        () => {
          const fallback = icon()
          if (typeof img.replaceWith === "function") img.replaceWith(fallback)
          else if (typeof box.replaceChildren === "function") box.replaceChildren(fallback)
        },
        { once: true },
      )
    }
    box.appendChild(img)
    return box
  }
  box.appendChild(icon())
  return box
}

function chipMeta(attachment, name) {
  const meta = document.createElement("span")
  meta.className = "composer-chip-body"
  const label = document.createElement("span")
  label.className = "composer-chip-text"
  label.textContent = name
  label.title = name
  meta.appendChild(label)
  const bytes = Number(attachment.bytes)
  if (Number.isFinite(bytes) && bytes > 0) {
    const size = document.createElement("span")
    size.className = "composer-chip-size"
    size.textContent = byteText(bytes)
    meta.appendChild(size)
  }
  return meta
}

function fileChipOf(attachment) {
  const path = String(attachment.path)
  const name = displayNameOf(attachment, path)
  const target = previewTarget(path)
  const previewable = target !== null
  const card = document.createElement("div")
  card.className = "user-file composer-chip"
  card.title = previewable ? t("tools.preview-0", [name]) : `${name} · ${UNAVAILABLE_TEXT}`
  if (card.dataset) {
    card.dataset.kind = attachment.kind
    card.dataset.path = path
    card.dataset.preview = previewable ? "true" : "false"
    if (target) card.dataset.previewKind = target.kind
  }
  const main = document.createElement("button")
  main.type = "button"
  main.className = "composer-chip-main"
  main.setAttribute("aria-label", previewable ? t("tools.preview-0", [name]) : `${name} ${UNAVAILABLE_TEXT}`)
  main.title = previewable ? t("tools.preview-0", [name]) : UNAVAILABLE_TEXT
  if (target) {
    main.setAttribute("data-preview-kind", target.kind)
    if (target.image) main.setAttribute("data-preview-image-url", target.url)
    else main.setAttribute("data-preview-url", target.url)
  }
  main.appendChild(mediaNode(target))
  main.appendChild(chipMeta(attachment, name))
  const remove = document.createElement("button")
  remove.type = "button"
  remove.className = "composer-chip-x"
  remove.setAttribute("aria-label", t("composer.remove-attachment"))
  remove.title = t("composer.remove-0", [name])
  remove.innerHTML = iconMarkup("x")
  let timer = 0
  const cancel = () => {
    if (timer !== 0) {
      stopTimer(timer)
      timer = 0
    }
  }
  const open = () => {
    cancel()
    openPreview(path, main)
  }
  if (previewable) {
    main.addEventListener("click", (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault()
      open()
    })
    card.addEventListener("mouseenter", (event) => {
      if (!hoverCapable() || hoverRecentPress() || !hoverEnterAllowed(event)) return
      cancel()
      timer = startTimer(() => {
        timer = 0
        open()
      }, HOVER_DELAY_MS)
    })
    card.addEventListener("mouseleave", cancel)
  } else {
    main.addEventListener("click", (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault()
      notify(UNAVAILABLE_TEXT)
    })
  }
  remove.addEventListener("click", (event) => {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    cancel()
    if (!dropAttachment(path)) return
    if (previewable && target) closePreviewFor(path, target.url)
    const field = typeof document === "undefined" ? null : document.getElementById("input")
    if (field && typeof field.focus === "function") field.focus()
  })
  card.appendChild(main)
  card.appendChild(remove)
  return card
}

function pasteChipOf(item, index) {
  const meta = pasteChipMeta(item.text)
  const preview = pasteChipPreview(item.text)
  const title = t("composer.pasted-text-0", [meta])
  const card = document.createElement("div")
  card.className = "user-file composer-chip composer-chip-paste"
  card.title = t("tools.preview-0", [title])
  if (card.dataset) {
    card.dataset.kind = "paste"
    card.dataset.pasteId = item.id
    card.dataset.preview = "true"
    card.dataset.previewKind = "paste"
  }
  const main = document.createElement("button")
  main.type = "button"
  main.className = "composer-chip-main"
  main.setAttribute("aria-label", t("tools.preview-0", [title]))
  main.title = t("tools.preview-0", [title])
  main.setAttribute("data-preview-kind", "paste")
  main.setAttribute("data-preview-text", item.text)
  main.setAttribute("data-preview-meta", meta)
  main.setAttribute("data-preview-title", title)
  main.appendChild(mediaNode({ kind: "paste" }))
  const body = document.createElement("span")
  body.className = "composer-chip-body"
  const label = document.createElement("span")
  label.className = "composer-chip-text"
  label.textContent = preview
  label.title = title
  body.appendChild(label)
  const size = document.createElement("span")
  size.className = "composer-chip-size"
  size.textContent = meta
  body.appendChild(size)
  main.appendChild(body)
  const remove = document.createElement("button")
  remove.type = "button"
  remove.className = "composer-chip-x"
  remove.setAttribute("aria-label", t("composer.remove-pasted-text-block-0", [index + 1]))
  remove.title = t("composer.remove-pasted-text-block-0", [index + 1])
  remove.innerHTML = iconMarkup("x")
  let timer = 0
  const cancel = () => {
    if (timer !== 0) {
      stopTimer(timer)
      timer = 0
    }
  }
  const open = () => {
    cancel()
    openPreview(item.id, main)
  }
  main.addEventListener("click", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    open()
  })
  card.addEventListener("mouseenter", (event) => {
    if (!hoverCapable() || hoverRecentPress() || !hoverEnterAllowed(event)) return
    cancel()
    timer = startTimer(() => {
      timer = 0
      open()
    }, HOVER_DELAY_MS)
  })
  card.addEventListener("mouseleave", cancel)
  remove.addEventListener("click", (event) => {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    cancel()
    if (!dropPasteBlock(item.id)) return
    closePreviewFor(item.id, "")
    const field = typeof document === "undefined" ? null : document.getElementById("input")
    if (field && typeof field.focus === "function") field.focus()
  })
  card.appendChild(main)
  card.appendChild(remove)
  return card
}

function chipOf(item, index) {
  return item && item.kind === "paste" ? pasteChipOf(item, index) : fileChipOf(item)
}

function render() {
  const box = stripBox()
  clearTimers()
  if (box !== null) {
    const nodes = held.map((item, index) => chipOf(item, index))
    if (typeof box.replaceChildren === "function") box.replaceChildren(...nodes)
    else {
      while (box.firstChild) box.removeChild(box.firstChild)
      for (const node of nodes) box.appendChild(node)
    }
    box.hidden = held.length === 0
  }
  paint(held.length)
}

export function setAttachChange(run) {
  if (typeof run === "function") paint = run
}

export function setAttachNotify(run) {
  if (typeof run === "function") notify = run
}

export function attachmentList() {
  return held.map(cloneItem)
}

function attachmentKindOf(attachment) {
  if (!attachment) return "file"
  if (attachment.kind === "paste") return "paste"
  if (attachmentKind(bareExtension(attachment.path)) === "video" || attachment.kind === "video") return "video"
  return attachment.kind === "image" ? "image" : "file"
}

export function addAttachment(attachment) {
  if (!attachment || typeof attachment.path !== "string" || attachment.path === "") return false
  const kind = attachmentKindOf(attachment)
  if (held.some((item) => item.path === attachment.path && item.kind === kind)) return false
  const bytes = Number(attachment.bytes)
  const names = nameFields(attachment, attachment.path)
  held = [...held, { path: attachment.path, kind, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0, ...names }]
  render()
  return true
}

export function addPasteBlock(block) {
  const item = validPasteItem(block)
  if (!item) return null
  if (held.some((entry) => entry.kind === "paste" && entry.id === item.id)) return null
  held = [...held, item]
  render()
  return cloneItem(item)
}

export function pasteBlocks() {
  return held.filter((item) => item.kind === "paste").map(cloneItem)
}

export function syncPasteBlocks(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const byId = new Map()
  for (const block of list) {
    const item = validPasteItem(block)
    if (item) byId.set(item.id, item)
  }
  let changed = false
  held = held.map((item) => {
    if (item.kind !== "paste") return item
    const next = byId.get(item.id)
    if (!next) return item
    if (next.at === item.at && next.order === item.order && next.text === item.text) return item
    changed = true
    return { ...item, at: next.at, order: next.order, text: next.text }
  })
  return changed
}

export function dropPasteBlock(id) {
  const before = held.length
  held = held.filter((item) => item.kind !== "paste" || item.id !== id)
  if (held.length === before) return false
  render()
  return true
}

export function clearPasteBlocks() {
  const before = held.length
  held = held.filter((item) => item.kind !== "paste")
  if (held.length === before) return false
  render()
  return true
}

export function dropAttachment(path) {
  const before = held.length
  held = held.filter((item) => item.kind === "paste" || item.path !== path)
  if (held.length === before) return false
  render()
  return true
}

export function takeAttachments() {
  const taken = held.map(cloneItem)
  held = []
  render()
  return taken
}

export function putAttachments(list) {
  for (const attachment of list || []) {
    if (attachment && attachment.kind === "paste") {
      const item = validPasteItem(attachment)
      if (!item) continue
      if (held.some((entry) => entry.kind === "paste" && entry.id === item.id)) continue
      held = [...held, item]
      continue
    }
    const kind = attachmentKindOf(attachment)
    if (!attachment || typeof attachment.path !== "string" || attachment.path === "") continue
    if (held.some((item) => item.kind !== "paste" && item.path === attachment.path && item.kind === kind)) continue
    const bytes = Number(attachment.bytes)
    const names = nameFields(attachment, attachment.path)
    held = [...held, { path: attachment.path, kind, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0, ...names }]
  }
  render()
}

export function absorbMarkers(text) {
  const parsed = readMarkers(text)
  for (const attachment of parsed.attachments) addAttachment(attachment)
  return parsed.prose
}

export function composeMessage(prose) {
  const expanded = typeof pasteFormatter === "function" ? pasteFormatter(String(prose ?? "")) : prose
  const composed = messageText(expanded, held)
  return typeof quoteFormatter === "function" ? quoteFormatter(composed) : composed
}

export function composeMessageExact(prose) {
  const expanded = typeof pasteFormatter === "function" ? pasteFormatter(String(prose ?? "")) : String(prose ?? "")
  const markers = held.map(markerOf).filter((mark) => mark !== "").join(" ")
  let composed = expanded
  if (markers !== "") composed = expanded === "" ? markers : `${markers} ${expanded}`
  return typeof quoteFormatter === "function" ? quoteFormatter(composed) : composed
}

export function setQuoteFormatter(run) {
  quoteFormatter = typeof run === "function" ? run : null
}

export function setPasteFormatter(run) {
  pasteFormatter = typeof run === "function" ? run : null
}

export function __resetAttachments() {
  held = []
  paint = () => {}
  notify = () => {}
  clearTimers()
}

watchPointer()
