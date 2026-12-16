import { el } from "./web-utils.js"
import { dayKey, numberOf, timeLabel, toDate, absoluteTime } from "./time-format.js"
import { createChip } from "./chip.js"

const NOTICE_KINDS = {
  done: "已交付",
  review: "待验收",
  blocked_user: "等你回答",
  failed: "失败",
  dropped: "已放弃",
  stalled: "系统通知",
}

const STALL_NOTICE = /已静默\s*\d+\s*分钟（超过 stall 阈值|看门狗体检/u

const NOTICE_TONES = {
  done: "ok",
  review: "warn",
  blocked_user: "warn",
  failed: "fail",
  dropped: "muted",
  stalled: "muted",
}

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

export function focusNoticeEntry(event) {
  if (!event || typeof event !== "object") return null
  const fields = noticeFields(event.data)
  if (fields.title === "" && fields.summary === "") return null
  const date = toDate(event.ts) || new Date()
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

function seqRank(entry) {
  const seq = entry ? numberOf(entry.seq) : null
  return seq === null ? Number.POSITIVE_INFINITY : Math.trunc(seq)
}

function orderedEntries(entries) {
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry === "object") : []
  const sorted = [...list].sort((left, right) => seqRank(left) - seqRank(right))
  const seen = new Set()
  const unique = []
  for (const entry of sorted) {
    const seq = numberOf(entry.seq)
    if (seq !== null) {
      const key = Math.trunc(seq)
      if (seen.has(key)) continue
      seen.add(key)
    }
    unique.push(entry)
  }
  return unique
}

export function groupNoticeEntries(entries) {
  const ordered = orderedEntries(entries)
  const groups = []
  for (const entry of ordered) {
    const focusId = typeof entry.focusId === "string" ? entry.focusId : ""
    const last = groups[groups.length - 1]
    if (focusId !== "" && last && last.focusId === focusId) {
      last.entries.push(entry)
      continue
    }
    groups.push({ focusId, entries: [entry] })
  }
  return groups
}

function headingOf(entry) {
  return entry.title === "" ? entry.summary : entry.title
}

function ariaLabelOf(ordered, focusId) {
  const latest = ordered[ordered.length - 1]
  const heading = headingOf(latest)
  if (ordered.length === 1) return `${noticeKindLabel(latest.displayKind)}：${heading}`
  return `${ordered.length} 条通知：${ordered.map((entry) => entry.kind).join(" → ")} · ${heading}`
}

function noticeChipEl(entry) {
  const label = noticeKindLabel(entry.displayKind)
  const doc = typeof document === "undefined" ? null : document
  return createChip({
    label,
    state: entry.displayKind,
    tone: NOTICE_TONES[entry.displayKind] || "muted",
    className: "focus-state notice-kind",
    title: `${entry.displayKind} · ${label}`,
    doc,
  })
}

function noticeTimeEl(entry, className) {
  const date = entry.date instanceof Date ? entry.date : toDate(entry.date) || new Date()
  const time = document.createElement("time")
  time.className = className
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  time.title = absoluteTime(date)
  return time
}

function noticeEntryEl(entry) {
  const item = el("div", "notice-entry")
  item.dataset.kind = entry.kind
  const seq = numberOf(entry.seq)
  if (seq !== null) item.dataset.seq = String(Math.trunc(seq))
  const head = el("div", "notice-entry-head")
  const chip = noticeChipEl(entry)
  if (chip) head.appendChild(chip)
  const heading = headingOf(entry)
  const title = el("span", "notice-title", heading)
  title.title = heading
  head.appendChild(title)
  head.appendChild(noticeTimeEl(entry, "notice-entry-time"))
  item.appendChild(head)
  const meta = el("div", "notice-entry-meta")
  meta.appendChild(el("span", "notice-kind-code", entry.kind))
  if (seq !== null) meta.appendChild(el("span", "notice-entry-seq", `seq ${Math.trunc(seq)}`))
  if (entry.title !== "" && entry.summary !== "") meta.appendChild(el("span", "notice-summary", entry.summary))
  item.appendChild(meta)
  return item
}

function noticeCard(ordered, focusId) {
  const latest = ordered[ordered.length - 1]
  const card = el("div", "focus-item notice-card")
  card.dataset.card = "large"
  card.dataset.noticeKind = latest.displayKind
  card.dataset.noticeCount = String(ordered.length)
  const open = focusId === "" ? el("span", "notice-open") : el("button", "notice-open")
  if (focusId !== "") {
    open.type = "button"
    open.dataset.focusId = focusId
    open.setAttribute("aria-label", ariaLabelOf(ordered, focusId))
  }
  const head = el("div", "focus-head")
  const heading = headingOf(latest)
  const title = el("span", "focus-title notice-title", heading)
  title.title = heading
  head.appendChild(title)
  const chip = noticeChipEl(latest)
  if (chip) head.appendChild(chip)
  open.appendChild(head)
  if (latest.title !== "" && latest.summary !== "") open.appendChild(el("span", "focus-text notice-summary", latest.summary))
  if (ordered.length > 1) {
    const group = el("div", "notice-group")
    group.appendChild(el("span", "notice-kinds", `${ordered.length} 条通知：${ordered.map((entry) => entry.kind).join(" → ")}`))
    const entries = el("div", "focus-worker-rows notice-entries")
    for (const entry of ordered.slice(0, -1)) entries.appendChild(noticeEntryEl(entry))
    group.appendChild(entries)
    open.appendChild(group)
  }
  const band = el("div", "focus-band notice-band")
  band.appendChild(noticeTimeEl(latest, "focus-time notice-entry-time"))
  const seq = numberOf(latest.seq)
  if (seq !== null) band.appendChild(el("span", "notice-entry-seq", `seq ${Math.trunc(seq)}`))
  band.appendChild(el("span", "notice-kind-code", latest.kind))
  if (focusId !== "") {
    const focus = el("span", "notice-focus", focusId)
    focus.title = focusId
    band.appendChild(focus)
  }
  open.appendChild(band)
  card.appendChild(open)
  return card
}

export function focusNoticeGroupRow(entries) {
  const ordered = orderedEntries(entries)
  if (ordered.length === 0) return null
  const latest = ordered[ordered.length - 1]
  const focusId = typeof latest.focusId === "string" ? latest.focusId : ""
  const seqs = ordered.map((entry) => numberOf(entry.seq)).filter((seq) => seq !== null).map((seq) => Math.trunc(seq))
  const seq = seqs.length > 0 ? seqs[seqs.length - 1] : null
  const date = latest.date instanceof Date ? latest.date : toDate(latest.date) || new Date()
  const day = latest.day || dayKey(date)
  const row = el("div", "row row-notice")
  row.dataset.type = "focus_notice"
  row.dataset.sender = "system"
  if (seq !== null) row.dataset.seq = String(seq)
  row.dataset.seqs = seqs.join(" ")
  const body = el("div", "row-body")
  body.appendChild(noticeCard(ordered, focusId))
  const time = document.createElement("time")
  time.className = "row-time"
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  row.append(body, time)
  return {
    seq,
    seqs,
    date,
    day,
    el: row,
    callIds: [],
    notice: { focusId, entries: ordered },
  }
}

export function focusNoticeRow(event) {
  const entry = focusNoticeEntry(event)
  if (entry === null) return null
  return focusNoticeGroupRow([entry])
}
