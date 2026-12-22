import { IUI_DANGEROUS_KEYS, iuiIsCallable, iuiClip } from "./iui-base.js"

const BOOL = { type: "bool" }
const STR = { type: "string" }
const ANY = { type: "any" }
const ARR = { type: "array" }
const HANDLER = { type: "handler" }

function num(max = 1000000, min = -1000000) {
  return { type: "number", min, max }
}

function token() {
  return { type: "number", min: 0, max: 8, integer: true }
}

function oneOf(values) {
  return { type: "enum", values }
}

export const IUI_ICON_NAMES = ["arrow-right", "arrow-left", "check", "x", "copy", "external", "plus", "minus", "info", "search"]

export const IUI_CATALOG = {
  box: { kind: "block", props: { border: BOOL, "padding": token(), "gap": token(), direction: oneOf(["column", "row"]), wrap: BOOL } },
  card: { kind: "block", props: { "padding": token(), "gap": token() } },
  stack: { kind: "block", props: { "gap": token() } },
  row: { kind: "block", props: { "gap": token(), wrap: BOOL } },
  title: { kind: "inline", props: { size: oneOf(["sm", "md", "lg", "xl"]) } },
  text: { kind: "inline", props: { size: oneOf(["body", "small"]), muted: BOOL } },
  bold: { kind: "inline", props: {} },
  code: { kind: "inline", props: {} },
  icon: { kind: "void", props: { name: oneOf(IUI_ICON_NAMES) } },
  metric: { kind: "void", props: { label: STR, value: ANY, unit: STR, note: STR } },
  barchart: { kind: "void", props: { title: STR, labels: ARR, values: ARR } },
  chart: { kind: "void", props: { title: STR, labels: ARR, values: ARR } },
  table: { kind: "void", props: { columns: ARR, rows: ARR } },
  slider: { kind: "void", props: { label: STR, min: num(), max: num(), step: num(), value: ANY, onChange: HANDLER, onInput: HANDLER, unit: STR } },
  checkbox: { kind: "inline", props: { checked: ANY, onChange: HANDLER, label: STR, name: STR } },
  toggle: { kind: "inline", props: { checked: ANY, onChange: HANDLER, label: STR } },
  select: { kind: "void", props: { label: STR, options: ARR, value: ANY, onChange: HANDLER, onInput: HANDLER, name: STR } },
  input: { kind: "void", props: { label: STR, placeholder: STR, value: ANY, onChange: HANDLER, onInput: HANDLER, type: oneOf(["text", "number", "search", "email", "url"]), name: STR } },
  form: { kind: "block", props: { onSubmit: HANDLER } },
  button: { kind: "inline", props: { variant: oneOf(["primary", "secondary", "quiet"]), onClick: HANDLER, submit: BOOL, disabled: BOOL, block: BOOL } },
  image: { kind: "void", props: { src: STR, alt: STR } },
}

export function iuiComponentSpec(name) {
  return Object.prototype.hasOwnProperty.call(IUI_CATALOG, name) ? IUI_CATALOG[name] : null
}

function coerceString(value) {
  if (typeof value === "string") return value
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  return null
}

function checkProp(spec, value) {
  if (spec.type === "any") return { ok: true, value }
  if (spec.type === "bool") return typeof value === "boolean" ? { ok: true, value } : { ok: false }
  if (spec.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false }
    if (spec.integer === true && !Number.isInteger(value)) return { ok: false }
    if (spec.min !== undefined && value < spec.min) return { ok: false }
    if (spec.max !== undefined && value > spec.max) return { ok: false }
    return { ok: true, value }
  }
  if (spec.type === "string") {
    const text = coerceString(value)
    return text === null ? { ok: false } : { ok: true, value: iuiClip(text, 4000) }
  }
  if (spec.type === "enum") {
    return typeof value === "string" && spec.values.includes(value) ? { ok: true, value } : { ok: false }
  }
  if (spec.type === "array") return Array.isArray(value) ? { ok: true, value } : { ok: false }
  if (spec.type === "handler") return iuiIsCallable(value) ? { ok: true, value } : { ok: false }
  return { ok: false }
}

export function iuiSanitizeProps(name, rawProps, report) {
  const spec = iuiComponentSpec(name)
  if (spec === null) return null
  const clean = {}
  for (const key of Object.keys(rawProps)) {
    if (IUI_DANGEROUS_KEYS.has(key)) continue
    const propSpec = Object.prototype.hasOwnProperty.call(spec.props, key) ? spec.props[key] : null
    if (propSpec === null) {
      report(`unknown_prop:${name}.${key}`)
      continue
    }
    const checked = checkProp(propSpec, rawProps[key])
    if (!checked.ok) {
      report(`invalid_literal:${name}.${key}`)
      continue
    }
    clean[key] = checked.value
  }
  return clean
}
