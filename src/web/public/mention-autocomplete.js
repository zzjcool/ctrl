import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { closeQuoteMenu } from "./quote-menu.js"
import { insertQuoteRef, quoteComposerTokens } from "./quote-composer.js"
import { collectMentionCandidates, mentionContextAt, mentionFocusIdFromHash } from "./mention-model.js"

let mentionInput = null

let mentionState = null

let mentionPanel = null

let mentionMounted = false

let mentionOpen = false

let mentionContext = null

let mentionCandidates = []

let mentionActive = 0

let mentionLastKey = ""

let mentionLastRender = ""

let mentionComposing = false

let mentionPointer = false

let mentionPress = null

let mentionGraceUntil = 0

let mentionTimeline = null

let mentionScrollTop = 0

function mentionDoc() {
  return typeof document !== "undefined" && document ? document : null
}

function mentionWin() {
  return typeof window !== "undefined" ? window : null
}

function mentionLater(run, delay) {
  const host = mentionWin() ?? globalThis
  if (host && typeof host.setTimeout === "function") return host.setTimeout(run, delay)
  return 0
}

function mentionEventTarget(event) {
  const target = event ? event.target : null
  if (!target) return null
  return typeof target.closest === "function" ? target : target.parentElement ?? null
}

function mentionItemOfEvent(event) {
  const target = mentionEventTarget(event)
  return target && typeof target.closest === "function" ? target.closest(".mention-item") : null
}

function selectMentionNode(node) {
  if (!node) return false
  const raw = Number(node.dataset ? node.dataset.index : Number.NaN)
  if (!Number.isFinite(raw)) return false
  return selectMentionIndex(Math.trunc(raw))
}

function mentionPanelPointerDown(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  mentionPointer = true
  const id = event && event.pointerId !== undefined ? event.pointerId : null
  mentionPress = {
    id,
    x: Number.isFinite(Number(event && event.clientX)) ? Number(event.clientX) : 0,
    y: Number.isFinite(Number(event && event.clientY)) ? Number(event.clientY) : 0,
    moved: false,
  }
}

function mentionPanelPointerMove(event) {
  if (!mentionPress) return
  if (mentionPress.id !== null && event && event.pointerId !== undefined && mentionPress.id !== event.pointerId) return
  const dx = Number(event && event.clientX) - mentionPress.x
  const dy = Number(event && event.clientY) - mentionPress.y
  if (Math.hypot(dx, dy) > 10) mentionPress.moved = true
}

function releaseMentionPointer(delay) {
  if (!mentionPointer) return
  mentionLater(() => {
    mentionPointer = false
  }, delay)
}

function mentionPanelPointerUp(event) {
  const press = mentionPress
  mentionPress = null
  releaseMentionPointer(400)
  if (!press || press.moved) return
  if (event && event.type === "pointercancel") return
  const node = mentionItemOfEvent(event)
  if (!node) return
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  selectMentionNode(node)
}

function mentionPanelPointerCancel() {
  mentionPress = null
  mentionPointer = false
}

function mentionDocumentPointerUp(event) {
  if (!mentionPointer) return
  if (event && event.type === "pointercancel") {
    mentionPress = null
    mentionPointer = false
    return
  }
  releaseMentionPointer(400)
}

function mentionPanelClick(event) {
  const node = mentionItemOfEvent(event)
  if (!node) return
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  if (event && typeof event.stopPropagation === "function") event.stopPropagation()
  selectMentionNode(node)
}

onLocaleChange(() => {
  if (mentionPanel) mentionPanel.setAttribute("aria-label", t("mention-autocomplete.mention-suggestions"))
})

