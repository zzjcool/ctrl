import { t } from "./i18n.js"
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
  entry.handler = vnode.props.onChange ?? vnode.props.onInput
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
  setAttr(entry.control, "aria-label", labelText(props) || t("iui.slider"))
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
  entry.control.setAttribute("aria-label", entry.text.textContent || t("iui.checkbox"))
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
  entry.control.setAttribute("aria-label", entry.label.textContent || labelText(props) || t("iui.toggle"))
  entry.control.disabled = !iuiIsCallable(entry.handler)
  return entry
}

function optionText(value) {
  if (typeof value === "string") return iuiClip(value, 200)
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  return iuiFormatValue(value, 200)
}

function sameOptionValue(left, right) {
  if (Object.is(left, right)) return true
  if (left !== null && right !== null && typeof left === "object" && typeof right === "object") {
    try {
      return JSON.stringify(left) === JSON.stringify(right)
    } catch {
      return false
    }
  }
  return false
}

function normalizeOptions(raw) {
  const out = []
  for (const item of arrayOf(raw).slice(0, IUI_OPTION_LIMIT)) {
    if (item !== null && typeof item === "object") {
      const value = item.value === undefined ? item.label : item.value
      const label = item.label === undefined ? value : item.label
      out.push({ raw: value, value: optionText(value), label: iuiFormatValue(label, 200) })
    } else {
      out.push({ raw: item, value: optionText(item), label: iuiFormatValue(item, 200) })
    }
  }
  return out
}

function selectedOptionIndex(options, value) {
  const exact = options.findIndex((option) => sameOptionValue(option.raw, value))
  if (exact >= 0) return exact
  const text = optionText(value ?? "")
  return options.findIndex((option) => option.value === text)
}

function optionFromControl(entry, select) {
  const list = Array.isArray(entry.optionList) ? entry.optionList : []
  const index = Number.isInteger(select.selectedIndex) ? select.selectedIndex : -1
  const text = String(select.value ?? "")
  if (index >= 0 && index < list.length && list[index].value === text) return list[index]
  const matched = list.find((option) => option.value === text)
  if (matched) return matched
  return index >= 0 && index < list.length ? list[index] : null
}

function renderSelect(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const entry = fieldEntry(inst, vnode, "iui-field")
  if (!entry.control) {
    const select = nodeOf(doc, "select", "iui-select")
    select.addEventListener("change", () => {
      const option = optionFromControl(entry, select)
      inst.callHandler(entry.handler, [option === null ? String(select.value) : option.raw])
    })
    entry.el.appendChild(select)
    entry.control = select
    entry.optionsSignature = ""
    entry.optionList = []
  }
  entry.handler = props.onChange ?? props.onInput
  const options = normalizeOptions(props.options)
  entry.optionList = options
  const signature = JSON.stringify(options.map((option) => [option.value, option.label]))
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
  setAttr(entry.control, "aria-label", labelText(props) || t("iui.select"))
  const matched = selectedOptionIndex(options, props.value)
  const index = matched >= 0 ? matched : 0
  if (options.length === 0) {
    if (entry.control.value !== "") entry.control.value = ""
    if (entry.control.selectedIndex !== 0) entry.control.selectedIndex = 0
  } else {
    const next = options[index].value
    if (entry.control.value !== next) entry.control.value = next
    if (entry.control.selectedIndex !== index) entry.control.selectedIndex = index
  }
  entry.control.disabled = !iuiIsCallable(entry.handler)
  const name = typeof props.name === "string" ? iuiClip(props.name, 80) : ""
  setAttr(entry.control, "data-iui-name", name === "" ? null : name)
  return entry
}

function inputText(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : ""
  if (typeof value === "string") return iuiClip(value, IUI_INPUT_LIMIT)
  return iuiFormatValue(value, IUI_INPUT_LIMIT)
}

function commitInput(inst, entry, input) {
  const raw = String(input.value ?? "")
  if (entry.inputType === "number" && raw.trim() !== "") {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) {
      inst.callHandler(entry.handler, [parsed])
      return
    }
  }
  if (entry.inputType === "date") {
    if (entry.lastRaw === raw) return
    entry.lastRaw = raw
  }
  inst.callHandler(entry.handler, [iuiClip(raw, IUI_INPUT_LIMIT)])
}

function renderInput(inst, vnode, forcedType) {
  const doc = inst.doc
  const props = vnode.props
  const entry = fieldEntry(inst, vnode, "iui-field")
  if (!entry.control) {
    const input = nodeOf(doc, "input", "iui-input")
    input.setAttribute("autocomplete", "off")
    input.addEventListener("input", () => commitInput(inst, entry, input))
    input.addEventListener("change", () => {
      if (entry.inputType === "date") commitInput(inst, entry, input)
    })
    entry.el.appendChild(input)
    entry.control = input
    entry.inputType = "text"
  }
  entry.handler = props.onChange ?? props.onInput
  const type = typeof forcedType === "string" ? forcedType : typeof props.type === "string" ? props.type : "text"
  if (entry.inputType !== type) {
    setAttr(entry.control, "type", type)
    entry.inputType = type
  }
  setAttr(entry.control, "aria-label", labelText(props) || t("iui.input"))
  setAttr(entry.control, "placeholder", iuiClip(props.placeholder ?? "", 200))
  setAttr(entry.control, "maxlength", forcedType === "date" ? null : String(IUI_INPUT_LIMIT))
  setAttr(entry.control, "min", typeof props.min === "string" ? iuiClip(props.min, 64) : null)
  setAttr(entry.control, "max", typeof props.max === "string" ? iuiClip(props.max, 64) : null)
  const name = typeof props.name === "string" ? iuiClip(props.name, 80) : ""
  setAttr(entry.control, "data-iui-name", name === "" ? null : name)
  const value = inputText(props.value)
  if (entry.control.value !== value) entry.control.value = value
  if (entry.inputType === "date") entry.lastRaw = value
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
  if (name === "date") return renderInput(inst, vnode, "date")
  if (name === "button") return renderButton(inst, vnode)
  if (name === "form") return renderForm(inst, vnode, renderNode, ctx)
  return null
}
