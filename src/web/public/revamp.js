import { t, onLocaleChange } from "./i18n.js"
import { oneLine } from "./web-utils.js"
import { copyText } from "./clipboard.js"

const MEMORIES_API = "/api/v1/memories?limit=50"

const PALETTE_LIMIT = 60

const paletteState = {
  open: false,
  index: 0,
  items: [],
  memories: [],
  memoriesLoaded: false,
  memoriesLoading: false,
}

let scrim = null
let palette = null
let paletteInput = null
let paletteList = null
let shortcuts = null

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function svgGlyph() {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("width", "18")
  svg.setAttribute("height", "18")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.5")
  svg.setAttribute("stroke-linecap", "round")
  const circle = document.createElementNS(ns, "circle")
  circle.setAttribute("cx", "11")
  circle.setAttribute("cy", "11")
  circle.setAttribute("r", "7")
  const line = document.createElementNS(ns, "path")
  line.setAttribute("d", "M16 16l4 4")
  svg.append(circle, line)
  return svg
}

function clipText(text, max) {
  const clean = oneLine(text)
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function navItems() {
  const items = []
  for (const button of document.querySelectorAll("[data-work-open]")) {
    const name = oneLine(button.querySelector(".side-name")?.textContent || button.getAttribute("data-label") || "")
    if (!name) continue
    items.push({
      type: t("app.navigation"),
      title: name,
      hint: button.getAttribute("data-work-open") || "",
      run: () => button.click(),
    })
  }
  return items
}

function focusItems() {
  const items = []
  const selector = "#focus-wait .focus-item, #focus-run .focus-item, #focus-queued .focus-item, #focus-review .focus-item, #focus-list .focus-item, #focus-unread .focus-item, #focus-done-list .focus-item"
  for (const row of document.querySelectorAll(selector)) {
    const title = oneLine(row.querySelector(".focus-title")?.textContent || "")
    const text = oneLine(row.querySelector(".focus-text")?.textContent || "")
    const label = title || clipText(text, 64)
    if (!label) continue
    const chip = oneLine(row.querySelector(".focus-state")?.textContent || "")
    items.push({
      type: t("work.focus"),
      title: label,
      hint: chip,
      run: () => row.click(),
    })
  }
  return items
}

function timelineItems() {
  const items = []
  for (const row of document.querySelectorAll("#rows .row")) {
    const body = row.querySelector(".row-body")
    const text = clipText(body?.textContent || "", 80)
    if (!text) continue
    const time = oneLine(row.querySelector(".row-time")?.textContent || "")
    items.push({
      type: t("focus.chat"),
      title: text,
      hint: time,
      run: () => locateRow(row),
    })
  }
  return items
}

function locateRow(row) {
  if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "center", behavior: "smooth" })
  row.classList.add("is-located")
  window.setTimeout(() => row.classList.remove("is-located"), 1600)
}

function memoryItems() {
  const items = []
  for (const memory of paletteState.memories) {
    const text = clipText(memory?.text || "", 72)
    if (!text) continue
    items.push({
      type: t("observe.memory-2"),
      title: text,
      hint: oneLine(memory?.kind || ""),
      run: () => openMemoryPanel(),
    })
  }
  return items
}

function openMemoryPanel() {
  const button = document.querySelector('[data-work-open="memory"]')
  if (button) button.click()
}

function loadMemories() {
  if (paletteState.memoriesLoaded || paletteState.memoriesLoading) return
  paletteState.memoriesLoading = true
  fetch(MEMORIES_API, { headers: { accept: "application/json" } })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      paletteState.memories = Array.isArray(data?.memories) ? data.memories : []
      paletteState.memoriesLoaded = true
    })
    .catch(() => {})
    .finally(() => {
      paletteState.memoriesLoading = false
      if (paletteState.open) renderPalette()
    })
}

function collectItems() {
  return [...navItems(), ...focusItems(), ...timelineItems(), ...memoryItems()].slice(0, PALETTE_LIMIT)
}

function ensureScrim() {
  if (scrim !== null) return scrim
  scrim = element("div", "rv-scrim")
  scrim.addEventListener("click", () => closeOverlays())
  document.body.append(scrim)
  return scrim
}

