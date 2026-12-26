import { t } from "./i18n.js"
const UNREAD_CAP = 99

const RAIL_DESKTOP_QUERY = "(min-width: 920px)"

const TIP_GAP = 8

const TIP_EDGE = 8

let tipDoc = null

let tipWin = null

let tipNode = null

let activeRow = null

let focusRow = null

function whole(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return Math.max(0, Math.trunc(number))
}

function unreadCount(value) {
  if (value === null) return null
  return whole(value)
}

function textOf(node) {
  return node && typeof node.textContent === "string" ? node.textContent.trim() : ""
}

function countText(value) {
  const number = unreadCount(value)
  if (number === null) return "—"
  if (number === 0) return ""
  return number > UNREAD_CAP ? `${UNREAD_CAP}+` : String(number)
}

function focusRowOf(node) {
  if (!node || typeof node.closest !== "function") return null
  return node.closest("[data-work-open='focus']")
}

export function unreadBadgeText(value) {
  return countText(value)
}

export function railRowLabel(row) {
  if (!row) return ""
  const attr = typeof row.getAttribute === "function" ? row.getAttribute("data-label") || row.getAttribute("title") : ""
  const nameNode = typeof row.querySelector === "function" ? row.querySelector(".side-name") : null
  const base = String((row.dataset && row.dataset.label) || textOf(nameNode) || attr || "").trim()
  if (base === "") return ""
  const parts = [base]
  const badge = typeof row.querySelector === "function" ? row.querySelector(".side-unread") : null
  if (badge && badge.hidden !== true && textOf(badge) !== "") {
    const count = (badge.dataset && badge.dataset.count) || textOf(badge)
    parts.push(count === "—" ? t("rail.unread") : t("rail.0-unread", [count]))
  }
  const dot = typeof row.querySelector === "function" ? row.querySelector(".side-dot") : null
  if (dot && dot.hidden !== true) {
    const pending = row.dataset && row.dataset.pending ? String(row.dataset.pending) : ""
    parts.push(pending !== "" && pending !== "0" ? t("rail.0-pending", [pending]) : t("rail.pending"))
  }
  return parts.join(" · ")
}

function syncRowLabel(row) {
  if (!row) return
  if (typeof row.hasAttribute !== "function" || typeof row.setAttribute !== "function") return
  if (!row.hasAttribute("aria-label")) return
  const label = railRowLabel(row)
  if (label !== "") row.setAttribute("aria-label", label)
}

function desktopCollapsed(doc, win) {
  const media = win && typeof win.matchMedia === "function" ? win.matchMedia(RAIL_DESKTOP_QUERY) : null
  if (media !== null && media !== undefined && media.matches === false) return false
  const root = doc && doc.documentElement ? doc.documentElement : null
  const open = root && typeof root.getAttribute === "function" ? root.getAttribute("data-rail-open") : null
  return open !== "true"
}

function placeTip(row) {
  if (!tipNode || !row || typeof row.getBoundingClientRect !== "function") return
  const rect = row.getBoundingClientRect()
  const tipRect = typeof tipNode.getBoundingClientRect === "function" ? tipNode.getBoundingClientRect() : { width: 0, height: 0 }
  const width = Number(tipRect.width) || 0
  const height = Number(tipRect.height) || 0
  const viewW = Number(tipWin && tipWin.innerWidth) || 0
  const viewH = Number(tipWin && tipWin.innerHeight) || 0
  let left = Number(rect.right) + TIP_GAP
  if (viewW > 0 && left + width > viewW - TIP_EDGE) {
    const flipped = Number(rect.left) - TIP_GAP - width
    left = flipped >= TIP_EDGE ? flipped : Math.max(TIP_EDGE, viewW - TIP_EDGE - width)
  }
  let top = Number(rect.top) + Number(rect.height) / 2 - height / 2
  if (viewH > 0) top = Math.min(Math.max(TIP_EDGE, top), Math.max(TIP_EDGE, viewH - TIP_EDGE - height))
  tipNode.style.left = `${Math.round(left)}px`
  tipNode.style.top = `${Math.round(top)}px`
}

