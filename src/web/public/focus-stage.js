import { el, oneLine } from "./web-utils.js"
import { createChip } from "./chip.js"
import { createDisclosure } from "./disclosure.js"

function readStages(value) {
  if (!Array.isArray(value)) return []
  const stages = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const title = typeof entry.title === "string" ? entry.title.trim() : ""
    if (!id || !title) continue
    stages.push({ id, title })
  }
  return stages
}

function readStageNames(value) {
  if (!Array.isArray(value)) return []
  const names = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const name = entry.trim()
    if (name === "") continue
    names.push(name)
  }
  return names
}

const FOCUS_STAGE_PEEK_MS = 1100
const expandedStagePanels = new Set()

function focusStageInfo(item) {
  const source = item === null || typeof item !== "object" ? null : item
  const names = readStageNames(source === null ? null : source.stages)
  if (names.length === 0) return null
  const rawCurrent = source === null || typeof source.stageCurrent !== "string" ? "" : source.stageCurrent.trim()
  let at = rawCurrent === "" ? 0 : names.indexOf(rawCurrent)
  if (at < 0) at = 0
  const finished = source.state === "done" || source.state === "dropped" || source.state === "failed"
  const percent = finished ? 100 : Math.round((at / names.length) * 100)
  return {
    names,
    at,
    finished,
    percent,
    name: finished ? names[names.length - 1] : names[at],
    key: `${names.join("/")}#${at}#${finished ? "done" : "now"}`,
  }
}

function focusStageSegState(info, index) {
  if (info.finished) return "done"
  if (index < info.at) return "done"
  if (index === info.at) return "now"
  return "future"
}

function focusStageDetailEl(panelId, rows, open) {
  const panel = el("div", "focus-stage-detail")
  panel.id = panelId
  panel.dataset.open = open ? "1" : "0"
  panel.setAttribute("role", "region")
  panel.setAttribute("aria-label", "阶段列表")
  panel.setAttribute("aria-hidden", open ? "false" : "true")
  panel.inert = !open
  const clip = el("div", "focus-stage-detail-clip")
  const list = el("ol", "focus-stage-names")
  list.append(...rows)
  clip.append(list)
  panel.append(clip)
  return panel
}

