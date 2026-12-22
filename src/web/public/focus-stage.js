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

const FOCUS_STAGE_PEEK_MS = 1100
let stageTipWired = false
let openStageTip = null

function closeStageTips() {
  const tracked = openStageTip
  openStageTip = null
  const nodes = []
  if (tracked !== null) nodes.push(tracked)
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    for (const node of document.querySelectorAll(".focus-stage-seg.is-tip")) if (!nodes.includes(node)) nodes.push(node)
    const active = document.activeElement
    if (active && typeof active.closest === "function" && active.closest(".focus-stage-seg") && !nodes.includes(active)) nodes.push(active)
  }
  for (const node of nodes) {
    if (node.classList) {
      node.classList.remove("is-tip")
      node.classList.add("is-tip-off")
    }
    if (typeof node.blur === "function") node.blur()
  }
}

function wireStageTips() {
  if (stageTipWired || typeof document === "undefined" || typeof document.addEventListener !== "function") return
  stageTipWired = true
  document.addEventListener("click", (event) => {
    const target = event && event.target
    if (target && typeof target.closest === "function" && target.closest(".focus-stage-seg")) return
    closeStageTips()
  }, true)
  document.addEventListener("scroll", closeStageTips, true)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden === true) closeStageTips()
  })
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("scroll", closeStageTips, true)
    window.addEventListener("resize", closeStageTips, true)
    window.addEventListener("popstate", closeStageTips)
    window.addEventListener("hashchange", closeStageTips)
  }
}

function placeStageTip(seg, tip) {
  if (typeof window === "undefined" || seg === null || typeof seg !== "object" || typeof seg.getBoundingClientRect !== "function") return
  if (tip === null || tip === undefined || typeof tip.getBoundingClientRect !== "function") return
  const segRect = seg.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  const tipWidth = typeof tip.offsetWidth === "number" && tip.offsetWidth > 0 ? tip.offsetWidth : tipRect.width
  if (tipWidth <= 0 || tipRect.height <= 0) return
  const stage = typeof seg.closest === "function" ? seg.closest(".focus-stage") : null
  const bounds = stage !== null && typeof stage.getBoundingClientRect === "function" ? stage.getBoundingClientRect() : null
  const minCenter = bounds === null ? tipWidth / 2 : bounds.left + 4 + tipWidth / 2
  const maxCenter = bounds === null ? (window.innerWidth || 0) - tipWidth / 2 : bounds.right - 4 - tipWidth / 2
  const center = Math.max(minCenter, Math.min(segRect.left + segRect.width / 2, maxCenter))
  tip.style.left = `${Math.round(center - segRect.left)}px`
  tip.style.right = "auto"
}

function positionStageTip(seg) {
  if (seg === null || typeof seg !== "object" || typeof seg.querySelector !== "function") return
  placeStageTip(seg, seg.querySelector(".focus-seg-tip"))
  placeStageTip(seg, seg.querySelector(".focus-seg-current"))
}

function scheduleStagePosition(seg) {
  if (typeof window === "undefined" || seg === null || typeof seg !== "object") return
  const run = () => positionStageTip(seg)
  if (typeof queueMicrotask === "function") queueMicrotask(run)
  else Promise.resolve().then(run)
}

let stageResizeObserver = null

function observeStageSeg(seg) {
  if (typeof ResizeObserver !== "function" || seg === null || typeof seg !== "object") return
  if (stageResizeObserver === null) {
    stageResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = entry && entry.target
        if (!target || typeof target.closest !== "function") continue
        const owner = target.closest(".focus-stage-seg")
        if (owner !== null) positionStageTip(owner)
      }
    })
  }
  stageResizeObserver.observe(seg)
  for (const selector of [".focus-seg-tip", ".focus-seg-current"]) {
    const node = typeof seg.querySelector === "function" ? seg.querySelector(selector) : null
    if (node !== null && node !== seg) stageResizeObserver.observe(node)
  }
}

function bindStageSeg(seg) {
  seg.addEventListener("keydown", (event) => {
    if (!event || event.key !== "Escape") return
    if (typeof event.stopPropagation === "function") event.stopPropagation()
    if (typeof event.preventDefault === "function") event.preventDefault()
    closeStageTips()
  })
  seg.addEventListener("click", (event) => {
    if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    const wasTip = seg.classList && typeof seg.classList.contains === "function" ? seg.classList.contains("is-tip") : false
    closeStageTips()
    if (wasTip) {
      if (seg.classList) seg.classList.add("is-tip-off")
      return
    }
    if (seg.classList) {
      seg.classList.remove("is-tip-off")
      seg.classList.add("is-tip")
    }
    openStageTip = seg
    wireStageTips()
    if (typeof seg.focus === "function") seg.focus()
    positionStageTip(seg)
    scheduleStagePosition(seg)
  })
}

function focusStageBarsEl(source, info, wrap, prev, options) {
  const total = info.names.length
  const stageKey = info.key
  const labels = options !== null && typeof options === "object" && options.labels === true
  const enter = prev === undefined || prev === null || prev.stage !== stageKey
  const stageId = source !== null && source !== undefined && typeof source.id === "string" ? source.id : "item"
  wrap.dataset.percent = `${info.percent}%`
  wrap.dataset.stage = stageKey
  if (enter) wrap.dataset.enter = "1"
  const bars = el("div", "focus-stages")
  const segs = []
  info.names.forEach((name, index) => {
    const state = focusStageSegState(info, index)
    const word = state === "done" ? "已完成" : state === "now" ? "进行中" : "未开始"
    const seg = el("button", `focus-stage-seg is-${state}`)
    seg.type = "button"
    seg.dataset.state = state
    seg.dataset.stage = name
    seg.setAttribute("aria-label", `${name} · ${word}`)
    const tip = el("span", "focus-seg-tip", `${name} · ${word}`)
    tip.id = `focus-stage-tip-${stageId}-${index}`
    tip.setAttribute("role", "tooltip")
    seg.setAttribute("aria-describedby", tip.id)
    const track = el("span", "focus-seg-track")
    const fill = el("span", "focus-seg-fill")
    if (state === "now") fill.append(el("span", "focus-seg-sweep"))
    track.append(fill)
    seg.append(track, tip)
    if (labels) {
      const label = el("span", "focus-seg-label", name)
      label.setAttribute("title", name)
      seg.append(label)
    } else if (state === "now") {
      const current = el("span", "focus-seg-current", `${name} · ${word}`)
      current.setAttribute("aria-hidden", "true")
      current.title = `${name} · ${word}`
      seg.append(current)
      scheduleStagePosition(seg)
    }
    seg.addEventListener("pointerenter", () => {
      if (seg.classList) seg.classList.remove("is-tip-off")
      if (!seg.classList || !seg.classList.contains("is-tip")) closeStageTips()
      positionStageTip(seg)
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => positionStageTip(seg))
      }
    })
    seg.addEventListener("pointerleave", () => {
      if (seg.classList) seg.classList.remove("is-tip-off")
    })
    seg.addEventListener("focus", () => positionStageTip(seg))
    bindStageSeg(seg)
    observeStageSeg(seg)
    segs.push(seg)
    bars.append(seg)
  })
  if (labels) wrap.classList.add("has-labels")
  wrap.append(bars)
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

export { focusStageEl, focusStageBarsEl, focusStageInfo, focusStageSegState, closeStageTips, readStages, readStageNames }
