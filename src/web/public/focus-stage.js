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

function focusStageEl(item) {
  const wrap = el("div", "focus-stage")
  const source = item === null || typeof item !== "object" ? null : item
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

export { focusStageEl, readStages }