function ensurePalette() {
  if (palette !== null) return palette
  palette = element("div", "rv-palette")
  palette.setAttribute("role", "dialog")
  palette.setAttribute("aria-modal", "true")
  palette.setAttribute("aria-label", t("palette.command-palette"))

  const head = element("div", "rv-palette-head")
  const glyph = element("span", "rv-palette-glyph")
  glyph.append(svgGlyph())
  paletteInput = element("input", "rv-palette-input")
  paletteInput.type = "text"
  paletteInput.placeholder = t("palette.search-pages-focus-memory-chats")
  paletteInput.setAttribute("aria-label", t("palette.search"))
  paletteInput.addEventListener("input", () => {
    paletteState.index = 0
    renderPalette()
  })
  paletteInput.addEventListener("keydown", onPaletteKeydown)
  const kbd = element("kbd", "rv-palette-kbd", "Esc")
  head.append(glyph, paletteInput, kbd)

  paletteList = element("div", "rv-palette-list")

  const foot = element("div", "rv-palette-foot")
  foot.append(element("span", "", t("palette.select")), element("span", "", t("palette.enter-to-open")), element("span", "", t("palette.esc-to-close")))

  palette.append(head, paletteList, foot)
  document.body.append(palette)
  return palette
}

function filteredItems() {
  const query = oneLine(paletteInput?.value || "").toLowerCase()
  const all = paletteState.items
  if (!query) return all
  return all.filter((item) => `${item.type} ${item.title} ${item.hint}`.toLowerCase().includes(query))
}

function renderPalette() {
  if (!paletteList) return
  const items = filteredItems()
  paletteList.textContent = ""
  if (items.length === 0) {
    paletteList.append(element("p", "rv-palette-empty", t("palette.no-matching-results")))
    return
  }
  if (paletteState.index >= items.length) paletteState.index = 0
  items.forEach((item, index) => {
    const row = element("button", index === paletteState.index ? "rv-palette-item is-active" : "rv-palette-item")
    row.type = "button"
    row.append(element("span", "rv-palette-type", item.type))
    row.append(element("span", "rv-palette-title", item.title))
    if (item.hint) row.append(element("span", "rv-palette-hint", item.hint))
    row.addEventListener("click", () => activateItem(item))
    row.addEventListener("mouseenter", () => {
      if (paletteState.index === index) return
      paletteState.index = index
      highlightPalette()
    })
    paletteList.append(row)
  })
}

function highlightPalette() {
  if (!paletteList) return
  const rows = paletteList.querySelectorAll(".rv-palette-item")
  rows.forEach((row, index) => {
    row.classList.toggle("is-active", index === paletteState.index)
  })
  const active = rows[paletteState.index]
  if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" })
}

function activateItem(item) {
  closeOverlays()
  if (item && typeof item.run === "function") item.run()
}

function onPaletteKeydown(event) {
  if (event.key === "Escape") {
    event.preventDefault()
    closeOverlays()
    return
  }
  const items = filteredItems()
  if (items.length === 0) return
  if (event.key === "ArrowDown") {
    event.preventDefault()
    paletteState.index = (paletteState.index + 1) % items.length
    highlightPalette()
    return
  }
  if (event.key === "ArrowUp") {
    event.preventDefault()
    paletteState.index = (paletteState.index - 1 + items.length) % items.length
    highlightPalette()
    return
  }
  if (event.key === "Enter") {
    event.preventDefault()
    activateItem(items[paletteState.index])
  }
}

function openPalette() {
  ensureScrim()
  ensurePalette()
  paletteState.items = collectItems()
  paletteState.index = 0
  paletteState.open = true
  paletteInput.value = ""
  renderPalette()
  scrim.classList.add("is-on")
  palette.classList.add("is-on")
  loadMemories()
  window.setTimeout(() => paletteInput?.focus(), 30)
}

function ensureShortcuts() {
  if (shortcuts !== null) return shortcuts
  shortcuts = element("div", "rv-shortcuts")
  shortcuts.setAttribute("role", "dialog")
  shortcuts.setAttribute("aria-modal", "true")
  shortcuts.setAttribute("aria-label", t("palette.shortcuts"))
  const head = element("div", "rv-shortcuts-head")
  head.append(element("h2", "rv-shortcuts-title", t("palette.shortcuts")))
  const close = element("button", "rv-palette-kbd", "Esc")
  close.type = "button"
  close.addEventListener("click", () => closeOverlays())
  head.append(close)
  const list = element("ul", "rv-shortcuts-list")
  const rows = [
    [t("palette.send-message"), "Enter"],
    [t("palette.new-line"), "Shift + Enter"],
    [t("palette.open-command-palette"), "Ctrl + K"],
    [t("palette.show-shortcuts"), "?"],
    [t("palette.close-overlay"), "Esc"],
  ]
  for (const [label, keys] of rows) {
    const row = element("li", "rv-shortcuts-row")
    row.append(element("span", "", label), element("kbd", "", keys))
    list.append(row)
  }
  shortcuts.append(head, list)
  document.body.append(shortcuts)
  return shortcuts
}

function openShortcuts() {
  ensureScrim()
  ensureShortcuts()
  scrim.classList.add("is-on")
  shortcuts.classList.add("is-on")
  paletteState.open = true
}