function ensureMentionPanel() {
  if (mentionPanel) return mentionPanel
  const doc = mentionDoc()
  if (!doc || typeof doc.createElement !== "function") return null
  const host = doc.body || doc.documentElement
  if (!host || typeof host.appendChild !== "function") return null
  const panel = el("div", "mention-panel")
  panel.id = "mention-panel"
  panel.setAttribute("role", "listbox")
  panel.setAttribute("aria-label", t("mention-autocomplete.mention-suggestions"))
  panel.tabIndex = -1
  panel.hidden = true
  panel.addEventListener("pointerdown", mentionPanelPointerDown)
  panel.addEventListener("pointermove", mentionPanelPointerMove)
  panel.addEventListener("pointerup", mentionPanelPointerUp)
  panel.addEventListener("pointercancel", mentionPanelPointerCancel)
  panel.addEventListener("click", mentionPanelClick)
  host.appendChild(panel)
  mentionPanel = panel
  return panel
}

function mentionItemNode(candidate, index) {
  const node = el("div", index === mentionActive ? "mention-item is-active" : "mention-item")
  node.id = `mention-option-${index}`
  node.dataset.index = String(index)
  node.dataset.kind = candidate.kind
  if (candidate.kind === "focus") node.dataset.focusId = candidate.id
  else node.dataset.seq = String(candidate.seq)
  node.setAttribute("role", "option")
  node.setAttribute("aria-selected", index === mentionActive ? "true" : "false")
  const main = el("div", "mention-item-main")
  if (candidate.kind === "message") {
    const role = el("span", "mention-item-role", candidate.roleLabel)
    const text = el("span", "mention-item-text", candidate.preview)
    text.title = candidate.text
    main.append(role, text)
    node.append(main, el("span", "mention-item-meta", candidate.time))
    return node
  }
  const title = el("span", "mention-item-title", candidate.label)
  title.title = candidate.title
  main.append(title)
  node.append(main, el("span", "mention-item-meta", candidate.stateLabel))
  return node
}

function renderMentionPanel(result) {
  if (!mentionPanel) return
  const nodes = []
  mentionCandidates = []
  let index = 0
  for (const group of result.groups) {
    const groupNode = el("div", "mention-group")
    groupNode.dataset.group = group.key
    groupNode.setAttribute("role", "group")
    groupNode.setAttribute("aria-label", group.label)
    const label = el("div", "mention-group-label", group.label)
    label.setAttribute("aria-hidden", "true")
    groupNode.appendChild(label)
    for (const candidate of group.items) {
      groupNode.appendChild(mentionItemNode(candidate, index))
      mentionCandidates.push(candidate)
      index += 1
    }
    nodes.push(groupNode)
  }
  if (mentionCandidates.length === 0) {
    const empty = el("div", "mention-empty", t("mention-autocomplete.no-matches"))
    empty.setAttribute("role", "status")
    nodes.push(empty)
  }
  if (result.hidden > 0) {
    const more = el("div", "mention-more", t("focus.0-more", [result.hidden]))
    more.setAttribute("role", "status")
    nodes.push(more)
  }
  if (typeof mentionPanel.replaceChildren === "function") mentionPanel.replaceChildren(...nodes)
  else {
    mentionPanel.textContent = ""
    for (const node of nodes) mentionPanel.appendChild(node)
  }
}

function setPanelMentionAria() {
  if (!mentionPanel || typeof mentionPanel.setAttribute !== "function") return
  if (!mentionOpen || mentionCandidates.length === 0) {
    if (typeof mentionPanel.removeAttribute === "function") mentionPanel.removeAttribute("aria-activedescendant")
    return
  }
  const next = `mention-option-${mentionActive}`
  if (typeof mentionPanel.getAttribute === "function" && mentionPanel.getAttribute("aria-activedescendant") === next) return
  mentionPanel.setAttribute("aria-activedescendant", next)
}

function paintMentionActive() {
  if (!mentionPanel) return
  const nodes = typeof mentionPanel.querySelectorAll === "function" ? mentionPanel.querySelectorAll(".mention-item") : []
  for (const node of Array.from(nodes)) {
    if (!node || !node.dataset || !node.classList) continue
    const active = Number(node.dataset.index) === mentionActive
    node.classList.toggle("is-active", active)
    node.setAttribute("aria-selected", active ? "true" : "false")
  }
  setPanelMentionAria()
  if (typeof mentionPanel.querySelector !== "function") return
  const activeNode = mentionPanel.querySelector(`#mention-option-${mentionActive}`)
  if (activeNode && typeof activeNode.scrollIntoView === "function") {
    try {
      activeNode.scrollIntoView({ block: "nearest" })
    } catch {}
  }
}

