import { t, onLocaleChange } from "./i18n.js"
const FOCUS_STATE_LABEL = { open: "待做", queued: "排队中", waiting: "等待中", doing: "在跑", blocked: "等你处理", review: "待复核", done: "已完成", dropped: "已放弃", failed: "已失败" }
onLocaleChange(() => { Object.assign(FOCUS_STATE_LABEL, { open: t("focus.to-do"), queued: t("tools.queued"), waiting: t("focus.waiting"), doing: t("focus.running"), blocked: t("focus.waiting-for-you"), review: t("focus.needs-review"), done: t("tools.done"), dropped: t("focus.dropped"), failed: t("focus.failed") }) })

let FOCUS_UNREAD_LABEL = t("focus.just-delivered-unread")
onLocaleChange(() => { FOCUS_UNREAD_LABEL = t("focus.just-delivered-unread") })

function focusNeedsHuman(item) {
  if (item === null || typeof item !== "object") return false
  if (item.asking === true) return true
  if (item.state !== "blocked" && item.state !== "waiting_human" && item.state !== "blocked_user") return false
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  return refs.some((ref) => ref !== null && typeof ref === "object" && ref.met !== true && ref.kind === "user")
}

function focusAsksUser(item) {
  if (item === null || typeof item !== "object") return false
  if (item.state !== "blocked") return false
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  return refs.some((ref) => {
    if (ref === null || typeof ref !== "object") return false
    if (ref.kind !== "user" || ref.met === true) return false
    return ref.question !== null && typeof ref.question === "object"
  })
}

function focusStatusLabel(item) {
  if (item === null || typeof item !== "object") return ""
  const state = typeof item.state === "string" && item.state !== "" ? item.state : "open"
  if (item.unread === true && (state === "done" || state === "dropped" || state === "failed") && !focusAsksUser(item)) return FOCUS_UNREAD_LABEL
  return FOCUS_STATE_LABEL[state] || state
}

export { FOCUS_STATE_LABEL, FOCUS_UNREAD_LABEL, focusAsksUser, focusNeedsHuman, focusStatusLabel }
