import { t } from "./i18n.js"
import { el, oneLine } from "./web-utils.js"
import { toDate, timeLabel } from "./time-format.js"
import { createChip } from "./chip.js"
import { paintMarkdownInline } from "./markdown.js"
import { iconMarkup } from "./icons.js"
import { acknowledgeUnreadItem, beginFocusAck, openTimelineAt } from "./focus-unread.js"
import { focusStageInfo } from "./focus-stage.js"
import { FOCUS_STATE_LABEL, focusStatusLabel } from "./focus-status.js"
import { installFocusCardStats, rememberFocusStats } from "./focus-stats.js"
import { focusCwdNode, focusMachineNode } from "./focus-machine.js"
import { decorateFocusTag, focusStateIconName } from "./focus-tag.js"

const FOCUS_UNREAD_GONE_FALLBACK_MS = 120
const expandedAnswered = new Set()

if (typeof document !== "undefined") installFocusCardStats()

function focusCardText(item) {
  const title = typeof item.title === "string" ? item.title.trim() : ""
  const lines = String(item.text ?? "").split("\n").map((part) => part.trim())
  const heading = title !== "" ? title : lines.find((part) => part !== "") || ""
  const notice = typeof item.noticeSummary === "string" ? String(item.noticeSummary).replace(/\s+/gu, " ").trim() : ""
  if (notice !== "") return { heading, summary: notice }
  const kept = []
  for (const line of lines) {
    if (line === "" || line.startsWith("#")) continue
    if (/[：:]$/u.test(line) && line.length <= 12) continue
    if (heading !== "" && (line === heading || (heading.endsWith("…") && line.startsWith(heading.slice(0, -1))))) continue
    kept.push(line)
  }
  return { heading, summary: kept.join("\n") }
}

function focusCardStageInfo(item) {
  return focusStageInfo(item)
}

function reducedMotion() {
  return typeof window !== "undefined" && window && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches === true
}

function focusCardDecorate(row, item, prev) {
  if (typeof rememberFocusStats === "function") rememberFocusStats(item)
  const info = item.state === "queued" ? null : focusCardStageInfo(item)
  row.dataset.percent = info === null ? "" : `${info.percent}%`
  row.dataset.stage = info === null ? "" : `${info.names.join("/")}#${info.at}#${info.finished ? "done" : "now"}`
  row.dataset.unread = item !== null && typeof item === "object" && item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed") ? "1" : "0"
  if (prev !== undefined && prev !== null && typeof prev.state === "string" && prev.state !== "" && prev.state !== item.state && !reducedMotion()) {
    row.dataset.roll = "1"
  }
}

