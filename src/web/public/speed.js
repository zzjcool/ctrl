export function formatTokenSpeed(tps) {
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps < 1) return ""
  const rounded = Math.round(tps)
  if (rounded < 1) return ""
  if (tps < 1000) return `${rounded} tok/s`
  if (tps < 10000) return `${(tps / 1000).toFixed(1)}k tok/s`
  return `${Math.round(tps / 1000)}k tok/s`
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
  const text = formatTokenSpeed(tps)
  const { item, value } = nodesOf(els)
  if (item) {
    item.hidden = text === ""
    item.title = text
    setAttributeOf(item, "aria-label", text === "" ? "" : `全站生成速度 ${text}`)
  }
  if (value) value.textContent = text
}