function viewportBox() {
  const win = mentionWin()
  const vv = win && win.visualViewport ? win.visualViewport : null
  const width = vv && Number.isFinite(vv.width) && vv.width > 0 ? vv.width : win && Number.isFinite(win.innerWidth) ? win.innerWidth : 0
  const height = vv && Number.isFinite(vv.height) && vv.height > 0 ? vv.height : win && Number.isFinite(win.innerHeight) ? win.innerHeight : 0
  const left = vv && Number.isFinite(vv.offsetLeft) ? vv.offsetLeft : 0
  const top = vv && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0
  return { left, top, width, height }
}

function positionMentionPanel() {
  if (!mentionPanel || !mentionInput) return
  const panel = mentionPanel
  const inputRect =
    typeof mentionInput.getBoundingClientRect === "function"
      ? mentionInput.getBoundingClientRect()
      : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
  const box = viewportBox()
  if (box.width <= 0 || box.height <= 0) return
  const margin = 8
  const gap = 8
  const maxWidth = Math.min(360, Math.max(240, box.width - margin * 2))
  const width = Math.min(maxWidth, Math.max(240, inputRect.width))
  panel.style.width = `${Math.round(width)}px`
  const panelRect =
    typeof panel.getBoundingClientRect === "function" ? panel.getBoundingClientRect() : { width, height: 0 }
  const height = panelRect.height > 0 ? panelRect.height : panel.offsetHeight || 0
  let left = inputRect.left
  if (left + width > box.left + box.width - margin) left = box.left + box.width - margin - width
  if (left < box.left + margin) left = box.left + margin
  let top = inputRect.top - gap - height
  if (top < box.top + margin) {
    const below = inputRect.bottom + gap
    if (below + height <= box.top + box.height - margin) top = below
    else top = Math.max(box.top + margin, Math.min(below, box.top + box.height - margin - height))
  }
  if (top + height > box.top + box.height - margin) top = Math.max(box.top + margin, box.top + box.height - margin - height)
  panel.style.left = `${Math.round(left)}px`
  panel.style.top = `${Math.round(top)}px`
}

function currentFocusId() {
  const hash = typeof location !== "undefined" ? String(location.hash || "") : ""
  return mentionFocusIdFromHash(hash)
}

function showMention(context) {
  const panel = ensureMentionPanel()
  if (!panel) return
  const result = collectMentionCandidates(mentionState, mentionDoc(), context, currentFocusId())
  const key = `${context.start}:${context.end}:${context.mode}:${context.query.toLowerCase()}`
  const same = mentionOpen && mentionLastKey === key
  const candidates = result.groups.flatMap((group) => group.items)
  const fingerprint = `${candidates.map((item) => (item.kind === "focus" ? `f:${item.id}` : `m:${item.seq}`)).join("|")}#${result.hidden}`
  if (same && mentionLastRender === fingerprint && !panel.hidden) {
    mentionGraceUntil = Date.now() + 160
    return
  }
  mentionContext = context
  mentionLastKey = key
  mentionCandidates = candidates
  mentionLastRender = fingerprint
  if (!same || mentionCandidates.length === 0) mentionActive = 0
  else mentionActive = Math.max(0, Math.min(mentionActive, mentionCandidates.length - 1))
  mentionOpen = true
  mentionGraceUntil = Date.now() + 160
  const doc = mentionDoc()
  mentionTimeline = doc ? doc.getElementById("timeline") : null
  mentionScrollTop = mentionTimeline ? Number(mentionTimeline.scrollTop) || 0 : 0
  closeQuoteMenu()
  panel.hidden = false
  renderMentionPanel(result)
  setPanelMentionAria()
  positionMentionPanel()
}

