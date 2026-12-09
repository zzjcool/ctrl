import { FOCUS_API } from "./constants.js"
import { state } from "./store.js"
import { request, messageOf } from "./api.js"
import { chipToneOf } from "./chip.js"
import { createOverlay } from "./overlay.js"
import { el, oneLine, isComposingEnter } from "./web-utils.js"
import { refreshFocus } from "./focus.js"

const FOCUS_DRAWER_TARGETS = {
  open: ["doing", "review", "blocked", "dropped"],
  doing: ["review", "blocked", "open", "dropped"],
  blocked: ["doing", "done", "dropped"],
  review: ["done", "open", "blocked"],
  done: ["open"],
  dropped: ["open"],
}

const FOCUS_DRAWER_LABEL = { open: "待做", doing: "在做", blocked: "卡住", review: "待复核", done: "完成", dropped: "放弃" }

const FOCUS_DRAWER_NEED = { open: "accept", doing: "evidence", review: "", blocked: "why", done: "evidence", dropped: "reason" }

const FOCUS_DRAWER_ASK = {
  accept: "什么算做完（accept）",
  evidence: "一条证据（evidence）",
  why: "为什么卡住（why）",
  reason: "为什么放弃（reason）",
}

const FOCUS_DRAWER_ATOM = ["job", "proposal"]

const FOCUS_DRAWER_REOPEN = "重开"
const FOCUS_DRAWER_EMPTY = "先写一句再改"
const FOCUS_DRAWER_TITLE_CHARS = 48
const FOCUS_DRAWER_STAGE_CHARS = 40
const FOCUS_DRAWER_INPUT_ID = "focus-drawer-ask-input"

let drawerId = ""
let drawerPending = null
let drawerOverlay = null

function drawerNodes() {
  const doc = typeof document === "undefined" ? null : document
  const get = (id) => (doc === null ? null : doc.getElementById(id))
  return {
    root: get("focus-drawer"),
    backdrop: get("focus-drawer-backdrop"),
    close: get("focus-drawer-close"),
    title: get("focus-drawer-title"),
    badge: get("focus-drawer-badge"),
    text: get("focus-drawer-text"),
    body: get("focus-drawer-body"),
    note: get("focus-drawer-note"),
  }
}

function focusDrawerOverlay() {
  if (drawerOverlay !== null) return drawerOverlay
  drawerOverlay = createOverlay({
    doc: typeof document === "undefined" ? null : document,
    surface: () => drawerNodes().root,
    scrim: () => drawerNodes().backdrop,
    onClose: () => {
      drawerId = ""
      drawerPending = null
    },
  })
  return drawerOverlay
}

export function isFocusDrawerOpen() {
  return drawerOverlay !== null && drawerOverlay.isOpen()
}

export function closeFocusDrawer() {
  if (drawerOverlay === null) return false
  return drawerOverlay.close()
}

function drawerItem(id) {
  const pool = Array.isArray(state.focus) ? state.focus : []
  return pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === id) || null
}

function drawerNote(text) {
  const note = drawerNodes().note
  if (note === null) return
  note.hidden = text === ""
  note.textContent = text
}

function sectionNode(heading, list) {
  const box = el("section", "focus-drawer-section")
  box.append(el("h3", "focus-drawer-heading", heading), list)
  return box
}

function clip(text, chars) {
  const flat = oneLine(text)
  return flat.length > chars ? `${flat.slice(0, chars - 1)}…` : flat
}

function metaRows(item, stageText) {
  const rows = [
    ["状态", `${item.state} · ${FOCUS_DRAWER_LABEL[item.state] || item.state}`],
    ["来源", typeof item.source === "string" ? item.source : ""],
    ["目录", typeof item.repo === "string" ? item.repo : ""],
    ["验收", typeof item.accept === "string" ? item.accept : ""],
    ["卡在", typeof item.why === "string" ? item.why : ""],
    ["放弃原因", typeof item.reason === "string" ? item.reason : ""],
    ["阶段", stageText],
    ["检查点", typeof item.checkpoint === "string" ? item.checkpoint : ""],
    ["更新", typeof item.updatedAt === "string" ? item.updatedAt : ""],
  ]
  return rows.filter(([, value]) => typeof value === "string" && value !== "")
}

function stageLine(item) {
  const plan = Array.isArray(item.plan) ? item.plan : []
  if (plan.length === 0) return ""
  const at = plan.findIndex((stage) => stage !== null && typeof stage === "object" && stage.id === item.stage)
  if (at < 0) return `计划 ${plan.length} 步`
  const stage = plan[at]
  const name = typeof stage.title === "string" ? clip(stage.title, FOCUS_DRAWER_STAGE_CHARS) : ""
  return `${at + 1}/${plan.length} ${name}`
}

