const FOCUS_STATE_LABEL = { open: "待做", queued: "排队中", waiting: "等待中", doing: "在跑", blocked: "等你处理", review: "待复核", done: "已完成", dropped: "已放弃", failed: "已失败" }

const FOCUS_UNREAD_LABEL = "刚交付 · 未读"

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
  if (item.unread === true && state !== "doing" && state !== "review" && !focusAsksUser(item)) return FOCUS_UNREAD_LABEL
  return FOCUS_STATE_LABEL[state] || state
}

export { FOCUS_STATE_LABEL, FOCUS_UNREAD_LABEL, focusAsksUser, focusStatusLabel }
