import { t, onLocaleChange } from "./i18n.js"
const FOCUS_STATE_LABEL = { open: "待做", queued: "排队中", waiting: "等待中", doing: "在跑", blocked: "等你处理", review: "待复核", stopped: "已停止", done: "已完成", dropped: "已放弃", failed: "已失败" }
onLocaleChange(() => { Object.assign(FOCUS_STATE_LABEL, { open: t("focus.to-do"), queued: t("tools.queued"), waiting: t("focus.waiting"), doing: t("focus.running"), blocked: t("focus.waiting-for-you"), review: t("focus.needs-review"), stopped: t("focus.stopped"), done: t("tools.done"), dropped: t("focus.dropped"), failed: t("focus.failed") }) })

let FOCUS_UNREAD_LABEL = t("focus.just-delivered-unread")
onLocaleChange(() => { FOCUS_UNREAD_LABEL = t("focus.just-delivered-unread") })

function focusStoppedLabel(item) {
  if (item === null || typeof item !== "object") return t("focus.stopped")
  const text = [item.reason, item.why].filter((part) => typeof part === "string" && part.trim() !== "").map((part) => part.trim()).join(" ")
  if (/focus steps|step budget|步数|steps .*reached limit/i.test(text)) return t("focus.stopped-step-limit")
  if (/focus tokens|token budget|global tokens|budget exceeded|预算/i.test(text)) return t("focus.stopped-budget")
  return t("focus.stopped")
}

function focusNeedsHuman(item) {
  if (item === null || typeof item !== "object") return false
  if (item.state === "stopped" || item.actorState === "stopped") return false
  if (item.asking === true) return true
  if (item.state !== "blocked" && item.state !== "waiting_human" && item.state !== "blocked_user") return false
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  return refs.some((ref) => ref !== null && typeof ref === "object" && ref.met !== true && ref.kind === "user")
}

function isStoppedItem(item) {
  if (item === null || typeof item !== "object") return false
  if (item.state === "stopped" || item.actorState === "stopped") return true
  if (item.state !== "blocked" && item.state !== "waiting_human" && item.state !== "blocked_user") return false
  return focusNeedsHuman(item) === false && item.asking !== true
}

function focusAsksUser(item) {
  if (item === null || typeof item !== "object") return false
  if (item.state !== "blocked") return false
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  return refs.some((ref) => {
    if (ref === null || typeof ref !== "object") return false
    if (ref.kind !== "user" || ref.met === true) return false
    const question = ref.question
    if (question === null || typeof question !== "object") return false
    const status = typeof question.status === "string" ? question.status.trim() : ""
    return status === "" || status === "open"
  })
}

function focusStatusLabel(item) {
  if (item === null || typeof item !== "object") return ""
  const state = typeof item.state === "string" && item.state !== "" ? item.state : "open"
  if (item.unread === true && (state === "done" || state === "dropped" || state === "failed") && !focusAsksUser(item)) return FOCUS_UNREAD_LABEL
  if (isStoppedItem(item)) {
    if (state === "stopped" || item.actorState === "stopped") return focusStoppedLabel(item)
    if (state === "blocked" || state === "waiting_human" || state === "blocked_user") return t("focus.blocked-state")
  }
  if (state === "blocked" && focusNeedsHuman(item)) return FOCUS_STATE_LABEL.blocked
  return FOCUS_STATE_LABEL[state] || state
}

export { FOCUS_STATE_LABEL, FOCUS_UNREAD_LABEL, focusAsksUser, focusNeedsHuman, focusStatusLabel, focusStoppedLabel, isStoppedItem }
