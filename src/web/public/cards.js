import { el, oneLine } from "./web-utils.js"
import { state } from "./store.js"
import { iconMarkup } from "./icons.js"
import { chipToneOf, createChip } from "./chip.js"
import { createDisclosure } from "./disclosure.js"
import { toDate, formatDuration } from "./time-format.js"
import { imageName, mediaUrl } from "./images.js"
import { previewParse } from "./markdown.js"
import { previewPaint, openPreview } from "./preview.js"

let invalidatePillAnchor = () => {}
let badgeText = () => ""
let scheduleJobRefresh = () => {}

const ARG_PRIORITY = ["cmd", "command", "path", "query", "task", "pattern", "text", "id", "url", "name"]

const PREVIEW_TOOL = "preview"

const IMAGE_TOOL = "view_image"

const IMAGE_REQUEST = "/api/v1/image?path="

const IMAGE_SUFFIX = /\.(png|jpe?g|webp)$/i

const PREVIEW_RECEIPT = /\/api\/preview\?path=([A-Za-z0-9%._~-]+)/

const PREVIEW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

function rankKey(key) {
  const index = ARG_PRIORITY.indexOf(key)
  return index === -1 ? ARG_PRIORITY.length : index
}

function valueText(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function argsLine(args) {
  if (args === null || args === undefined) return ""
  if (typeof args !== "object") return oneLine(valueText(args)).slice(0, 300)
  const keys = Object.keys(args)
  if (!keys.length) return ""
  const ordered = keys.slice().sort((a, b) => rankKey(a) - rankKey(b) || a.localeCompare(b))
  const parts = []
  for (const key of ordered.slice(0, 5)) {
    parts.push(`${key}: ${oneLine(valueText(args[key])).slice(0, 220)}`)
  }
  if (ordered.length > 5) parts.push(`+${ordered.length - 5}`)
  return parts.join("  ·  ")
}

const ARG_PAIRS = 3

function argPairs(args) {
  if (args === null || args === undefined) return []
  if (typeof args !== "object") return [["", oneLine(valueText(args)).slice(0, 220)]]
  const keys = Object.keys(args)
  const ordered = keys.slice().sort((a, b) => rankKey(a) - rankKey(b) || a.localeCompare(b))
  const pairs = ordered.slice(0, ARG_PAIRS).map((key) => [key, oneLine(valueText(args[key])).slice(0, 220)])
  if (ordered.length > ARG_PAIRS) pairs.push(["", `+${ordered.length - ARG_PAIRS}`])
  return pairs
}

function fullValueText(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function fullArgPairs(args) {
  if (args === null || args === undefined) return []
  if (typeof args !== "object") return [["", valueText(args)]]
  const keys = Object.keys(args)
  const ordered = keys.slice().sort((a, b) => rankKey(a) - rankKey(b) || a.localeCompare(b))
  return ordered.map((key) => [key, fullValueText(args[key])])
}

function argTextLong(args) {
  if (args === null || args === undefined) return false
  if (typeof args !== "object") {
    const text = valueText(args)
    return text.length > 220 || /[\r\n]/.test(text)
  }
  const keys = Object.keys(args)
  if (keys.length > ARG_PAIRS) return true
  for (const key of keys) {
    const value = args[key]
    if (value !== null && typeof value === "object") return true
    const text = valueText(value)
    if (text.length > 220 || /[\r\n]/.test(text)) return true
  }
  return false
}

function fillArgs(host, args, line) {
  const pairs = []
  for (const [key, value] of argPairs(args)) {
    const pair = el("span", "tool-arg")
    pair.append(el("span", "tool-arg-key", key), el("span", "tool-arg-val", value))
    pairs.push(pair)
  }
  host.title = line
  host.replaceChildren(...pairs)
}

function fillFullArgs(host, args) {
  const pairs = []
  for (const [key, value] of fullArgPairs(args)) {
    const pair = el("span", "tool-arg-full")
    pair.append(el("span", "tool-arg-full-key", key), el("span", "tool-arg-full-val", value))
    pairs.push(pair)
  }
  host.replaceChildren(...pairs)
}

function measureArgs(card) {
  if (!card || !card.argsEl || card.argsExpanded) return
  if (card.argsWrap && card.argsWrap.hidden) return
  const scroll = Number(card.argsEl.scrollHeight) || 0
  const client = Number(card.argsEl.clientHeight) || 0
  const overflow = client > 0 && scroll > client + 1
  const show = card.argsNeedsToggle === true || overflow
  if (card.argsToggle) card.argsToggle.hidden = !show
}

function scheduleArgsMeasure(card) {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
  window.requestAnimationFrame(() => measureArgs(card))
}

function createArgsNodes() {
  const argsWrap = el("div", "tool-args-wrap disclosure")
  argsWrap.hidden = true
  const argsCollapse = el("div", "tool-args-collapse")
  const argsClip = el("div", "disclosure-clip")
  const argsEl = el("div", "tool-args")
  argsEl.hidden = true
  argsClip.append(argsEl)
  argsCollapse.append(argsClip)
  const argsToggle = el("button", "tool-args-toggle", "展开全部参数")
  argsToggle.type = "button"
  argsToggle.hidden = true
  const argsTrack = el("div", "disclosure-track")
  const argsTrackClip = el("div", "disclosure-clip")
  const argsFull = el("div", "tool-args-full")
  argsTrackClip.append(argsFull)
  argsTrack.append(argsTrackClip)
  argsWrap.append(argsCollapse, argsToggle, argsTrack)
  return { argsWrap, argsEl, argsToggle, argsTrack, argsFull }
}

function createOutputNodes(extra) {
  const details = el("div", "tool-out disclosure")
  const summary = el("button", "disclosure-label disclosure-head")
  summary.type = "button"
  summary.innerHTML = iconMarkup("chevron-down", "disclosure-mark")
  summary.append("输出")
  if (extra) summary.append(extra)
  const track = el("div", "disclosure-track")
  const clip = el("div", "disclosure-clip")
  const pre = el("pre", "tool-pre disclosure-body disclosure-cap-tool", "")
  clip.append(pre)
  track.append(clip)
  details.append(summary, track)
  return { details, summary, track, pre }
}

function createCard(name) {
  const root = el("div", "tool")
  root.dataset.state = "running"

  const head = el("div", "tool-head")
  const markEl = el("span", "tool-mark")
  markEl.innerHTML = iconMarkup("pulse")
  const nameEl = el("span", "tool-name", String(name || "tool"))
  const summaryEl = el("span", "tool-summary")
  head.append(markEl, nameEl, summaryEl)
  const durEl = el("span", "tool-dur", "")
  const stateEl = createChip({ label: "…", state: "running", className: "tool-state" })
  head.append(durEl, stateEl)

  const args = createArgsNodes()
  const output = createOutputNodes(null)
  const outLine = el("span", "tool-out-line", "")
  output.summary.append(outLine)
  const card = {
    kind: "tool",
    root,
    markEl,
    summaryEl,
    outLine,
    nameEl,
    durEl,
    stateEl,
    argsEl: args.argsEl,
    argsWrap: args.argsWrap,
    argsToggle: args.argsToggle,
    argsFull: args.argsFull,
    argsDisclosure: null,
    argsExpanded: false,
    argsNeedsToggle: false,
    details: output.details,
    summary: output.summary,
    outputDisclosure: null,
    pre: output.pre,
    previewHost: null,
    imageHost: null,
    imagePath: "",
    callTs: null,
    resultTs: null,
  }
  card.argsDisclosure = createDisclosure({
    mode: "track",
    nodes: { root: args.argsWrap, head: args.argsToggle, content: args.argsTrack, body: args.argsFull },
    labelOf: (open) => (open ? "收起参数" : "展开全部参数"),
    onToggle: (open) => {
      card.argsExpanded = open
      invalidatePillAnchor()
      if (!open) scheduleArgsMeasure(card)
    },
  })
  card.outputDisclosure = createDisclosure({
    mode: "track",
    nodes: { root: output.details, head: output.summary, content: output.track, body: output.pre },
    onToggle: (open) => {
      if (open) card.root.dataset.detailOpen = "true"
      else delete card.root.dataset.detailOpen
      invalidatePillAnchor()
    },
  })
  root.append(head, args.argsWrap, output.details)
  cardOf.set(root, card)
  return card
}

const cardOf = new WeakMap()

function setToolOutputOpen(root, open) {
  const card = cardOf.get(root)
  if (!card || !card.outputDisclosure) return false
  card.outputDisclosure.setOpen(open === true)
  return true
}

const JOB_ID_RE = /\b\d{8}T\d{6}Z-[a-z0-9]{4,12}\b/i

function appendTextWithJobLinks(parent, text) {
  const pattern = new RegExp(JOB_ID_RE.source, "gi")
  let last = 0
  let match = pattern.exec(text)
  while (match !== null) {
    if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)))
    const id = match[0]
    const span = el("button", "job-id is-link", id)
    span.type = "button"
    span.dataset.jobId = id
    span.title = "查看这个 job"
    parent.appendChild(span)
    last = match.index + id.length
    match = pattern.exec(text)
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
}