function closeOverlays() {
  paletteState.open = false
  scrim?.classList.remove("is-on")
  palette?.classList.remove("is-on")
  shortcuts?.classList.remove("is-on")
}

function typingTarget(target) {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest("input, textarea, select, [contenteditable]"))
}

function onDocumentKeydown(event) {
  const key = typeof event.key === "string" ? event.key : ""
  if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === "k") {
    event.preventDefault()
    if (paletteState.open) closeOverlays()
    else openPalette()
    return
  }
  if (key === "Escape" && paletteState.open) {
    event.preventDefault()
    closeOverlays()
    return
  }
  if (key === "?" && !typingTarget(event.target)) {
    event.preventDefault()
    if (paletteState.open) closeOverlays()
    else openShortcuts()
  }
}

function mountBarHint() {
  const bar = document.querySelector(".bar")
  if (!bar || bar.querySelector(".rv-hint-btn")) return
  const button = element("button", "rv-hint-btn")
  button.type = "button"
  button.setAttribute("aria-label", t("palette.open-command-palette-ctrl-k"))
  button.setAttribute("title", t("palette.search-ctrl-k"))
  const glyph = element("span", "rv-hint-glyph")
  glyph.setAttribute("aria-hidden", "true")
  glyph.append(svgGlyph())
  button.append(glyph, element("span", "rv-hint-label", t("palette.search")), element("span", "rv-hint-key", "Ctrl K"))
  button.addEventListener("click", () => openPalette())
  bar.append(button)
}

function syncBarHintLocale() {
  const button = document.querySelector(".rv-hint-btn")
  if (!button) return
  button.setAttribute("aria-label", t("palette.open-command-palette-ctrl-k"))
  button.setAttribute("title", t("palette.search-ctrl-k"))
  const label = button.querySelector(".rv-hint-label")
  if (label) label.textContent = t("palette.search")
}

onLocaleChange(syncBarHintLocale)

function mountProgress() {
  if (document.querySelector(".rv-progress")) return
  const host = element("div", "rv-progress")
  const bar = element("div", "rv-progress-bar")
  host.append(bar)
  document.body.append(host)
  const timeline = document.getElementById("timeline")
  if (!timeline) return
  const sync = () => {
    const range = timeline.scrollHeight - timeline.clientHeight
    const ratio = range > 0 ? Math.min(1, Math.max(0, timeline.scrollTop / range)) : 0
    bar.style.width = `${Math.round(ratio * 100)}%`
    host.classList.toggle("is-on", ratio > 0.01 && ratio < 0.999)
  }
  timeline.addEventListener("scroll", sync, { passive: true })
  window.addEventListener("resize", sync)
  sync()
}

const codeCopyState = new WeakMap()

function copyCode(pre, button) {
  const text = pre.innerText || pre.textContent || ""
  const state = codeCopyState.get(button) ?? { run: 0, timer: 0 }
  codeCopyState.set(button, state)
  state.run += 1
  const run = state.run
  if (state.timer) window.clearTimeout(state.timer)
  void copyText(text).then((result) => {
    if (state.run !== run) return
    button.textContent = result.ok ? t("tools.copied") : t("focus.copy-failed")
    button.classList.toggle("is-done", result.ok)
    state.timer = window.setTimeout(() => {
      if (state.run !== run) return
      state.timer = 0
      button.textContent = t("tools.copy")
      button.classList.remove("is-done")
    }, 1500)
  })
}

function enhanceCodeBlocks() {
  for (const pre of document.querySelectorAll("#rows .row-body pre")) {
    if (typeof pre.closest === "function" && pre.closest(".fence") !== null) continue
    const host = typeof pre.classList === "object" && pre.classList !== null ? pre.classList.contains("rv-code-host") : false
    if (pre.dataset.rvCopy === "1" && !host) continue
    if (typeof pre.querySelector === "function" && pre.querySelector(".rv-code-copy") !== null) continue
    pre.dataset.rvCopy = "1"
    pre.classList.add("rv-code-host")
    const button = element("button", "rv-code-copy", t("tools.copy"))
    button.type = "button"
    button.setAttribute("aria-label", t("tools.copy"))
    button.setAttribute("aria-live", "polite")
    button.addEventListener("click", (event) => {
      event.preventDefault()
      event.stopPropagation()
      copyCode(pre, button)
    })
    pre.append(button)
  }
}

function mountObserver() {
  const rows = document.getElementById("rows")
  if (!rows) return
  enhanceCodeBlocks()
  const observer = new MutationObserver(() => enhanceCodeBlocks())
  observer.observe(rows, { childList: true, subtree: true })
}

function mount() {
  if (typeof document === "undefined") return
  document.addEventListener("keydown", onDocumentKeydown)
  mountBarHint()
  mountProgress()
  mountObserver()
}

mount()
