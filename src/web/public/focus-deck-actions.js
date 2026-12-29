import { t, onLocaleChange } from "./i18n.js"
import { FOCUS_API } from "./constants.js"
import { request, messageOf } from "./api.js"
import { el, isComposingEnter } from "./web-utils.js"
import { sectionNode } from "./focus-detail-info.js"

let ASK_LABEL = { reason: t("focus.why-drop-reason"), evidence: t("focus.one-piece-of-evidence-evidence") }
onLocaleChange(() => { ASK_LABEL = { reason: t("focus.why-drop-reason"), evidence: t("focus.one-piece-of-evidence-evidence") } })

let pending = null

export function resetDeckActions() {
  pending = null
}

export function actorPending() {
  return pending
}

export function clearActorPending() {
  pending = null
}

export function isActorDetail(data) {
  if (data === null || typeof data !== "object") return false
  if (typeof data.actorState === "string" && data.actorState !== "") return true
  if (typeof data.actorStatus === "string" && data.actorStatus !== "") return true
  return data.source === "focus_actor"
}

function terminalState(data) {
  return data.state === "done" || data.state === "dropped" || data.state === "failed" || data.state === "stopped" || data.actorState === "stopped"
}

export function actorActionList(data, options) {
  const opts = options !== null && typeof options === "object" ? options : {}
  const state = data.state
  if (state === "stopped" || data.actorState === "stopped") return [{ action: "reopen", label: t("focus.reopen") }]
  if (state === "blocked") return [
    ...(opts.hasOpenQuestion === true ? [{ action: "answer", label: t("focus.answer-2") }] : []),
    { action: "abort", label: t("focus.stop") },
    { action: "drop", label: t("focus.drop"), field: "reason" },
  ]
  if (state === "doing" || state === "waiting" || state === "review") return [
    { action: "complete", label: t("focus.mark-complete") },
    { action: "abort", label: t("focus.stop") },
    { action: "drop", label: t("focus.drop"), field: "reason" },
  ]
  if (state === "queued") return [{ action: "drop", label: t("focus.drop"), field: "reason" }]
  if (state === "done" || state === "dropped") return [{ action: "reopen", label: t("focus.reopen") }]
  return []
}

export function actorPrimary(data, options) {
  const opts = options !== null && typeof options === "object" ? options : {}
  const run = (action) => {
    if (typeof opts.onAction === "function") opts.onAction(action, opts.actionText || "")
  }
  if (data.unread === true && terminalState(data)) {
    return { label: t("focus.mark-as-read"), action: "ack", run: () => { if (typeof opts.onAck === "function") opts.onAck() } }
  }
  if (data.state === "stopped" || data.actorState === "stopped") return { label: t("focus.reopen"), action: "reopen", run: () => run("reopen") }
  if (data.state === "blocked" && opts.hasOpenQuestion === true) {
    return { label: t("focus.answer-2"), action: "answer", run: () => { if (typeof opts.onAnswer === "function") opts.onAnswer() } }
  }
  if (data.state === "done" || data.state === "dropped") return { label: t("focus.reopen"), action: "reopen", run: () => run("reopen") }
  if (data.state === "doing" || data.state === "waiting" || data.state === "review") return { label: t("focus.mark-complete"), action: "complete", run: () => run("complete") }
  if (data.state === "blocked") {
    return {
      label: t("focus.drop"),
      action: "drop",
      run: () => {
        pending = { action: "drop", field: "reason" }
        if (typeof opts.rerender === "function") opts.rerender()
      },
    }
  }
  return null
}

export function legacyPrimary(data, item, targets, options) {
  const opts = options !== null && typeof options === "object" ? options : {}
  if (data.unread === true && terminalState(data)) {
    return { label: t("focus.mark-as-read"), action: "ack", run: () => { if (typeof opts.onAck === "function") opts.onAck() } }
  }
  if (item.state === "blocked" && item.actorState !== "stopped" && opts.hasOpenQuestion === true) {
    return { label: t("focus.answer-2"), action: "answer", run: () => { if (typeof opts.onAnswer === "function") opts.onAnswer() } }
  }
  const target = Array.isArray(targets) ? targets[0] : ""
  if (!target) return null
  const label = typeof opts.labelOf === "function" ? opts.labelOf(item, target) : target
  return { label, action: `move-${target}`, run: () => { if (typeof opts.onMove === "function") opts.onMove(target) } }
}

export async function sendActorAction(id, action, text) {
  const value = typeof text === "string" ? text.trim() : ""
  let body = {}
  if (action === "drop") body = { reason: value }
  else if (action === "complete" && value !== "") body = { summary: value }
  else if (action === "reopen" && value !== "") body = { note: value }
  try {
    const reply = await request(`${FOCUS_API}/${encodeURIComponent(id)}/${action}`, { method: "POST", body })
    return { ok: true, item: reply && typeof reply === "object" && reply.item && typeof reply.item === "object" ? reply.item : null }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

function askForm(action, field, options) {
  const box = el("div", "focus-detail-ask")
  const label = el("label", "focus-detail-ask-label", ASK_LABEL[field] || field)
  label.htmlFor = "focus-detail-ask-input"
  const input = el("input", "focus-detail-ask-input")
  input.id = "focus-detail-ask-input"
  input.type = "text"
  input.dataset.actorAction = action
  const send = el("button", "c-btn is-secondary focus-detail-ask-send", t("focus.confirm"))
  send.type = "button"
  send.dataset.actorAction = action
  const submit = () => {
    if (typeof options.onAction === "function") options.onAction(action, input.value)
  }
  send.addEventListener("click", submit)
  input.addEventListener("keydown", (event) => {
    if (event === null || event.key !== "Enter" || isComposingEnter(event)) return
    event.preventDefault()
    submit()
  })
  box.append(label, input, send)
  return box
}

export function buildActorControls(data, options) {
  const opts = options !== null && typeof options === "object" ? options : {}
  const box = el("div", "focus-deck-actions")
  for (const item of actorActionList(data, opts)) {
    if (item.action === "answer") {
      if (opts.hasOpenQuestion !== true) continue
      const answer = el("button", "c-btn is-quiet focus-deck-act", item.label)
      answer.type = "button"
      answer.dataset.actorAction = "answer"
      answer.addEventListener("click", () => { if (typeof opts.onAnswer === "function") opts.onAnswer() })
      box.append(answer)
      continue
    }
    const tone = item.action === "drop" ? "c-btn is-danger focus-deck-act" : item.action === "abort" ? "c-btn is-quiet focus-deck-act" : "c-btn is-secondary focus-deck-act"
    const button = el("button", tone, item.label)
    button.type = "button"
    button.dataset.actorAction = item.action
    button.addEventListener("click", () => {
      if (item.field) {
        pending = { action: item.action, field: item.field }
        if (typeof opts.rerender === "function") opts.rerender()
        return
      }
      if (typeof opts.onAction === "function") opts.onAction(item.action, "")
    })
    box.append(button)
  }
  if (pending !== null) box.append(askForm(pending.action, pending.field, opts))
  return box.childElementCount === 0 ? null : box
}

export function actorControlsSection(data, options) {
  const box = buildActorControls(data, options)
  if (box === null) return null
  return sectionNode(t("focus.actions"), box)
}