function jobIdOf(data) {
  for (const candidate of [data?.id, data?.jobId, data?.job_id, data?.job]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  const text = String((data && data.output) ?? "")
  const hit = JOB_ID_RE.exec(text)
  if (hit) return hit[0]
  const loose = /\bjob[:\s#]+([A-Za-z0-9][A-Za-z0-9._-]{3,})/i.exec(text)
  return loose ? loose[1] : ""
}

function createJobCard(name) {
  const root = el("div", "tool job")
  root.dataset.state = "running"

  const head = el("div", "tool-head job-head")
  const nameEl = el("span", "tool-name", String(name || "delegate"))
  const badge = el("span", "job-badge")
  badge.append(el("span", "job-dot", ""), el("span", "job-badge-text", "running"))
  const badgeState = badge.lastElementChild
  const idEl = el("button", "job-id", "")
  idEl.type = "button"
  const durEl = el("span", "tool-dur", "")
  head.append(nameEl, badge, idEl, durEl)

  const body = el("div", "job-body")
  const taskEl = el("p", "job-task", "")
  const toggle = el("button", "job-toggle", "展开全文")
  toggle.type = "button"
  toggle.hidden = true
  toggle.style.visibility = "hidden"
  const metaEl = el("div", "job-meta", "")
  body.append(taskEl, toggle, metaEl)

  const truncatedEl = el("span", "job-truncated", "· 已截断")
  truncatedEl.title = "只显示了输出的末尾，完整内容请查看 job 日志"
  truncatedEl.hidden = true
  const output = createOutputNodes(truncatedEl)
  const { details, summary, track, pre } = output
  root.append(head, body, details)

  const card = {
    kind: "job",
    root,
    nameEl,
    durEl,
    badgeState,
    idEl,
    taskEl,
    toggle,
    metaEl,
    details,
    summary,
    outputDisclosure: null,
    truncatedEl,
    pre,
    jobId: "",
    callTs: null,
    resultTs: null,
    taskOverflows: false,
  }
  card.outputDisclosure = createDisclosure({
    mode: "track",
    nodes: { root: details, head: summary, content: track, body: pre },
    onToggle: () => invalidatePillAnchor(),
  })
  cardOf.set(root, card)
  state.jobCards.push(card)
  return card
}

function registerJob(card, id) {
  if (!id) return
  card.jobId = id
  card.idEl.textContent = id
  card.idEl.title = id
  card.idEl.dataset.jobId = id
  card.idEl.classList.add("is-link")
  const cards = state.jobs.get(id)
  if (!cards) state.jobs.set(id, [card])
  else if (!cards.includes(card)) cards.push(card)
}

function measureJobTask(card) {
  if (card.taskEl.isConnected && card.root.dataset.open !== "true") {
    card.taskOverflows = card.taskEl.scrollHeight > card.taskEl.clientHeight + 1
  }
  card.toggle.hidden = !card.taskEl.textContent
  card.toggle.style.visibility = card.taskOverflows ? "" : "hidden"
}

function measureJobTasks() {
  for (const card of state.jobCards) measureJobTask(card)
}

let measureFrame = 0

function scheduleTaskMeasure() {
  if (measureFrame) return
  measureFrame = window.requestAnimationFrame(() => {
    measureFrame = 0
    measureJobTasks()
  })
}

function setJobTask(card, text) {
  card.taskEl.textContent = String(text ?? "")
  measureJobTask(card)
  invalidatePillAnchor()
}

function toggleJobTask(card, force) {
  const open = typeof force === "boolean" ? force : card.root.dataset.open !== "true"
  card.root.dataset.open = open ? "true" : "false"
  card.toggle.textContent = open ? "收起" : "展开全文"
  measureJobTask(card)
  invalidatePillAnchor()
}

function outputIsTruncated(output) {
  return typeof output === "string" && output.trimStart().startsWith("…")
}

function applyJobToCard(card, job) {
  const jobState = job.state || "unknown"
  card.root.dataset.state = jobState
  card.badgeState.textContent = badgeText(jobState, job.code)
  if (job.elapsedMs !== null) card.durEl.textContent = formatDuration(job.elapsedMs)
  if (job.task && !card.taskEl.textContent) setJobTask(card, job.task)
  if (card.truncatedEl) card.truncatedEl.hidden = !outputIsTruncated(job.output)
  if (typeof job.output === "string" && job.output.trim()) {
    card.pre.textContent = job.output.trim()
    card.pre.classList.remove("is-empty")
  }
  invalidatePillAnchor()
}

function fillJobCall(card, data, ts) {
  const args = data && data.args && typeof data.args === "object" ? data.args : null
  if (args && typeof args.task === "string" && args.task.trim()) setJobTask(card, args.task)
  const meta = []
  for (const key of ["cwd", "model", "thinking"]) {
    const value = args ? args[key] : null
    if (value === null || value === undefined || value === "") continue
    meta.push(`${key}: ${oneLine(valueText(value)).slice(0, 160)}`)
  }
  if (meta.length) card.metaEl.textContent = meta.join("  ·  ")
  registerJob(card, jobIdOf(data))
  const callDate = toDate(ts)
  if (callDate) card.callTs = callDate.getTime()
}

function finishJobCall(card, data, ts) {
  registerJob(card, jobIdOf(data))

  const end = toDate(ts)
  if (end) card.resultTs = end.getTime()
  if (card.callTs !== null && card.resultTs !== null) {
    card.durEl.textContent = formatDuration(card.resultTs - card.callTs)
  }

  const output = String((data && data.output) ?? "").replace(/\s+$/, "")
  card.pre.textContent = output.trim() ? output : "（无输出）"
  card.pre.classList.toggle("is-empty", !output.trim())

  if (!card.jobId) {
    const ok = !data || data.ok !== false
    if (!ok) {
      card.root.dataset.state = "failed"
      card.badgeState.textContent = "failed"
    }
  }
  scheduleJobRefresh()
}

function createCardFor(name) {
  return String(name || "") === "delegate" ? createJobCard(name) : createCard(name)
}

function callInto(card, data, ts) {
  if (card.kind === "job") fillJobCall(card, data, ts)
  else fillCall(card, data, ts)
}

function resultInto(card, data, ts) {
  if (card.kind === "job") finishJobCall(card, data, ts)
  else finishCard(card, data, ts)
}

function updateDuration(card) {
  if (card.callTs === null || card.resultTs === null) return
  card.durEl.textContent = formatDuration(card.resultTs - card.callTs)
}

function fillCall(card, data, ts) {
  if (data && typeof data.name === "string" && data.name) card.nameEl.textContent = data.name
  const args = data ? data.args : null
  if (String(card.nameEl.textContent ?? "") === IMAGE_TOOL && args && typeof args.path === "string") {
    card.imagePath = args.path
  }
  const line = argsLine(args)
  if (card.summaryEl) {
    card.summaryEl.textContent = line
    card.summaryEl.title = line
  }
  if (line) {
    fillArgs(card.argsEl, args, line)
    card.argsEl.hidden = false
    if (card.argsFull) fillFullArgs(card.argsFull, args)
    if (card.argsWrap) card.argsWrap.hidden = false
    if (card.argsToggle) {
      card.argsNeedsToggle = argTextLong(args)
      card.argsToggle.hidden = !card.argsNeedsToggle
    }
    scheduleArgsMeasure(card)
  }
  const callDate = toDate(ts)
  if (callDate) card.callTs = callDate.getTime()
  updateDuration(card)
}

function finishCard(card, data, ts) {
  const ok = !data || data.ok !== false
  card.root.dataset.state = ok ? "ok" : "fail"
  card.stateEl.textContent = ok ? "ok" : "fail"
  card.stateEl.dataset.chip = chipToneOf(ok ? "ok" : "fail")

  const end = toDate(ts)
  if (end) {
    card.resultTs = end.getTime()
    updateDuration(card)
  }

  const output = String((data && data.output) ?? "").replace(/\s+$/, "")
  card.pre.textContent = output.trim() ? output : "（无输出）"
  card.pre.classList.toggle("is-empty", !output.trim())
  if (card.markEl) card.markEl.innerHTML = iconMarkup(ok ? "check" : "x")
  if (card.outLine) {
    const summary = output.trim() ? oneLine(output).slice(0, 300) : "（无输出）"
    card.outLine.textContent = summary
    card.outLine.title = summary
  }

  previewToolPaint(card, data)
  imageToolPaint(card, data)
}

function previewToolSrc(data) {
  if (!data || typeof data !== "object") return ""
  if (data.ok === false) return ""
  const hit = PREVIEW_RECEIPT.exec(String(data.output ?? ""))
  if (hit === null) return ""
  let name = ""
  try {
    name = decodeURIComponent(hit[1])
  } catch {
    return ""
  }
  if (!PREVIEW_NAME.test(name)) return ""
  const source = `/${name}`
  return previewParse(source).ok ? source : ""
}

function previewToolPaint(card, data) {
  if (!card || card.kind !== "tool") return null
  if (String(card.nameEl.textContent ?? "") !== PREVIEW_TOOL) return null
  const source = previewToolSrc(data)
  if (source === "") return null
  const previous = card.previewHost
  if (previous) {
    if (previous.getAttribute("data-preview-src") === source) return null
    previous.remove()
    card.previewHost = null
  }
  const host = el("div", "tool-preview")
  host.setAttribute("data-preview-src", source)
  if (previewPaint(host) === null) return null
  card.root.classList.add("has-media")
  card.root.insertBefore(host, card.details)
  card.previewHost = host
  return host
}

function imageToolReceipt(output) {
  const hit = /^attached (.+?) — you will see it/.exec(String(output ?? ""))
  return hit === null ? "" : hit[1].trim()
}

function imageToolPath(card, data) {
  const fromArgs = String(card.imagePath ?? "").trim()
  const file = fromArgs !== "" ? fromArgs : imageToolReceipt(data && data.output)
  if (file === "" || file.length > 1024) return ""
  if (!file.startsWith("/")) return ""
  if (/[\r\n\0]/.test(file)) return ""
  return IMAGE_SUFFIX.test(file) ? file : ""
}

function imageToolSrc(file) {
  return `${IMAGE_REQUEST}${encodeURIComponent(file)}`
}

function imageToolBroken(host) {
  if (!host || host.getAttribute("data-image-failed") === "1") return null
  host.setAttribute("data-image-failed", "1")
  const note = el("p", "tool-image-failed", "图片加载失败：服务端拒绝或文件已不可读")
  const caption = host.querySelector(".tool-image-name")
  host.replaceChildren(note, ...(caption ? [caption] : []))
  invalidatePillAnchor()
  return note
}

function imageToolPaint(card, data) {
  if (!card || card.kind !== "tool") return null
  if (String(card.nameEl.textContent ?? "") !== IMAGE_TOOL) return null
  if (data && data.ok === false) return null
  const file = imageToolPath(card, data)
  if (file === "") return null
  const source = imageToolSrc(file)
  const previous = card.imageHost
  if (previous) {
    if (previous.getAttribute("data-image-src") === source) return null
    previous.remove()
    card.imageHost = null
  }
  const host = el("figure", "tool-image")
  host.setAttribute("data-image-src", source)
  const frame = el("button", "tool-image-frame")
  frame.type = "button"
  frame.setAttribute("data-preview-image-url", source)
  frame.setAttribute("aria-label", `放大查看 ${fileLabel(file)}`)
  frame.title = file
  const img = document.createElement("img")
  img.alt = fileLabel(file)
  img.decoding = "async"
  img.src = source
  img.addEventListener("error", () => imageToolBroken(host), { once: true })
  frame.appendChild(img)
  frame.addEventListener("click", () => openPreview(source, frame))
  const caption = el("figcaption", "tool-image-name", fileLabel(file))
  caption.title = file
  host.append(frame, caption)
  card.root.classList.add("has-media")
  card.root.insertBefore(host, card.details)
  card.imageHost = host
  invalidatePillAnchor()
  return host
}

function fileLabel(file) {
  return String(file).split("/").pop() || String(file)
}

function fileChip(file, bytes) {
  const label = fileLabel(file)
  const size = Number(bytes)
  const share =
    Number.isFinite(size) && size > 0
      ? size >= 1048576
        ? `${Math.round(size / 1048576)} MB`
        : size >= 1024
          ? `${Math.round(size / 1024)} KB`
          : `${Math.round(size)} B`
      : ""
  const chip = el("span", "user-file", share === "" ? label : `${label} · ${share}`)
  chip.title = String(file)
  return chip
}

function invalidAttachmentChip(raw) {
  const chip = el("span", "user-file is-invalid", "附件标记无效")
  chip.title = String(raw ?? "")
  return chip
}

function imageThumb(file, bytes) {
  const raw = String(file ?? "")
  if (raw.startsWith("[image:") || raw.startsWith("[file:")) return invalidAttachmentChip(raw)
  if (!imageName(file)) return fileChip(file, bytes)
  const link = el("a", "user-image")
  link.href = mediaUrl(file)
  link.target = "_blank"
  link.rel = "noopener"
  link.title = String(file)
  link.setAttribute("aria-label", fileLabel(file))
  const img = document.createElement("img")
  img.alt = "图片"
  img.decoding = "async"
  img.addEventListener("load", () => link.classList.add("is-loaded"), { once: true })
  img.addEventListener("error", () => link.replaceWith(fileChip(file, bytes)))
  img.src = link.href
  link.appendChild(img)
  return link
}

export { ARG_PRIORITY, createCard, cardOf, setToolOutputOpen, appendTextWithJobLinks, createJobCard, registerJob, measureJobTask, measureJobTasks, scheduleTaskMeasure, setJobTask, toggleJobTask, outputIsTruncated, applyJobToCard, fillJobCall, createCardFor, callInto, resultInto, updateDuration, fillCall, finishCard, fileLabel, fileChip, invalidAttachmentChip, imageThumb }

export function wireCards(deps) {
  ({ invalidatePillAnchor, badgeText, scheduleJobRefresh } = deps)
}