function paintMeta(item) {
  const box = el("dl", "focus-drawer-meta")
  for (const [key, value] of metaRows(item, stageLine(item))) {
    box.append(el("dt", "focus-drawer-key", key), el("dd", "focus-drawer-value", value))
  }
  return box.childElementCount === 0 ? null : box
}

function paintPlan(item) {
  const plan = Array.isArray(item.plan) ? item.plan : []
  if (plan.length === 0) return null
  const at = plan.findIndex((stage) => stage !== null && typeof stage === "object" && stage.id === item.stage)
  const list = el("ol", "focus-drawer-plan")
  plan.forEach((stage, index) => {
    const name = stage !== null && typeof stage === "object" && typeof stage.title === "string" ? stage.title : ""
    const row = el("li", index === at ? "focus-drawer-stage is-now" : "focus-drawer-stage", name)
    row.dataset.stage = stage !== null && typeof stage === "object" && stage.id !== undefined ? String(stage.id) : ""
    if (index === at) row.dataset.now = "1"
    list.append(row)
  })
  return sectionNode("计划", list)
}

function evidenceRow(entry) {
  if (typeof entry === "string") return el("li", "focus-drawer-evidence", entry)
  if (entry === null || typeof entry !== "object") return null
  const kind = FOCUS_DRAWER_ATOM.includes(entry.kind) ? entry.kind : ""
  const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
  if (kind === "" || id === "") return null
  if (kind === "job") {
    const row = el("li", "focus-drawer-evidence")
    const open = el("button", "focus-drawer-evidence-open is-mono", `job ${id}`)
    open.type = "button"
    open.dataset.jobId = id
    row.append(open)
    return row
  }
  return el("li", "focus-drawer-evidence", `proposal ${id}`)
}

function paintEvidence(item) {
  const list = el("ul", "focus-drawer-list")
  for (const entry of Array.isArray(item.evidence) ? item.evidence : []) {
    const row = evidenceRow(entry)
    if (row !== null) list.append(row)
  }
  return list.childElementCount === 0 ? null : sectionNode("证据", list)
}

function paintBlocked(item) {
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  const list = el("ul", "focus-drawer-list")
  for (const ref of refs) {
    if (ref === null || typeof ref !== "object") continue
    const met = ref.met === true ? "已满足" : "没满足"
    const question = ref.question !== null && typeof ref.question === "object" && typeof ref.question.text === "string" ? ` · 问：${ref.question.text}` : ""
    list.append(el("li", "focus-drawer-blocked", `${ref.kind} ${ref.id} · ${met}${question}`))
  }
  const ready = item.ready === false ? "还没解开" : "可以派单"
  list.append(el("li", "focus-drawer-blocked", `调度：${ready}`))
  return sectionNode("在等", list)
}

function paintChildren(item) {
  const kids = Array.isArray(item.children) ? item.children : []
  if (kids.length === 0) return null
  const pool = Array.isArray(state.focus) ? state.focus : []
  const list = el("ul", "focus-drawer-list")
  for (const id of kids) {
    const kid = pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    const state = kid === undefined ? "不在这一页" : kid.state
    const text = kid === undefined ? "" : ` · ${clip(kid.text, FOCUS_DRAWER_TITLE_CHARS)}`
    const row = el("li", "focus-drawer-child", `${id} · ${state}${text}`)
    row.dataset.id = String(id)
    list.append(row)
  }
  return sectionNode("子项", list)
}

function paintJobs(item) {
  const jobs = Array.isArray(item.jobs) ? item.jobs : []
  if (jobs.length === 0) return null
  const list = el("ul", "focus-drawer-list")
  for (const job of jobs) {
    if (job === null || typeof job !== "object") continue
    const row = el("li", "focus-drawer-job")
    const open = el("button", "focus-drawer-job-open", `${job.state} · ${clip(job.task, FOCUS_DRAWER_TITLE_CHARS)}`)
    open.type = "button"
    open.dataset.jobId = String(job.id)
    open.title = String(job.task)
    row.append(open)
    list.append(row)
  }
  return sectionNode("在跑的 job", list)
}

function needField(item, target) {
  const field = FOCUS_DRAWER_NEED[target] || ""
  if (field === "") return ""
  if (field === "evidence") return (Array.isArray(item.evidence) ? item.evidence : []).length > 0 ? "" : field
  return typeof item[field] === "string" && item[field] !== "" ? "" : field
}

