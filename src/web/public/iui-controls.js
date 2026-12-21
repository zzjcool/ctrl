import {
  IUI_INPUT_LIMIT,
  IUI_LABEL_LIMIT,
  IUI_OPTION_LIMIT,
  iuiClip,
  iuiFormatNumber,
  iuiFormatValue,
  iuiIsCallable,
} from "./iui-base.js"
import {
  arrayOf,
  entryFor,
  nodeOf,
  numberArg,
  reconcileMounted,
  setAttr,
  setClass,
  setHidden,
  setInlineContent,
  setText,
} from "./iui-dom.js"

function labelText(props) {
  return iuiClip(props.label ?? "", IUI_LABEL_LIMIT)
}

function fieldEntry(inst, vnode, className) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, `field:${vnode.name}`, doc, "div", className)
  if (!entry.label) {
    entry.label = nodeOf(doc, "span", "iui-label")
    entry.el.appendChild(entry.label)
  }
  const label = labelText(vnode.props)
  setText(entry.label, label)
  setHidden(entry.label, label === "")
  entry.handler = vnode.props.onChange
  return entry
}

function renderSlider(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const entry = fieldEntry(inst, vnode, "iui-field")
  if (!entry.control) {
    const row = nodeOf(doc, "div", "iui-slider-row")
    const input = nodeOf(doc, "input", "iui-slider")
    input.setAttribute("type", "range")
    const output = nodeOf(doc, "span", "iui-slider-value")
    input.addEventListener("input", () => {
      const parsed = Number(input.value)
      if (Number.isFinite(parsed)) inst.callHandler(entry.handler, [parsed])
    })
    row.appendChild(input)
    row.appendChild(output)
    entry.el.appendChild(row)
    entry.control = input
    entry.output = output
  }
  const min = numberArg(props.min, 0)
  const rawMax = numberArg(props.max, 100)
  const max = rawMax > min ? rawMax : min + 1
  const rawStep = numberArg(props.step, 1)
  const step = rawStep > 0 ? rawStep : 1
  const value = Math.min(max, Math.max(min, numberArg(props.value, min)))
  setAttr(entry.control, "min", String(min))
  setAttr(entry.control, "max", String(max))
  setAttr(entry.control, "step", String(step))
  setAttr(entry.control, "aria-label", labelText(props) || "滑块")
  if (entry.control.value !== String(value)) entry.control.value = String(value)
  const unit = typeof props.unit === "string" ? props.unit : ""
  setText(entry.output, unit === "" ? iuiFormatNumber(value) : `${iuiFormatNumber(value)} ${unit}`)
  entry.control.disabled = !iuiIsCallable(entry.handler)
  return entry
}

function renderCheckbox(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const entry = entryFor(inst, vnode.key, "checkbox", doc, "label", "iui-check-field")
  if (!entry.control) {
    const input = nodeOf(doc, "input", "iui-checkbox")
    input.setAttribute("type", "checkbox")
    const text = nodeOf(doc, "span", "iui-label iui-check-label")
    input.addEventListener("change", () => inst.callHandler(entry.handler, [Boolean(input.checked)]))
    entry.el.appendChild(input)
    entry.el.appendChild(text)
    entry.control = input
    entry.text = text
  }
  entry.handler = props.onChange
  const checked = Boolean(props.checked)
  entry.control.checked = checked
  if (Array.isArray(vnode.children) && vnode.children.length > 0) {
    setInlineContent(entry.text, doc, vnode.children)
    setHidden(entry.text, false)
  } else {
    const label = labelText(props)
    entry.text.textContent = label
    setHidden(entry.text, label === "")
  }
  entry.control.disabled = !iuiIsCallable(entry.handler)
  entry.control.setAttribute("aria-label", entry.text.textContent || "复选")
  const name = typeof props.name === "string" ? iuiClip(props.name, 80) : ""
  setAttr(entry.control, "data-iui-name", name === "" ? null : name)
  return entry
}

function renderToggle(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const entry = entryFor(inst, vnode.key, "toggle", doc, "div", "iui-field iui-toggle-field")
  if (!entry.control) {
    entry.label = nodeOf(doc, "span", "iui-label")
    const button = nodeOf(doc, "button", "iui-toggle")
    button.setAttribute("type", "button")
    button.setAttribute("role", "switch")
    const thumb = nodeOf(doc, "span", "iui-toggle-thumb")
    button.appendChild(thumb)
    button.addEventListener("click", () => {
      const next = !Boolean(entry.checked)
      inst.callHandler(entry.handler, [next])
    })
    entry.el.appendChild(entry.label)
    entry.el.appendChild(button)
    entry.control = button
  }
  entry.handler = props.onChange
  if (Array.isArray(vnode.children) && vnode.children.length > 0) {
    setInlineContent(entry.label, doc, vnode.children)
    setHidden(entry.label, false)
  } else {
    const label = labelText(props)
    entry.label.textContent = label
    setHidden(entry.label, label === "")
  }
  entry.checked = Boolean(props.checked)
  entry.control.setAttribute("aria-checked", entry.checked ? "true" : "false")
  entry.control.setAttribute("aria-label", entry.label.textContent || labelText(props) || "开关")
  entry.control.disabled = !iuiIsCallable(entry.handler)
  return entry
}