function focusStageBarsEl(source, info, wrap, prev, options) {
  const total = info.names.length
  const stageKey = info.key
  const labels = options !== null && typeof options === "object" && options.labels === true
  const enter = prev === undefined || prev === null || prev.stage !== stageKey
  const panelId = `focus-stage-names-${source !== null && source !== undefined && typeof source.id === "string" ? source.id : "item"}`
  const panelKey = `${panelId}#${stageKey}`
  wrap.dataset.percent = `${info.percent}%`
  wrap.dataset.stage = stageKey
  if (enter) wrap.dataset.enter = "1"
  const bars = el("div", "focus-stages")
  const segs = []
  const rows = []
  let open = expandedStagePanels.has(panelKey)
  let panel = null
  info.names.forEach((name, index) => {
    const state = focusStageSegState(info, index)
    const word = state === "done" ? "已完成" : state === "now" ? "进行中" : "未开始"
    const seg = el("button", `focus-stage-seg is-${state}`)
    seg.type = "button"
    seg.dataset.state = state
    seg.dataset.stage = name
    seg.setAttribute("aria-label", `${name} · ${word}`)
    if (!labels) {
      seg.setAttribute("aria-controls", panelId)
      seg.setAttribute("aria-expanded", open ? "true" : "false")
      const now = !info.finished && index === info.at
      const row = el("li", now ? "focus-stage-name-row is-now" : "focus-stage-name-row")
      row.dataset.state = state
      row.dataset.stage = name
      row.append(el("span", "focus-stage-name-index", String(index + 1)), el("span", "focus-stage-name-text", name), el("span", "focus-stage-name-state", now ? `当前 · ${word}` : word))
      rows.push(row)
    }
    const track = el("span", "focus-seg-track")
    const fill = el("span", "focus-seg-fill")
    if (state === "now") fill.append(el("span", "focus-seg-sweep"))
    track.append(fill)
    const tip = el("span", "focus-seg-tip", `${name} · ${word}`)
    tip.setAttribute("aria-hidden", "true")
    seg.append(track, tip)
    if (labels) {
      const label = el("span", "focus-seg-label", name)
      label.setAttribute("title", name)
      seg.append(label)
    }
    seg.addEventListener("click", (event) => {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
      const active = seg.classList && typeof seg.classList.contains === "function" ? seg.classList.contains("is-tip") : false
      for (const other of segs) {
        if (other !== seg && other.classList) other.classList.remove("is-tip")
      }
      if (seg.classList) seg.classList.toggle("is-tip")
      if (typeof seg.focus === "function") seg.focus()
      if (labels) return
      const next = !(active && open)
      open = next
      next ? expandedStagePanels.add(panelKey) : expandedStagePanels.delete(panelKey)
      if (active && !next && seg.classList) seg.classList.remove("is-tip")
      panel.dataset.open = next ? "1" : "0"
      panel.setAttribute("aria-hidden", next ? "false" : "true")
      panel.inert = !next
      for (const other of segs) other.setAttribute("aria-expanded", next ? "true" : "false")
    })
    segs.push(seg)
    bars.append(seg)
  })
  if (labels) wrap.classList.add("has-labels")
  wrap.append(bars)
  if (!labels) wrap.append((panel = focusStageDetailEl(panelId, rows, open)))
  const target = segs[info.finished ? total - 1 : info.at]
  if (enter && target && target.classList) {
    target.classList.add("is-peek")
    if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") {
      window.setTimeout(() => {
        if (target.classList) target.classList.remove("is-peek")
      }, FOCUS_STAGE_PEEK_MS)
    }
  }
  return wrap
}

function focusStageEl(item, prev, options) {
  const wrap = el("div", "focus-stage")
  const source = item === null || typeof item !== "object" ? null : item
  const info = focusStageInfo(source)
  if (info !== null) return focusStageBarsEl(source, info, wrap, prev, options)
  const stages = readStages(source === null ? null : source.plan)
  if (stages.length === 0) return wrap
  const at = stages.findIndex((stage) => stage.id === (source === null ? "" : source.stage))
  const line = el("div", "focus-stage-line")
  if (at >= 0) {
    const stage = stages[at]
    const flat = oneLine(stage.title)
    const short = flat.length > 24 ? `${flat.slice(0, 23)}…` : flat
    const doc = typeof document === "undefined" ? null : document
    const walked = source.state === "done" || (Number(source.relayCount) || 0) > 0
    const chip = createChip({
      label: walked ? `${at + 1}/${stages.length} ${short}` : short,
      state: "busy",
      className: "focus-stage-chip",
      title: `${at + 1}/${stages.length} ${stage.title}`,
      doc,
    })
    line.append(chip)
    if (walked) {
      const track = el("span", "focus-stage-track")
      const fill = el("span", "focus-stage-fill")
      fill.style.width = `${Math.round(((at + 1) / stages.length) * 100)}%`
      track.append(fill)
      line.append(track)
    } else {
      line.append(el("span", "focus-stage-count", `计划 ${stages.length} 步`))
    }
  } else {
    line.append(el("span", "focus-stage-count", `计划 ${stages.length} 步`))
  }
  const toggle = el("button", "focus-stage-toggle", "计划")
  toggle.type = "button"
  const list = el("ol", "focus-stage-list")
  stages.forEach((stage, index) => {
    const row = el("li", index === at ? "focus-stage-row is-now" : "focus-stage-row", stage.title)
    row.dataset.stage = stage.id
    list.appendChild(row)
  })
  wrap.append(line, toggle, list)
  createDisclosure({ mode: "hidden", nodes: { root: wrap, head: toggle, content: list }, open: false, stopPropagation: true })
  return wrap
}

export { focusStageEl, focusStageBarsEl, focusStageInfo, focusStageSegState, readStages, readStageNames }
