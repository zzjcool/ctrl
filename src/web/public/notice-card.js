import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { dayKey, numberOf, timeLabel, toDate } from "./time-format.js"
import { syncedNow } from "./time-sync.js"
import { createChip } from "./chip.js"
import { placeQuoteClock } from "./row-quote.js"

let NOTICE_KINDS = {
  done: t("focus.delivered"),
  review: t("timeline.awaiting-acceptance"),
  blocked_user: t("focus.waiting-for-your-answer"),
  failed: t("tools.failed"),
  dropped: t("focus.dropped"),
  stopped: t("focus.stopped"),
  stalled: t("timeline.system-notification"),
}
onLocaleChange(() => { NOTICE_KINDS = {
  done: t("focus.delivered"),
  review: t("timeline.awaiting-acceptance"),
  blocked_user: t("focus.waiting-for-your-answer"),
  failed: t("tools.failed"),
  dropped: t("focus.dropped"),
  stopped: t("focus.stopped"),
  stalled: t("timeline.system-notification"),
} })

const STALL_NOTICE = /已静默\s*\d+\s*分钟（超过 stall 阈值|看门狗体检/u
const BUDGET_NOTICE = /budget exceeded|budget_exceeded|reached limit/i

const NOTICE_TONES = {
  done: "ok",
  review: "warn",
  blocked_user: "warn",
  failed: "fail",
  dropped: "muted",
  stopped: "muted",
  stalled: "muted",
}

export function noticeKindLabel(kind) {
  return NOTICE_KINDS[String(kind ?? "")] ?? t("focus.delivery")
}

function noticeDisplayKind(fields) {
  if (fields.kind !== "blocked_user") return fields.kind
  if (STALL_NOTICE.test(fields.summary) || STALL_NOTICE.test(fields.title)) return "stalled"
  if (BUDGET_NOTICE.test(fields.summary) || BUDGET_NOTICE.test(fields.title)) return "stopped"
  return "blocked_user"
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

export function focusNoticeEntry(event) {
  if (!event || typeof event !== "object") return null
  const fields = noticeFields(event.data)
  if (fields.title === "" && fields.summary === "") return null
  const date = toDate(event.ts) || new Date(typeof syncedNow === "function" ? syncedNow() : Date.now())
  const rawSeq = numberOf(event.seq)
  return {
    seq: rawSeq === null ? null : Math.trunc(rawSeq),
    date,
    day: dayKey(date),
    focusId: fields.focusId,
    kind: fields.kind,
    displayKind: noticeDisplayKind(fields),
    title: fields.title,
    summary: fields.summary,
  }
}

function headingOf(entry) {
  return entry.title === "" ? entry.summary : entry.title
}

function noticeChipEl(entry) {
  const label = noticeKindLabel(entry.displayKind)
  const doc = typeof document === "undefined" ? null : document
  return createChip({
    label,
    state: entry.displayKind,
    tone: NOTICE_TONES[entry.displayKind] || "muted",
    className: "focus-state notice-kind",
    doc,
  })
}

function noticeTimeEl(entry, className) {
  const date = entry.date instanceof Date ? entry.date : toDate(entry.date) || new Date(typeof syncedNow === "function" ? syncedNow() : Date.now())
  const time = document.createElement("time")
  time.className = className
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  return time
}

function noticeCard(entry) {
  const focusId = typeof entry.focusId === "string" ? entry.focusId : ""
  const card = el("div", "focus-item notice-card")
  card.dataset.card = "large"
  card.dataset.noticeKind = entry.displayKind
  card.dataset.noticeCount = "1"
  const open = focusId === "" ? el("span", "notice-open") : el("button", "notice-open")
  if (focusId !== "") {
    open.type = "button"
    open.dataset.focusId = focusId
    open.setAttribute("aria-label", t("format.colon", [noticeKindLabel(entry.displayKind), headingOf(entry)]))
  }
  const head = el("div", "focus-head")
  const heading = headingOf(entry)
  const title = el("span", "focus-title notice-title", heading)
  head.appendChild(title)
  const chip = noticeChipEl(entry)
  if (chip) head.appendChild(chip)
  open.appendChild(head)
  if (entry.title !== "" && entry.summary !== "") open.appendChild(el("span", "focus-text notice-summary", entry.summary))
  const band = el("div", "focus-band notice-band")
  band.appendChild(noticeTimeEl(entry, "focus-time notice-entry-time"))
  const seq = numberOf(entry.seq)
  if (seq !== null) band.appendChild(el("span", "notice-entry-seq", `seq ${Math.trunc(seq)}`))
  band.appendChild(el("span", "notice-kind-code", entry.kind))
  if (focusId !== "") {
    const focus = el("span", "notice-focus", focusId)
    band.appendChild(focus)
  }
  open.appendChild(band)
  card.appendChild(open)
  return card
}

export function focusNoticeRow(event) {
  const entry = focusNoticeEntry(event)
  if (entry === null) return null
  const seq = entry.seq
  const seqs = seq === null ? [] : [seq]
  const row = el("div", "row row-notice")
  row.dataset.type = "focus_notice"
  row.dataset.sender = "system"
  if (seq !== null) row.dataset.seq = String(seq)
  row.dataset.seqs = seqs.join(" ")
  const body = el("div", "row-body")
  body.appendChild(noticeCard(entry))
  const time = document.createElement("time")
  time.className = "row-time"
  time.dateTime = entry.date.toISOString()
  time.textContent = timeLabel(entry.date)
  row.append(body)
  const heading = headingOf(entry)
  placeQuoteClock(row, time, {
    focusId: entry.focusId,
    title: heading,
    seq,
    role: "notice",
    text: [heading, entry.summary].filter((part) => part !== "").join(" "),
  })
  return { seq, seqs, date: entry.date, day: entry.day, el: row, callIds: [] }
}