function normalizeOptions(raw) {
  const out = []
  for (const item of arrayOf(raw).slice(0, IUI_OPTION_LIMIT)) {
    if (item !== null && typeof item === "object") {
      const value = item.value === undefined ? item.label : item.value
      const label = item.label === undefined ? value : item.label
      out.push({ value: iuiFormatValue(value, 200), label: iuiFormatValue(label, 200) })
    } else {
      const text = iuiFormatValue(item, 200)
      out.push({ value: text, label: text })
    }
  }
  return out
}

function renderSelect(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const entry = fieldEntry(inst, vnode, "iui-field")
  if (!entry.control) {
    const select = nodeOf(doc, "select", "iui-select")
    select.addEventListener("change", () => inst.callHandler(entry.handler, [String(select.value)]))
    entry.el.appendChild(select)
    entry.control = select
    entry.optionsSignature = ""
  }
  const options = normalizeOptions(props.options)
  const signature = JSON.stringify(options)
  if (entry.optionsSignature !== signature) {
    const nodes = []
    if (options.length === 0) {
      const empty = nodeOf(doc, "option", "", "—")
      empty.setAttribute("value", "")
      nodes.push(empty)
    }
    for (const option of options) {
      const node = nodeOf(doc, "option", "", option.label)
      node.setAttribute("value", option.value)
      nodes.push(node)
    }
    entry.control.replaceChildren(...nodes)
    entry.optionsSignature = signature
  }
  setAttr(entry.control, "aria-label", labelText(props) || "选择")
  const wanted = iuiFormatValue(props.value ?? "", 200)
  const has = options.some((option) => option.value === wanted)
  const next = has ? wanted : options[0]?.value ?? ""
  if (entry.control.value !== next) entry.control.value = next
  entry.control.disabled = !iuiIsCallable(entry.handler)
  const name = typeof props.name === "string" ? iuiClip(props.name, 80) : ""
  setAttr(entry.control, "data-iui-name", name === "" ? null : name)
  return entry
}

function renderInput(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const entry = fieldEntry(inst, vnode, "iui-field")
  if (!entry.control) {
    const input = nodeOf(doc, "input", "iui-input")
    input.setAttribute("autocomplete", "off")
    input.addEventListener("input", () => {
      const text = iuiClip(String(input.value ?? ""), IUI_INPUT_LIMIT)
      inst.callHandler(entry.handler, [text])
    })
    entry.el.appendChild(input)
    entry.control = input
    entry.inputType = "text"
  }
  entry.handler = props.onChange ?? props.onInput
  const type = typeof props.type === "string" ? props.type : "text"
  if (entry.inputType !== type) {
    setAttr(entry.control, "type", type)
    entry.inputType = type
  }
  setAttr(entry.control, "aria-label", labelText(props) || "输入")
  setAttr(entry.control, "placeholder", iuiClip(props.placeholder ?? "", 200))
  setAttr(entry.control, "maxlength", String(IUI_INPUT_LIMIT))
  const name = typeof props.name === "string" ? iuiClip(props.name, 80) : ""
  setAttr(entry.control, "data-iui-name", name === "" ? null : name)
  const value = props.value === null || props.value === undefined ? "" : iuiFormatValue(props.value, IUI_INPUT_LIMIT)
  if (entry.control.value !== value) entry.control.value = value
  entry.control.disabled = !iuiIsCallable(entry.handler)
  return entry
}

function renderButton(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const variant = props.variant === "primary" ? " is-primary" : props.variant === "quiet" ? " is-quiet" : ""
  const entry = entryFor(inst, vnode.key, "button", doc, "button", `iui-button${variant}${props.block === true ? " is-block" : ""}`)
  entry.el.setAttribute("type", "button")
  entry.handler = props.onClick
  entry.submit = props.submit === true
  if (!entry.wired) {
    entry.el.addEventListener("click", (event) => {
      if (entry.submit === true) inst.submitForm(entry.el)
      else inst.callHandler(entry.handler, [event])
    })
    entry.wired = true
  }
  setInlineContent(entry.el, doc, vnode.children)
  const busy = inst.sending === true
  const disabled = props.disabled === true || busy || (entry.submit !== true && !iuiIsCallable(entry.handler))
  entry.el.disabled = disabled
  setAttr(entry.el, "aria-busy", busy ? "true" : null)
  return entry
}

function renderForm(inst, vnode, renderNode, ctx) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "form", doc, "form", "iui-form")
  const gap = vnode.props.gap === undefined ? 3 : vnode.props.gap
  setAttr(entry.el, "data-gap", String(gap))
  entry.handler = vnode.props.onSubmit
  if (!entry.wired) {
    entry.el.addEventListener("submit", (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault()
      inst.submitForm(entry.el)
    })
    entry.wired = true
  }
  inst.formEntries.set(entry.el, entry)
  const els = []
  for (const child of Array.isArray(vnode.children) ? vnode.children : []) {
    const rendered = renderNode(inst, child, ctx)
    if (rendered && rendered.el) els.push(rendered.el)
  }
  reconcileMounted(entry.el, entry, els)
  return entry
}

export function renderControl(inst, vnode, renderNode, ctx) {
  const name = vnode.name
  if (name === "slider") return renderSlider(inst, vnode)
  if (name === "checkbox") return renderCheckbox(inst, vnode)
  if (name === "toggle") return renderToggle(inst, vnode)
  if (name === "select") return renderSelect(inst, vnode)
  if (name === "input") return renderInput(inst, vnode)
  if (name === "button") return renderButton(inst, vnode)
  if (name === "form") return renderForm(inst, vnode, renderNode, ctx)
  return null
}