export function closeMentionAutocomplete() {
  mentionOpen = false
  mentionContext = null
  mentionCandidates = []
  mentionActive = 0
  mentionLastKey = ""
  mentionLastRender = ""
  if (mentionPanel) {
    mentionPanel.hidden = true
    if (typeof mentionPanel.removeAttribute === "function") mentionPanel.removeAttribute("aria-activedescendant")
  }
}

export function mentionAutocompleteIsOpen() {
  return mentionOpen
}

function evaluateMentionAtCaret() {
  if (!mentionInput) return
  const start = mentionInput.selectionStart
  const end = mentionInput.selectionEnd
  if (typeof start !== "number" || start !== end) {
    if (mentionOpen) closeMentionAutocomplete()
    return
  }
  const context = mentionContextAt(mentionInput.value || "", start, quoteComposerTokens())
  if (context === null) {
    if (mentionOpen) closeMentionAutocomplete()
    return
  }
  showMention(context)
}

function selectMentionIndex(index) {
  if (!mentionInput || !mentionContext) return false
  const candidate = mentionCandidates[index]
  if (!candidate) return false
  const context = mentionContext
  closeMentionAutocomplete()
  insertQuoteRef(candidate.ref, { start: context.start, end: context.end })
  return true
}

function moveMention(delta) {
  const count = mentionCandidates.length
  if (count === 0) return
  mentionActive = (mentionActive + delta + count) % count
  paintMentionActive()
}

function blockMentionKey(event) {
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
}

function onMentionKeyDown(event) {
  if (!mentionInput || !event || !mentionOpen) return
  if (mentionComposing || event.isComposing || event.keyCode === 229) return
  const key = event.key
  if (key === "Escape") {
    blockMentionKey(event)
    closeMentionAutocomplete()
    return
  }
  if (key === "ArrowDown" || key === "ArrowUp") {
    if (mentionCandidates.length === 0) return
    blockMentionKey(event)
    moveMention(key === "ArrowDown" ? 1 : -1)
    return
  }
  if (key !== "Enter" && key !== "Tab") return
  if (mentionCandidates.length === 0) return
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
  blockMentionKey(event)
  selectMentionIndex(mentionActive)
}

function onMentionInput(event) {
  if (!mentionInput) return
  if (mentionComposing || (event && event.isComposing)) {
    if (mentionOpen) closeMentionAutocomplete()
    return
  }
  const type = String(event && event.inputType ? event.inputType : "")
  if (type === "insertCompositionText" || type === "insertFromPaste" || type === "insertFromDrop" || type === "insertFromYank") {
    if (mentionOpen) closeMentionAutocomplete()
    return
  }
  if (type === "insertLineBreak" || type === "insertParagraph") {
    if (mentionOpen) closeMentionAutocomplete()
    return
  }
  evaluateMentionAtCaret()
}

function onMentionSelectionKey(event) {
  if (!mentionOpen || !mentionInput || mentionComposing) return
  if (event && (event.metaKey || event.ctrlKey)) return
  evaluateMentionAtCaret()
}

function onMentionDocumentSelection() {
  if (!mentionOpen || !mentionInput || mentionComposing) return
  const doc = mentionDoc()
  if (!doc || doc.activeElement !== mentionInput) return
  evaluateMentionAtCaret()
}

function onMentionCompositionStart() {
  mentionComposing = true
  if (mentionOpen) closeMentionAutocomplete()
}

function onMentionCompositionEnd() {
  mentionComposing = false
  const win = mentionWin()
  const schedule =
    win && typeof win.requestAnimationFrame === "function"
      ? (run) => win.requestAnimationFrame(run)
      : (run) => mentionLater(run, 0)
  schedule(() => {
    if (!mentionComposing) evaluateMentionAtCaret()
  })
}

function onMentionInputBlur() {
  if (mentionPointer) return
  if (mentionOpen) closeMentionAutocomplete()
}

