import { t } from "./i18n.js"
import { el } from "./web-utils.js"
import { iconSvgMarkup } from "./icons.js"
import { FOCUS_STATE_LABEL, FOCUS_UNREAD_LABEL } from "./focus-status.js"

const STATE_ICONS = {
  open: "circle",
  queued: "clock",
  waiting: "clock",
  doing: "play",
  blocked: "pause",
  review: "eye",
  done: "state-check",
  dropped: "ban",
  failed: "state-x",
}

const STATE_DESCRIPTIONS = {
  open: "focus.state-open-desc",
  queued: "focus.state-queued-desc",
  waiting: "focus.state-waiting-desc",
  doing: "focus.state-doing-desc",
  blocked: "focus.state-blocked-desc",
  review: "focus.state-review-desc",
  done: "focus.state-done-desc",
  dropped: "focus.state-dropped-desc",
  failed: "focus.state-failed-desc",
}

export function focusStateIconName(state) {
  const key = typeof state === "string" ? state.trim().toLowerCase() : ""
  return STATE_ICONS[key] || "circle"
}

function tagIconNode(name) {
  const mark = el("span", "focus-tag-icon")
  mark.setAttribute("aria-hidden", "true")
  mark.innerHTML = iconSvgMarkup(name)
  const svg = typeof mark.querySelector === "function" ? mark.querySelector("svg") : null
  if (svg) for (const child of Array.from(svg.childNodes || [])) if (child && child.nodeType === 3 && String(child.textContent || "").trim() === "") child.remove()
  return mark
}

export function decorateFocusTag(node, spec) {
  if (!node || typeof node !== "object") return node
  const options = spec !== null && typeof spec === "object" ? spec : {}
  node.tabIndex = 0
  if (node.dataset) {
    if (typeof options.kind === "string" && options.kind !== "") node.dataset.tagKind = options.kind
    if (options.value !== undefined && options.value !== null) node.dataset.tagValue = String(options.value)
    if (typeof options.state === "string" && options.state !== "") node.dataset.tagState = options.state
    if (options.unread === true) node.dataset.tagUnread = "1"
    if (options.local === true) node.dataset.tagLocal = "1"
  }
  if (typeof options.label === "string" && options.label !== "" && typeof node.setAttribute === "function") {
    node.setAttribute("aria-label", options.label)
  }
  if (typeof node.setAttribute === "function") node.setAttribute("role", "button")
  const icon = typeof options.icon === "string" && options.icon !== "" ? options.icon : options.kind === "state" ? focusStateIconName(options.state) : ""
  if (icon === "") return node
  if (typeof document === "undefined" || !document || typeof document.createElement !== "function") return node
  const mark = tagIconNode(icon)
  if (typeof node.insertBefore === "function") node.insertBefore(mark, node.firstChild || null)
  else if (typeof node.appendChild === "function") node.appendChild(mark)
  return node
}

export function focusTagTipCopy(node) {
  const data = node && node.dataset && typeof node.dataset === "object" ? node.dataset : null
  if (data === null) return null
  const kind = typeof data.tagKind === "string" ? data.tagKind : ""
  const value = typeof data.tagValue === "string" ? data.tagValue : ""
  if (kind === "role") return { title: t("focus.role-0", [value]), desc: t("focus.role-tip-desc") }
  if (kind === "trigger") return { title: t("focus.trigger-tip-0", [value]), desc: t("focus.trigger-tip-desc") }
  if (kind === "machine") {
    const local = data.tagLocal === "1"
    return {
      title: t("focus.machine-tip-0", [local ? t("focus.local-machine") : value]),
      desc: t(local ? "focus.local-machine-tip-desc" : "focus.machine-tip-desc"),
    }
  }
  if (kind === "cwd") return { title: t("focus.cwd-tip-0", [value]), desc: t("focus.cwd-tip-desc") }
  if (kind === "state") {
    const state = typeof data.tagState === "string" ? data.tagState.trim().toLowerCase() : ""
    const unread = data.tagUnread === "1"
    const label = unread ? FOCUS_UNREAD_LABEL : FOCUS_STATE_LABEL[state] || value
    const key = unread ? "focus.state-unread-desc" : STATE_DESCRIPTIONS[state] || "focus.state-desc"
    return { title: t("focus.state-tip-0", [label]), desc: t(key) }
  }
  return null
}

export { STATE_ICONS, STATE_DESCRIPTIONS }