function moveLabel(item, target) {
  if (target === "open" && (item.state === "done" || item.state === "dropped")) return FOCUS_DRAWER_REOPEN
  return FOCUS_DRAWER_LABEL[target] || target
}

function moveButton(item, target) {
  const button = el("button", "focus-drawer-move", moveLabel(item, target))
  button.type = "button"
  button.dataset.state = target
  button.addEventListener("click", () => startMove(target))
  return button
}

function askNode(field, target) {
  const box = el("div", "focus-drawer-ask")
  const label = el("label", "focus-drawer-ask-label", FOCUS_DRAWER_ASK[field] || field)
  label.htmlFor = FOCUS_DRAWER_INPUT_ID
  const input = el("input", "focus-drawer-ask-input")
  input.id = FOCUS_DRAWER_INPUT_ID
  input.type = "text"
  input.dataset.state = target
  const send = el("button", "focus-drawer-ask-send", "确认")
  send.type = "button"
  send.addEventListener("click", () => void confirmMove(input, target, field))
  input.addEventListener("keydown", (event) => {
    if (event === null || event.key !== "Enter" || isComposingEnter(event)) return
    event.preventDefault()
    void confirmMove(input, target, field)
  })
  box.append(label, input, send)
  return box
}

function paintMoves(item) {
  const box = el("div", "focus-drawer-moves")
  const targets = FOCUS_DRAWER_TARGETS[item.state] || []
  for (const target of targets) box.append(moveButton(item, target))
  if (drawerPending === null) return box
  box.append(askNode(drawerPending.field, drawerPending.target))
  return box
}

function paintDrawer() {
  const item = drawerItem(drawerId)
  const nodes = drawerNodes()
  if (item === null) {
    closeFocusDrawer()
    return
  }
  if (nodes.title !== null) nodes.title.textContent = item.id
  if (nodes.badge !== null) {
    nodes.badge.textContent = FOCUS_DRAWER_LABEL[item.state] || item.state
    nodes.badge.dataset.state = item.state
    nodes.badge.dataset.chip = chipToneOf(item.state)
  }
  if (nodes.text !== null) nodes.text.textContent = item.text
  if (nodes.body !== null) nodes.body.replaceChildren(...[paintMeta(item), paintPlan(item), paintEvidence(item), paintBlocked(item), paintChildren(item), paintJobs(item), paintMoves(item)].filter((node) => node !== null))
  drawerNote("")
}

function startMove(target) {
  const item = drawerItem(drawerId)
  if (item === null) return
  const field = needField(item, target)
  if (field === "") {
    void sendMove(target, "", "")
    return
  }
  drawerPending = { target, field }
  paintDrawer()
  const input = typeof document === "undefined" ? null : document.getElementById(FOCUS_DRAWER_INPUT_ID)
  if (input !== null && typeof input.focus === "function") input.focus()
}

async function confirmMove(input, target, field) {
  const text = input === null ? "" : String(input.value || "").trim()
  if (text === "") {
    drawerNote(FOCUS_DRAWER_EMPTY)
    return
  }
  await sendMove(target, field, text)
}

function moveBody(id, target, field, text) {
  const body = { id, state: target }
  if (field === "evidence") body.evidence = [text]
  else if (field !== "") body[field] = text
  return body
}

async function sendMove(target, field, text) {
  const id = drawerId
  const item = drawerItem(id)
  if (item === null) return
  drawerNote("")
  try {
    await request(FOCUS_API, { method: "POST", body: moveBody(id, target, field, text) })
  } catch (error) {
    if (drawerId !== id) return
    drawerNote(`没存上：${messageOf(error)}`)
    return
  }
  if (drawerId !== id) return
  drawerPending = null
  item.state = target
  item.updatedAt = new Date().toISOString()
  paintDrawer()
  void refreshFocus()
}

export function openFocusDrawer(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return
  if (drawerItem(wanted) === null) return
  drawerId = wanted
  drawerPending = null
  const nodes = drawerNodes()
  if (nodes.root === null) return
  paintDrawer()
  focusDrawerOverlay().open()
}

for (const [name, handler] of [
  ["focus-drawer-close", closeFocusDrawer],
  ["focus-drawer-backdrop", closeFocusDrawer],
]) {
  const node = typeof document === "undefined" ? null : document.getElementById(name)
  if (node) node.addEventListener("click", handler)
}
