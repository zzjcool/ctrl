export function formatTokenSpeed(tps) {
  const rate = typeof tps === "number" && Number.isFinite(tps) && tps > 0 ? tps : 0
  const rounded = Math.round(rate)
  if (rounded < 1) return "0 tok/s"
  if (rate < 1000) return `${rounded} tok/s`
  if (rate < 10000) return `${(rate / 1000).toFixed(1)}k tok/s`
  const k = Math.min(999, Math.round(rate / 1000))
  return `${k}k tok/s`
}

function nodesOf(els) {
  if (els && typeof els === "object") {
    return {
      item: els.item ?? els.speedItem ?? null,
      value: els.value ?? els.speed ?? null,
    }
  }
  const doc = typeof document === "undefined" ? null : document
  const read = doc && typeof doc.getElementById === "function" ? (id) => doc.getElementById(id) : () => null
  return { item: read("status-speed-item"), value: read("status-speed") }
}

function setAttributeOf(node, name, value) {
  if (value === "") {
    if (typeof node.removeAttribute === "function") node.removeAttribute(name)
    else if (typeof node.setAttribute === "function") node.setAttribute(name, "")
    else node[name] = ""
    return
  }
  if (typeof node.setAttribute === "function") node.setAttribute(name, value)
  else node[name] = value
}

export function applyTokenSpeed(input, els) {
  const tps = input && typeof input === "object" ? input.tps : input
  const active = typeof tps === "number" && Number.isFinite(tps) && Math.round(tps) >= 1
  const text = formatTokenSpeed(tps)
  const { item, value } = nodesOf(els)
  if (item) {
    item.hidden = false
    item.title = text
    setAttributeOf(item, "data-active", active ? "true" : "false")
    setAttributeOf(item, "aria-label", `全站生成速度 ${text}`)
  }
  if (value) value.textContent = text
}