function clearDescribed(row) {
  if (!row || typeof row.getAttribute !== "function" || typeof row.removeAttribute !== "function") return
  const id = tipNode && tipNode.id ? tipNode.id : "rail-tip"
  if (row.getAttribute("aria-describedby") === id) row.removeAttribute("aria-describedby")
}

export function hideRailTip() {
  if (activeRow !== null) clearDescribed(activeRow)
  activeRow = null
  if (tipNode !== null) {
    tipNode.hidden = true
  }
}

export function refreshRailMarks() {
  if (tipNode === null || activeRow === null || tipNode.hidden === true) return
  const label = railRowLabel(activeRow)
  if (label !== "") tipNode.textContent = label
  placeTip(activeRow)
}

function showTip(row) {
  if (tipNode === null || !desktopCollapsed(tipDoc, tipWin)) {
    hideRailTip()
    return
  }
  const label = railRowLabel(row)
  if (label === "") return
  if (activeRow !== null && activeRow !== row) clearDescribed(activeRow)
  activeRow = row
  tipNode.textContent = label
  tipNode.hidden = false
  if (typeof row.setAttribute === "function") row.setAttribute("aria-describedby", tipNode.id || "rail-tip")
  placeTip(row)
}

export function mountRailMarks(doc, win) {
  if (!doc || typeof doc.getElementById !== "function" || typeof doc.querySelectorAll !== "function") return
  const tip = doc.getElementById("rail-tip")
  if (!tip) return
  tipDoc = doc
  tipWin = win
  tipNode = tip
  activeRow = null
  focusRow = null
  const rows = Array.from(doc.querySelectorAll("[data-work-open]"))
  for (const row of rows) {
    row.addEventListener("pointerenter", (event) => {
      if (event && event.pointerType === "touch") return
      showTip(row)
    })
    row.addEventListener("pointerleave", () => {
      if (activeRow === row && focusRow !== row) hideRailTip()
    })
    row.addEventListener("focus", () => {
      focusRow = row
      showTip(row)
    })
    row.addEventListener("blur", () => {
      if (focusRow === row) focusRow = null
      if (activeRow === row && (typeof doc.activeElement !== "object" || doc.activeElement !== row)) hideRailTip()
    })
    row.addEventListener("click", () => {
      if (activeRow === row) hideRailTip()
    })
  }
  if (typeof doc.addEventListener === "function") {
    doc.addEventListener("keydown", (event) => {
      if (event && event.key === "Escape") hideRailTip()
    })
    doc.addEventListener("pointerdown", (event) => {
      if (activeRow === null) return
      const target = event ? event.target : null
      if (target && typeof activeRow.contains === "function" && activeRow.contains(target)) return
      hideRailTip()
    })
    doc.addEventListener("scroll", hideRailTip, true)
    doc.addEventListener("visibilitychange", () => {
      if (doc.hidden === true) hideRailTip()
    })
  }
  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("resize", hideRailTip)
  }
}

export function paintUnreadBadge(pill, unread) {
  if (!pill) return ""
  const text = countText(unread)
  pill.textContent = text
  pill.hidden = text === ""
  const number = unreadCount(unread)
  if (pill.dataset) {
    if (number === null || number === 0) delete pill.dataset.count
    else pill.dataset.count = String(number)
  }
  if (typeof pill.removeAttribute === "function") pill.removeAttribute("title")
  else pill.title = ""
  const row = focusRowOf(pill)
  if (row) syncRowLabel(row)
  refreshRailMarks()
  return text
}

export function paintPendingDot(dot, pending) {
  if (!dot) return
  const count = whole(pending) ?? 0
  dot.hidden = count === 0
  const row = focusRowOf(dot)
  if (row && row.dataset) {
    if (count === 0) delete row.dataset.pending
    else row.dataset.pending = String(count)
    syncRowLabel(row)
  }
  refreshRailMarks()
}
