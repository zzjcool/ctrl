import { el } from "./web-utils.js"
import { dayKey, numberOf, timeLabel, toDate } from "./time-format.js"

const NOTICE_KINDS = {
  done: "已交付",
  review: "待验收",
  blocked_user: "等你回答",
  failed: "失败",
  dropped: "已放弃",
  stalled: "系统通知",
}

const STALL_NOTICE = /已静默\s*\d+\s*分钟（超过 stall 阈值|看门狗体检/u

export function noticeKindLabel(kind) {
  return NOTICE_KINDS[String(kind ?? "")] ?? "交付"
}

export function noticeDisplayKind(fields) {
  if (fields.kind !== "blocked_user") return fields.kind
  if (!STALL_NOTICE.test(fields.summary) && !STALL_NOTICE.test(fields.title)) return "blocked_user"
  return "stalled"
}

export function noticeFields(data) {
  const notice = data && typeof data === "object" ? data : {}
  return {
    focusId: typeof notice.focusId === "string" ? notice.focusId : "",
    kind: typeof notice.kind === "string" ? notice.kind : "done",
    title: typeof notice.title === "string" ? notice.title.trim() : "",
    summary: typeof notice.summary === "string" ? notice.summary.trim() : "",
  }
}

export function focusNoticeRow(event) {
  const fields = noticeFields(event.data)
  if (fields.title === "" && fields.summary === "") return null
  const date = toDate(event.ts) || new Date()
  const row = el("div", "row row-notice")
  row.dataset.type = "focus_notice"
  const seq = numberOf(event.seq)
  if (seq !== null) row.dataset.seq = String(Math.trunc(seq))
  const body = el("div", "row-body")
  body.appendChild(noticeCard(fields))
  const time = document.createElement("time")
  time.className = "row-time"
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  row.append(body, time)
  return { seq: event.seq, date, day: dayKey(date), el: row, callIds: [] }
}

function noticeCard(fields) {
  const kind = noticeDisplayKind(fields)
  const card = el("div", "tool notice-card")
  card.dataset.noticeKind = kind
  const dot = el("span", "notice-dot")
  dot.setAttribute("aria-hidden", "true")
  card.appendChild(dot)
  const heading = fields.title === "" ? fields.summary : fields.title
  const label = noticeKindLabel(kind)
  const open = fields.focusId === "" ? el("span", "notice-open") : el("button", "notice-open")
  if (fields.focusId !== "") {
    open.type = "button"
    open.dataset.focusId = fields.focusId
    open.setAttribute("aria-label", `${label}：${heading}`)
  }
  open.appendChild(el("span", "notice-title", heading))
  if (fields.title !== "" && fields.summary !== "") open.appendChild(el("span", "notice-summary", fields.summary))
  card.appendChild(open)
  card.appendChild(el("span", "notice-kind", label))
  return card
}
