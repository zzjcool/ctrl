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

function focusStageEl(item) {
  const wrap = el("div", "focus-stage")
  const source = item === null || typeof item !== "object" ? null : item
  const rawStages = source === null ? null : source.stages
  const names = []
  if (Array.isArray(rawStages)) {
    for (const entry of rawStages) {
      if (typeof entry !== "string") continue
      const name = entry.trim()
      if (name !== "") names.push(name)
    }
  }
  if (names.length > 0) {
    const rawCurrent = source === null || typeof source.stageCurrent !== "string" ? "" : source.stageCurrent.trim()
    let at = rawCurrent === "" ? 0 : names.indexOf(rawCurrent)
    if (at < 0) at = 0
    const total = names.length
    const name = names[at]
    const label = `阶段 ${at + 1}/${total} · ${name}`
    const line = el("div", "focus-stage-line")
    const doc = typeof document === "undefined" ? null : document
    line.append(createChip({ label, state: "busy", className: "focus-stage-chip", title: label, doc }))
    const track = el("span", "focus-stage-track")
    const fill = el("span", "focus-stage-fill")
    fill.style.width = `${Math.round(((at + 1) / total) * 100)}%`
    track.append(fill)
    line.append(track)
    wrap.append(line)
    return wrap
  }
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

export { focusStageEl, readStages, readStageNames }