function clearFocusRoll(event) {
  if (!event || event.animationName !== "focus-roll") return
  const target = event.target
  const row = target && typeof target.closest === "function" ? target.closest(".focus-item") : null
  if (row && row.dataset && row.dataset.roll === "1") delete row.dataset.roll
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("animationend", clearFocusRoll)


function stripFocusTitles(root) {
  if (!root || typeof root !== "object") return
  const nodes = [root]
  if (typeof root.querySelectorAll === "function") {
    try {
      const found = root.querySelectorAll("[title]")
      if (found && typeof found.length === "number") for (const node of Array.from(found)) nodes.push(node)
    } catch {}
  }
  for (const node of nodes) {
    if (node && node.classList && typeof node.classList.contains === "function" && node.classList.contains("focus-cwd")) continue
    if (node && typeof node.removeAttribute === "function") node.removeAttribute("title")
  }
}

function focusCardChipEl(item, label, tone) {
  const running = item.state === "doing"
  const text = typeof label === "string" && label !== "" ? label : (typeof focusStatusLabel === "function" ? focusStatusLabel(item) : FOCUS_STATE_LABEL[item.state]) || item.state
  const doc = typeof document === "undefined" ? null : document
  const chip = createChip({
    label: text,
    state: typeof tone === "string" && tone !== "" ? tone : item.state,
    className: running ? "focus-state is-running" : "focus-state",
    doc,
  })
  const tags = el("span", "focus-head-tags")
  const roleName = typeof item.roleName === "string" ? item.roleName.trim() : ""
  const roleId = typeof item.roleId === "string" ? item.roleId.trim() : ""
  const roleLabel = roleName !== "" ? roleName : roleId
  if (roleLabel !== "") {
    const role = el("span", "focus-role", roleLabel)
    if (roleId !== "") role.dataset.roleId = roleId
    if (typeof decorateFocusTag === "function") decorateFocusTag(role, { kind: "role", value: roleLabel, icon: "roles", label: t("focus.role-0", [roleLabel]) })
    tags.append(role)
  }
  const triggerName = typeof item.triggerName === "string" ? item.triggerName.trim() : ""
  const triggerId = typeof item.triggerId === "string" ? item.triggerId.trim() : ""
  const triggerLabel = triggerName !== "" ? triggerName : triggerId
  if (triggerLabel !== "") {
    const trigger = el("span", "focus-role focus-trigger", t("focus.trigger-0", [triggerLabel]))
    if (triggerId !== "") trigger.dataset.triggerId = triggerId
    if (typeof decorateFocusTag === "function") decorateFocusTag(trigger, { kind: "trigger", value: triggerLabel, icon: "trigger", label: t("focus.trigger-tip-0", [triggerLabel]) })
    tags.append(trigger)
  }
  if (typeof focusMachineNode === "function") {
    const machine = focusMachineNode(item, "focus-machine")
    if (machine !== null) tags.append(machine)
  }
  if (typeof focusCwdNode === "function") {
    const cwd = focusCwdNode(item, "focus-cwd")
    if (cwd !== null) tags.append(cwd)
  }
  if (chip !== null) {
    const state = typeof item.state === "string" ? item.state : ""
    const unread = item.unread === true && (state === "done" || state === "dropped" || state === "failed")
    const action = running ? t("focus.live-data") : t("focus.usage")
    const icon = typeof focusStateIconName === "function" ? focusStateIconName(state) : ""
    if (typeof decorateFocusTag === "function") decorateFocusTag(chip, { kind: "state", value: text, state, unread, icon, label: t("focus.state-aria-tip", [text, action]) })
    chip.tabIndex = 0
    chip.setAttribute("role", "button")
    chip.setAttribute("aria-label", t("focus.state-aria-tip", [text, action]))
    tags.append(chip)
  }
  return tags
}

function focusCardJumpEl(item) {
  const jump = el("button", "focus-unread-jump", t("focus.view-chat"))
  jump.type = "button"
  jump.dataset.seq = String(item.noticeSeq)
  jump.addEventListener("click", (event) => {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    openTimelineAt(item.noticeSeq)
  })
  return jump
}

function focusUnreadGoneMs(node) {
  let raw = ""
  try {
    const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null
    if (style && typeof style.getPropertyValue === "function") raw = String(style.getPropertyValue("--motion-fast") || "").trim()
  } catch {
    raw = ""
  }
  const value = Number.parseFloat(raw)
  if (!Number.isFinite(value)) return FOCUS_UNREAD_GONE_FALLBACK_MS
  if (raw.endsWith("ms")) return value
  if (raw.endsWith("s")) return value * 1000
  return FOCUS_UNREAD_GONE_FALLBACK_MS
}

function focusCardAckEl(item) {
  const ack = el("button", "focus-unread-ack", t("focus.got-it"))
  ack.type = "button"
  ack.dataset.focusId = item.id
  ack.addEventListener("click", (event) => {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    beginFocusAck(item.id)
    const row = typeof ack.closest === "function" ? ack.closest(".focus-item") : null
    const mark = row && typeof row.querySelectorAll === "function" ? row.querySelectorAll(".focus-state")[0] : null
    if (mark && mark.classList) mark.classList.add("is-gone")
    ack.disabled = true
    if (ack.classList) ack.classList.add("is-busy")
    const run = () => {
      void acknowledgeUnreadItem(item.id, ack).then((acked) => {
        if (acked === false && mark && mark.classList) mark.classList.remove("is-gone")
        if (acked === false) ack.disabled = false
      })
    }
    const goneMs = focusUnreadGoneMs(mark || row)
    if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") window.setTimeout(run, goneMs)
    else run()
  })
  return ack
}

function focusCardActionsEl(item, mode) {
  const acts = el("span", "focus-actions")
  const link = el("a", "focus-agent-link", t("focus.chat"))
  link.href = `#/focus/${encodeURIComponent(item.id)}/agent`
  link.dataset.focusId = String(item.id)
  acts.append(link)
  if (mode === "delivered") {
    acts.append(focusCardAckEl(item))
    if (typeof item.noticeSeq === "number") acts.append(focusCardJumpEl(item))
  } else if (mode === "done") {
    if (typeof item.noticeSeq === "number") acts.append(focusCardJumpEl(item))
    const open = el("button", "focus-detail-open", t("tools.details"))
    open.type = "button"
    acts.append(open)
  } else {
    const open = el("button", "focus-detail-open", t("tools.details"))
    open.type = "button"
    acts.append(open)
  }
  return acts
}

function focusQueuedBlockedEl(item) {
  const bar = el("div", "focus-blocked-bar")
  const refs = Array.isArray(item.waitingOnFocus) ? item.waitingOnFocus.filter((ref) => ref !== null && typeof ref === "object" && typeof ref.id === "string" && ref.id !== "") : []
  if (refs.length === 0) {
    bar.append(el("span", "focus-blocked-empty", t("focus.starts-when-a-slot-opens")))
    return bar
  }
  bar.append(el("span", "focus-blocked-label", t("focus.by")))
  const shown = refs.slice(0, 2)
  for (let index = 0; index < shown.length; index += 1) {
    const ref = shown[index]
    if (index > 0) bar.append(el("span", "focus-blocked-sep", t("format.listSeparator")))
    const title = typeof ref.title === "string" && ref.title.trim() !== "" ? ref.title.trim() : ref.id
    const name = el("button", "focus-blocked-name", t("format.quoteTitle", [title]))
    name.type = "button"
    name.dataset.blockerId = ref.id
    const stateLabel = (typeof focusStatusLabel === "function" ? focusStatusLabel(ref) : FOCUS_STATE_LABEL[ref.state]) || (typeof ref.state === "string" ? ref.state : "")
    bar.append(name)
    if (stateLabel !== "") bar.append(el("span", "focus-blocked-state", t("format.parentheticalState", [stateLabel])))
  }
  if (refs.length > shown.length) bar.append(el("span", "focus-blocked-more", `+${refs.length - shown.length}`))
  bar.append(el("span", "focus-blocked-tail", t("focus.blocked")))
  return bar
}

function focusCardBandEl(item, prev, mode) {
  const band = el("div", "focus-band")
  const info = item.state === "queued" ? null : focusCardStageInfo(item)
  const terminal = item.state === "done" || item.state === "dropped" || item.state === "failed" || item.state === "stopped" || item.actorState === "stopped"
  if (info !== null) {
    const summary = el("span", "focus-stage-summary")
    const stageName = el("span", "focus-stage-name", info.name)
    summary.append(stageName)
    if (!terminal) {
      const pct = el("b", "focus-stage-pct")
      const current = `${info.percent}%`
      const old = prev !== undefined && prev !== null && typeof prev.percent === "string" ? prev.percent : ""
      const wrapPct = el("span", old !== "" && old !== current ? "focus-percent is-roll" : "focus-percent")
      wrapPct.append(el("span", "focus-percent-value", current))
      if (old !== "" && old !== current) {
        const ghost = el("span", "focus-percent-ghost", old)
        ghost.setAttribute("aria-hidden", "true")
        wrapPct.append(ghost)
      }
      pct.append(wrapPct)
      summary.append(pct)
    }
    band.append(summary)
  }
  const deliveredMode = mode === "delivered" || mode === "done"
  const when = deliveredMode && typeof item.deliveredAt === "string" && item.deliveredAt !== "" ? item.deliveredAt : item.updatedAt
  const at = toDate(when)
  const stamp = el("time", "focus-time", at === null ? "" : timeLabel(at))
  band.append(stamp, focusCardActionsEl(item, mode))
  return band
}

function focusOrphanAnswered(answered, focus) {
  const attached = new Set()
  for (const item of Array.isArray(focus) ? focus : []) {
    if (!item || typeof item !== "object") continue
    for (const question of Array.isArray(item.questions) ? item.questions : []) {
      if (!question || typeof question !== "object") continue
      const qid = question.id === undefined || question.id === null ? "" : String(question.id).trim()
      if (qid !== "") attached.add(qid)
    }
  }
  const rows = Array.isArray(answered) ? answered : []
  return rows.filter((item) => {
    if (!item || typeof item !== "object") return false
    const qid = item.id === undefined || item.id === null ? "" : String(item.id).trim()
    if (qid === "" || attached.has(qid)) return false
    if (item.orphan === true) return true
    const focusId = typeof item.focusId === "string" ? item.focusId.trim() : ""
    return focusId === ""
  })
}

function focusAnsweredRowEl(entry, focusId) {
  const key = `${focusId}:${entry.id}`
  const open = expandedAnswered.has(key)
  const row = el("li", "focus-card-answered-row")
  row.dataset.questionId = entry.id
  const toggle = el("button", "focus-card-answered-toggle")
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", open ? "true" : "false")
  const question = el("span", "focus-card-answered-question")
  paintMarkdownInline(question, oneLine(entry.text))
  const chev = el("span", "focus-card-answered-chev")
  chev.setAttribute("aria-hidden", "true")
  chev.innerHTML = iconMarkup("chevron-down")
  toggle.append(el("span", "focus-card-answered-label", t("focus.answered")), question, chev)
  const detail = el("div", "focus-card-answered-detail")
  detail.hidden = !open
  detail.className = open ? "focus-card-answered-detail is-open" : "focus-card-answered-detail"
  detail.inert = !open
  const clip = el("div", "focus-card-answered-detail-clip")
  const inner = el("div", "focus-card-answered-detail-inner")
  const full = el("div", "focus-card-answered-full focus-md")
  full.textContent = entry.text
  const said = entry.answer === "" ? t("focus.no-answer") : entry.answer
  const answer = el("div", "focus-card-answered-answer")
  answer.textContent = said
  inner.append(full, el("span", "focus-card-answered-answer-label", t("focus.answer")), answer)
  clip.append(inner)
  detail.append(clip)
  let closeTimer = 0
  const settleClose = () => {
    if (toggle.getAttribute("aria-expanded") === "true") return
    if (closeTimer !== 0) { clearTimeout(closeTimer); closeTimer = 0 }
    detail.hidden = true
  }
  detail.addEventListener("transitionend", (event) => {
    if (!event || event.target !== detail) return
    settleClose()
  })
  toggle.addEventListener("click", (event) => {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    const next = toggle.getAttribute("aria-expanded") !== "true"
    if (next) expandedAnswered.add(key)
    else expandedAnswered.delete(key)
    toggle.setAttribute("aria-expanded", next ? "true" : "false")
    detail.className = "focus-card-answered-detail"
    if (next) {
      if (closeTimer !== 0) { clearTimeout(closeTimer); closeTimer = 0 }
      detail.hidden = false
      detail.inert = false
      void detail.offsetHeight
      detail.className = "focus-card-answered-detail is-open"
      return
    }
    detail.inert = true
    const motion = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null
    const style = typeof getComputedStyle === "function" ? getComputedStyle(detail) : null
    const raw = style ? (typeof style.transitionDuration === "string" && style.transitionDuration !== "" ? style.transitionDuration : typeof style.getPropertyValue === "function" ? style.getPropertyValue("transition-duration") : "") : ""
    const parsed = Number.parseFloat(String(raw)) * 1000
    const duration = motion && motion.matches ? 0 : Number.isFinite(parsed) ? parsed : 0
    if (duration <= 0) {
      detail.hidden = true
      return
    }
    if (closeTimer !== 0) clearTimeout(closeTimer)
    closeTimer = setTimeout(() => {
      closeTimer = 0
      if (toggle.getAttribute("aria-expanded") !== "true") detail.hidden = true
    }, duration + 80)
  })
  row.append(toggle, detail)
  return row
}

function focusAnsweredBlockEl(item) {
  const source = item === null || typeof item !== "object" ? null : item
  if (source === null) return null
  const entries = []
  const seen = new Set()
  const read = (idValue, textValue, statusValue, answerValue) => {
    const id = idValue === undefined || idValue === null ? "" : String(idValue).trim()
    const text = typeof textValue === "string" ? textValue.trim() : ""
    const status = typeof statusValue === "string" ? statusValue.trim() : ""
    if (!id || !text || status !== "answered") return null
    const answer = typeof answerValue === "string" ? answerValue.trim() : ""
    return { id, text, answer }
  }
  for (const question of Array.isArray(source.questions) ? source.questions : []) {
    if (!question || typeof question !== "object") continue
    const entry = read(question.id, question.text, question.status, question.answer)
    if (entry === null || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  for (const ref of Array.isArray(source.blockedBy) ? source.blockedBy : []) {
    if (!ref || typeof ref !== "object" || ref.kind !== "user") continue
    const question = ref.question && typeof ref.question === "object" ? ref.question : null
    if (question === null) continue
    const entry = read(ref.id, question.text, question.status, question.answer)
    if (entry === null || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  if (entries.length === 0) return null
  const focusId = typeof source.id === "string" ? source.id : String(source.id ?? "")
  const wrap = el("div", "focus-card-answered")
  const list = el("ul", "focus-card-answered-list")
  for (const entry of entries) list.append(focusAnsweredRowEl(entry, focusId))
  wrap.append(list)
  return wrap
}

function focusCardEl(item, depth, notes, rerender, prev, between) {
  const level = Number.isFinite(depth) && depth > 0 ? Math.trunc(depth) : 1
  const finishedLabel = item.state === "done" ? t("tools.done") : item.state === "dropped" ? t("focus.dropped") : item.state === "failed" ? t("focus.failed") : ""
  const finished = finishedLabel !== ""
  const classes = level > 1 ? "focus-item is-chain-child" : "focus-item"
  const row = el("li", finished ? `${classes} is-finished` : classes)
  row.dataset.id = item.id
  row.dataset.focusId = String(item.id)
  row.dataset.state = item.state
  row.dataset.chainDepth = String(level)
  row.dataset.card = "large"
  row.tabIndex = 0
  if (finished) row.setAttribute("aria-label", t("format.parenthetical", [item.text, finishedLabel]))
  focusCardDecorate(row, item, prev)
  const text = focusCardText(item)
  const head = el("div", "focus-head")
  const name = paintMarkdownInline(el("h2", "focus-title"), text.heading)
  name.tabIndex = 0
  head.append(name)
  row.append(head)
  if (text.summary !== "") {
    const summary = paintMarkdownInline(el("span", "focus-text", text.summary), text.summary)
    summary.tabIndex = 0
    row.append(summary)
  }
  if (item.state === "queued") row.append(focusQueuedBlockedEl(item))
  const stoppedReason = item.state === "stopped" || item.actorState === "stopped" ? (typeof item.reason === "string" && item.reason.trim() !== "" ? item.reason.trim() : typeof item.why === "string" ? item.why.trim() : "") : ""
  if (stoppedReason !== "") row.append(el("div", "focus-why", oneLine(stoppedReason)))
  const extras = typeof notes === "function" ? notes(item, rerender, prev) : []
  for (const node of extras) row.appendChild(node)
  if (typeof between === "function") {
    for (const node of between(item, prev)) row.appendChild(node)
  }
  const answered = typeof focusAnsweredBlockEl === "function" ? focusAnsweredBlockEl(item) : null
  if (answered !== null) row.append(answered)
  row.append(focusCardChipEl(item))
  row.append(focusCardBandEl(item, prev, "card"))
  if (typeof stripFocusTitles === "function") stripFocusTitles(row)
  return row
}

function deliveredBandEl(item, prev) {
  return focusCardBandEl(item, prev, "delivered")
}

function deliveredCardEl(item, notes, rerender, prev) {
  const kind = focusStatusLabel(item)
  const row = el("li", "focus-item focus-unread-row")
  row.dataset.id = item.id
  row.dataset.focusId = String(item.id)
  row.dataset.state = item.state
  row.dataset.card = "large"
  row.tabIndex = 0
  focusCardDecorate(row, item, prev)
  const text = focusCardText(item)
  row.setAttribute("aria-label", t("format.parenthetical", [text.heading, kind]))
  const head = el("div", "focus-head")
  const name = paintMarkdownInline(el("h2", "focus-title"), text.heading)
  name.tabIndex = 0
  head.append(name)
  row.append(head)
  if (text.summary !== "") {
    const summary = paintMarkdownInline(el("span", "focus-text", text.summary), text.summary)
    summary.tabIndex = 0
    row.append(summary)
  }
  const extras = typeof notes === "function" ? notes(item, rerender, prev) : []
  for (const node of extras) row.appendChild(node)
  const answered = typeof focusAnsweredBlockEl === "function" ? focusAnsweredBlockEl(item) : null
  if (answered !== null) row.append(answered)
  row.append(focusCardChipEl(item, kind, item.state === "stopped" ? "muted" : "ok"))
  row.append(deliveredBandEl(item, prev))
  if (typeof stripFocusTitles === "function") stripFocusTitles(row)
  return row
}

function doneBandEl(item, prev) {
  return focusCardBandEl(item, prev, "done")
}

function doneCardEl(item, notes, rerender, prev) {
  const kind = (typeof focusStatusLabel === "function" ? focusStatusLabel(item) : FOCUS_STATE_LABEL[item.state]) || item.state
  const row = el("li", "focus-item focus-done-row")
  row.dataset.id = item.id
  row.dataset.focusId = String(item.id)
  row.dataset.state = item.state
  row.dataset.card = "large"
  row.tabIndex = 0
  focusCardDecorate(row, item, prev)
  const text = focusCardText(item)
  row.setAttribute("aria-label", t("format.parenthetical", [text.heading, kind]))
  const head = el("div", "focus-head")
  const name = paintMarkdownInline(el("h2", "focus-title"), text.heading)
  name.tabIndex = 0
  head.append(name)
  row.append(head)
  if (text.summary !== "") {
    const summary = paintMarkdownInline(el("span", "focus-text", text.summary), text.summary)
    summary.tabIndex = 0
    row.append(summary)
  }
  const extras = typeof notes === "function" ? notes(item, rerender, prev) : []
  for (const node of extras) row.appendChild(node)
  const answered = typeof focusAnsweredBlockEl === "function" ? focusAnsweredBlockEl(item) : null
  if (answered !== null) row.append(answered)
  row.append(focusCardChipEl(item))
  row.append(doneBandEl(item, prev))
  if (typeof stripFocusTitles === "function") stripFocusTitles(row)
  return row
}

function answeredRowEl(item) {
  const row = el("li", "focus-orphan-row")
  row.dataset.id = item.id
  row.dataset.questionId = item.id
  if (item.focusId !== "") row.dataset.focusId = item.focusId
  row.dataset.state = item.status
  row.tabIndex = 0
  row.setAttribute("aria-label", t("focus.0-answered", [oneLine(item.text)]))
  const head = el("div", "focus-orphan-head")
  const ask = el("span", "focus-orphan-question")
  const askText = item.title === "" ? item.text : item.title
  paintMarkdownInline(ask, oneLine(askText))
  const at = toDate(item.at)
  const stamp = el("time", "focus-orphan-time", at === null ? "" : timeLabel(at))
  head.append(ask, stamp)
  const foot = el("div", "focus-orphan-foot")
  const reply = el("span", "focus-orphan-answer")
  const said = item.answer === "" ? t("focus.no-answer") : item.answer
  paintMarkdownInline(reply, oneLine(said))
  const open = el("button", "focus-orphan-open", t("tools.details"))
  open.type = "button"
  foot.append(reply, open)
  row.append(head, foot)
  if (typeof stripFocusTitles === "function") stripFocusTitles(row)
  return row
}

function focusBucketRows(rows, waitingIds, queuedIds, runRoots, reviewRoots) {
  const waitRows = []
  const queuedRows = []
  const runRows = []
  const reviewRows = []
  const restRows = []
  let waitDepth = 0
  let queuedDepth = 0
  for (const entry of rows) {
    const depth = Number(entry.depth) || 1
    if (waitDepth > 0 && depth > waitDepth) {
      waitRows.push(entry)
      continue
    }
    waitDepth = entry.more !== true && waitingIds.has(entry.item.id) ? depth : 0
    if (waitDepth > 0) {
      waitRows.push(entry)
      continue
    }
    if (queuedDepth > 0 && depth > queuedDepth) {
      queuedRows.push(entry)
      continue
    }
    queuedDepth = entry.more !== true && queuedIds.has(entry.item.id) ? depth : 0
    if (queuedDepth > 0) {
      queuedRows.push(entry)
      continue
    }
    if (runRoots.has(entry.root)) runRows.push(entry)
    else if (reviewRoots.has(entry.root)) reviewRows.push(entry)
    else restRows.push(entry)
  }
  return { waitRows, queuedRows, runRows, reviewRows, restRows }
}

export { FOCUS_STATE_LABEL, focusCardText, focusCardStageInfo, focusCardDecorate, focusCardChipEl, focusCardBandEl, focusBucketRows, focusCardJumpEl, focusCardAckEl, focusCardActionsEl, focusOrphanAnswered, focusAnsweredBlockEl, focusCardEl, deliveredCardEl, doneCardEl, answeredRowEl }