function onMentionPointerDown(event) {
  if (!mentionOpen) return
  const target = mentionEventTarget(event)
  if (!target) return
  if (mentionPanel && (target === mentionPanel || (typeof mentionPanel.contains === "function" && mentionPanel.contains(target)))) return
  if (mentionInput && (target === mentionInput || (typeof mentionInput.contains === "function" && mentionInput.contains(target)))) return
  closeMentionAutocomplete()
}

function onMentionContextMenu() {
  if (mentionOpen) closeMentionAutocomplete()
}

function outsideMentionPanel(event) {
  const target = mentionEventTarget(event)
  if (!target || !mentionPanel) return true
  return !(target === mentionPanel || (typeof mentionPanel.contains === "function" && mentionPanel.contains(target)))
}

function onMentionAnyScroll(event) {
  if (!mentionOpen) return
  const target = event ? event.target : null
  if (mentionPanel && target && (target === mentionPanel || (typeof mentionPanel.contains === "function" && mentionPanel.contains(target)))) return
  if (mentionTimeline && target === mentionTimeline) {
    if (event && event.isTrusted === false) {
      closeMentionAutocomplete()
      return
    }
    const next = Number(mentionTimeline.scrollTop) || 0
    if (next < mentionScrollTop - 1) {
      closeMentionAutocomplete()
      return
    }
    mentionScrollTop = next
    return
  }
  if (Date.now() < mentionGraceUntil) return
  closeMentionAutocomplete()
}

function onMentionUserScroll(event) {
  if (!mentionOpen) return
  if (!outsideMentionPanel(event)) return
  closeMentionAutocomplete()
}

function onMentionViewportChange() {
  if (!mentionOpen) return
  positionMentionPanel()
}

export function mountMentionAutocomplete(options) {
  const opts = options && typeof options === "object" ? options : {}
  mentionInput = opts.input ?? null
  mentionState = opts.state ?? null
  if (!mentionInput || mentionMounted) return
  mentionMounted = true
  ensureMentionPanel()
  if (typeof mentionInput.setAttribute === "function") {
    mentionInput.setAttribute("aria-autocomplete", "list")
    mentionInput.setAttribute("aria-haspopup", "listbox")
    mentionInput.setAttribute("aria-controls", "mention-panel")
  }
  mentionInput.addEventListener("input", onMentionInput)
  mentionInput.addEventListener("keydown", onMentionKeyDown, true)
  mentionInput.addEventListener("keyup", onMentionSelectionKey)
  mentionInput.addEventListener("click", onMentionSelectionKey)
  mentionInput.addEventListener("compositionstart", onMentionCompositionStart)
  mentionInput.addEventListener("compositionend", onMentionCompositionEnd)
  mentionInput.addEventListener("blur", onMentionInputBlur)
  const doc = mentionDoc()
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("selectionchange", onMentionDocumentSelection)
    doc.addEventListener("pointerdown", onMentionPointerDown, true)
    doc.addEventListener("pointerup", mentionDocumentPointerUp, true)
    doc.addEventListener("pointercancel", mentionDocumentPointerUp, true)
    doc.addEventListener("contextmenu", onMentionContextMenu, true)
    doc.addEventListener("visibilitychange", () => {
      if (doc.hidden && mentionOpen) closeMentionAutocomplete()
    })
    doc.addEventListener("scroll", onMentionAnyScroll, true)
    doc.addEventListener("wheel", onMentionUserScroll, { capture: true, passive: true })
    doc.addEventListener("touchmove", onMentionUserScroll, { capture: true, passive: true })
  }
  const win = mentionWin()
  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("resize", onMentionViewportChange)
    win.addEventListener("blur", () => {
      if (mentionOpen) closeMentionAutocomplete()
    })
    win.addEventListener("hashchange", () => {
      if (mentionOpen) closeMentionAutocomplete()
    })
    if (win.visualViewport && typeof win.visualViewport.addEventListener === "function") {
      win.visualViewport.addEventListener("resize", onMentionViewportChange)
      win.visualViewport.addEventListener("scroll", onMentionViewportChange)
    }
  }
}
