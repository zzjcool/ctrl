import { t } from "./i18n.js"
import {
  IUI_CELL_LIMIT,
  IUI_LABEL_LIMIT,
  IUI_OPTION_LIMIT,
  IUI_TEXT_LIMIT,
  iuiClip,
  iuiFormatNumber,
  iuiFormatValue,
  iuiIsCallable,
  iuiSafeUrl,
} from "./iui-base.js"
import {
  arrayOf,
  codeLineNumbers,
  entryFor,
  nodeOf,
  numberArg,
  reconcileMounted,
  renderIconNode,
  setAttr,
  setClass,
  setData,
  setHidden,
  setInlineContent,
  setText,
  svgOf,
} from "./iui-dom.js"

const TONES = ["neutral", "accent", "success", "warning", "danger"]
const ALERT_TONES = ["info", "success", "warning", "danger"]
const LIST_LIMIT = 100
const KV_LIMIT = 60
const ACCORDION_ITEM_LIMIT = 24

function toneOf(value, allowed, fallback) {
  if (typeof value !== "string") return fallback
  if (allowed.includes(value)) return value
  const alias = value === "warn" ? "warning" : value === "error" ? "danger" : value === "info" ? "accent" : value === "accent" || value === "neutral" ? "info" : ""
  return alias !== "" && allowed.includes(alias) ? alias : fallback
}

function displayValue(value, limit) {
  if (typeof value === "boolean") return value ? t("iui.on") : t("focus.closed")
  if (value === null || value === undefined) return "—"
  const text = iuiFormatValue(value, limit)
  return text.trim() === "" ? "—" : text
}

function fieldLabel(props) {
  return iuiClip(props.label ?? "", IUI_LABEL_LIMIT)
}

function optionText(value) {
  if (typeof value === "string") return iuiClip(value, 200)
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  return iuiFormatValue(value, 200)
}

function sameRaw(left, right) {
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

function controlOptions(raw) {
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

function selectedIndexOf(options, value) {
  const exact = options.findIndex((option) => sameRaw(option.raw, value))
  if (exact >= 0) return exact
  const text = optionText(value ?? "")
  return options.findIndex((option) => option.value === text)
}

function renderBadge(inst, vnode) {
  const doc = inst.doc
  const tone = toneOf(vnode.props.tone, TONES, "neutral")
  const entry = entryFor(inst, vnode.key, "badge", doc, "span", `iui-badge is-${tone}`)
  if (Array.isArray(vnode.children) && vnode.children.length > 0) setInlineContent(entry.el, doc, vnode.children)
  else setText(entry.el, iuiClip(vnode.props.label ?? "", 80))
  return entry
}

function renderCaption(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "caption", doc, "p", "iui-text is-small is-caption")
  setInlineContent(entry.el, doc, Array.isArray(vnode.children) ? vnode.children : [])
  return entry
}

function renderLabel(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "label", doc, "span", "iui-label iui-inline-label")
  setInlineContent(entry.el, doc, Array.isArray(vnode.children) ? vnode.children : [])
  return entry
}

function renderAlert(inst, vnode, renderNode, ctx) {
  const doc = inst.doc
  const tone = toneOf(vnode.props.tone, ALERT_TONES, "info")
  const entry = entryFor(inst, vnode.key, "alert", doc, "div", `iui-alert is-${tone}`)
  if (!entry.head) {
    entry.head = nodeOf(doc, "div", "iui-alert-head")
    entry.icon = null
    entry.title = nodeOf(doc, "p", "iui-alert-title")
    entry.content = nodeOf(doc, "div", "iui-alert-body")
    entry.el.appendChild(entry.head)
    entry.el.appendChild(entry.content)
  }
  const iconName = tone === "warning" || tone === "danger" ? "alert" : tone === "success" ? "check" : "info"
  if (entry.iconTone !== iconName) {
    entry.icon = renderIconNode(doc, iconName)
    entry.head.replaceChildren(entry.icon, entry.title)
    entry.iconTone = iconName
  }
  setAttr(entry.el, "role", tone === "warning" || tone === "danger" ? "alert" : "status")
  const title = iuiClip(vnode.props.title ?? "", IUI_LABEL_LIMIT)
  setText(entry.title, title)
  setHidden(entry.title, title === "")
  setHidden(entry.head, title === "")
  const targets = []
  for (const child of arrayOf(vnode.children)) {
    const rendered = renderNode(inst, child, ctx)
    if (rendered && rendered.el) targets.push(rendered.el)
  }
  reconcileMounted(entry.content, entry, targets)
  return entry
}

function progressText(value, max, pct, unit) {
  if (unit !== "") return `${iuiFormatNumber(value)}${unit}`
  if (max === 100) return `${iuiFormatNumber(pct)}%`
  return `${iuiFormatNumber(value)}/${iuiFormatNumber(max)}`
}

function renderProgress(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const tone = toneOf(props.tone, TONES, "accent")
  const entry = entryFor(inst, vnode.key, "progress", doc, "div", `iui-progress is-${tone}`)
  if (!entry.track) {
    entry.head = nodeOf(doc, "div", "iui-progress-head")
    entry.label = nodeOf(doc, "p", "iui-progress-label")
    entry.value = nodeOf(doc, "span", "iui-progress-value")
    entry.head.appendChild(entry.label)
    entry.head.appendChild(entry.value)
    entry.track = nodeOf(doc, "div", "iui-progress-track")
    entry.bar = nodeOf(doc, "div", "iui-progress-bar")
    entry.note = nodeOf(doc, "p", "iui-progress-note")
    entry.track.appendChild(entry.bar)
    entry.el.appendChild(entry.head)
    entry.el.appendChild(entry.track)
    entry.el.appendChild(entry.note)
  }
  setClass(entry.el, `iui-progress is-${tone}`)
  const maxRaw = numberArg(props.max, 100)
  const max = maxRaw > 0 ? maxRaw : 100
  const value = Math.min(max, Math.max(0, numberArg(props.value, 0)))
  const pct = (value / max) * 100
  const label = fieldLabel(props)
  setText(entry.label, label)
  setHidden(entry.label, label === "")
  const unit = typeof props.unit === "string" ? iuiClip(props.unit, 16) : ""
  setText(entry.value, progressText(value, max, pct, unit))
  const note = iuiClip(props.note ?? "", 240)
  setText(entry.note, note)
  setHidden(entry.note, note === "")
  setData(entry.el, "data-percent", String(Math.round(pct * 10) / 10))
  setAttr(entry.track, "role", "progressbar")
  setAttr(entry.track, "aria-label", label || t("focus.progress"))
  setAttr(entry.track, "aria-valuemin", "0")
  setAttr(entry.track, "aria-valuemax", String(max))
  setAttr(entry.track, "aria-valuenow", String(Math.round(value * 10) / 10))
  if (entry.bar.style) entry.bar.style.width = `${pct.toFixed(1)}%`
  return entry
}

function tabButtonKey(options) {
  return JSON.stringify(options.map((option) => [option.value, option.label]))
}

function activateTab(inst, entry, index) {
  const list = Array.isArray(entry.optionList) ? entry.optionList : []
  const option = list[index]
  if (option) inst.callHandler(entry.handler, [option.raw])
}

function wireTabKey(inst, entry, index) {
  return (event) => {
    if (!event || typeof event.key !== "string") return
    const list = Array.isArray(entry.optionList) ? entry.optionList : []
    const count = list.length
    if (count === 0) return
    let next = index
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % count
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + count) % count
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = count - 1
    else return
    if (typeof event.preventDefault === "function") event.preventDefault()
    activateTab(inst, entry, next)
    const target = entry.buttons[next]
    if (target && typeof target.focus === "function") target.focus()
  }
}

function buildTabs(inst, entry, options) {
  const doc = inst.doc
  const buttons = []
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index]
    const button = nodeOf(doc, "button", "iui-tab", option.label)
    button.setAttribute("type", "button")
    button.setAttribute("role", "tab")
    button.addEventListener("click", () => activateTab(inst, entry, index))
    button.addEventListener("keydown", wireTabKey(inst, entry, index))
    buttons.push(button)
  }
  entry.buttons = buttons
  entry.el.replaceChildren(...buttons)
  entry.signature = tabButtonKey(options)
}

function renderTabs(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const segmented = vnode.name !== "tabs"
  const entry = entryFor(inst, vnode.key, "tabs", doc, "div", `iui-tabs${segmented ? " is-segmented" : ""}`)
  entry.handler = props.onChange ?? props.onInput
  setAttr(entry.el, "role", "tablist")
  const label = fieldLabel(props)
  setAttr(entry.el, "aria-label", label === "" ? null : label)
  const options = controlOptions(props.tabs ?? props.options)
  entry.optionList = options
  const signature = tabButtonKey(options)
  if (entry.signature !== signature) buildTabs(inst, entry, options)
  const selected = selectedIndexOf(options, props.value)
  const active = selected >= 0 ? selected : 0
  const disabled = !iuiIsCallable(entry.handler)
  for (let index = 0; index < entry.buttons.length; index += 1) {
    const button = entry.buttons[index]
    const isActive = index === active
    setClass(button, `iui-tab${isActive ? " is-active" : ""}`)
    setAttr(button, "aria-selected", isActive ? "true" : "false")
    setAttr(button, "tabindex", isActive ? "0" : "-1")
    button.disabled = disabled
  }
  return entry
}

function accordionItemList(raw) {
  const items = []
  for (const item of arrayOf(raw).slice(0, ACCORDION_ITEM_LIMIT)) {
    if (Array.isArray(item)) {
      const title = iuiClip(iuiFormatValue(item[0] ?? "", IUI_LABEL_LIMIT), IUI_LABEL_LIMIT)
      const body = item[1] === undefined || item[1] === null ? "" : iuiClip(iuiFormatValue(item[1], 4000), 4000)
      if (title === "" && body === "") continue
      items.push({ title: title === "" ? t("tools.details") : title, body })
      continue
    }
    if (item !== null && typeof item === "object") {
      const title = iuiClip(iuiFormatValue(item.title ?? item.label ?? item.key ?? item.name ?? "", IUI_LABEL_LIMIT), IUI_LABEL_LIMIT)
      const rawBody = item.content ?? item.body ?? item.text ?? item.description ?? item.value ?? ""
      const body = rawBody === null || rawBody === undefined ? "" : iuiClip(iuiFormatValue(rawBody, 4000), 4000)
      if (title === "" && body === "") continue
      items.push({ title: title === "" ? t("tools.details") : title, body })
      continue
    }
    const title = iuiClip(iuiFormatValue(item ?? "", IUI_LABEL_LIMIT), IUI_LABEL_LIMIT)
    if (title !== "") items.push({ title, body: "" })
  }
  return items
}

function accordionItemAt(entry, doc, index) {
  if (!Array.isArray(entry.items)) entry.items = []
  let item = entry.items[index]
  if (!item) {
    const details = nodeOf(doc, "details", "iui-accordion")
    const summary = nodeOf(doc, "summary", "iui-accordion-summary")
    const icon = renderIconNode(doc, "chevron-down")
    const title = nodeOf(doc, "span", "iui-accordion-title")
    summary.appendChild(icon)
    summary.appendChild(title)
    const body = nodeOf(doc, "div", "iui-accordion-body")
    details.appendChild(summary)
    details.appendChild(body)
    item = {
      details,
      summary,
      title,
      body,
      mounted: [],
      fallback: nodeOf(doc, "p", "iui-accordion-empty", t("iui.no-content")),
      signature: "",
      desiredOpen: undefined,
    }
    entry.items[index] = item
  }
  return item
}

function renderAccordion(inst, vnode, renderNode, ctx) {
  const doc = inst.doc
  const props = vnode.props
  const entry = entryFor(inst, vnode.key, "accordion", doc, "div", "iui-accordion-group")
  entry.handler = props.onChange ?? props.onToggle
  entry.openProp = props.open
  const items = accordionItemList(props.items)
  const children = arrayOf(vnode.children)
  const specs = items.map((item) => ({ title: item.title, body: item.body, children: null }))
  if (children.length > 0) specs.push({ title: iuiClip(props.title ?? props.label ?? t("tools.details"), IUI_LABEL_LIMIT), body: null, children })
  if (specs.length === 0) specs.push({ title: iuiClip(props.title ?? props.label ?? t("tools.details"), IUI_LABEL_LIMIT), body: null, children: [] })
  const openAll = typeof props.open === "boolean" && entry.desiredOpen !== props.open
  if (openAll) entry.desiredOpen = props.open
  if (!Array.isArray(entry.items)) entry.items = []
  for (let index = specs.length; index < entry.items.length; index += 1) {
    const stale = entry.items[index]
    if (stale && stale.details.parentNode === entry.el) entry.el.removeChild(stale.details)
  }
  entry.items.length = specs.length
  const mountedItems = []
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]
    const item = accordionItemAt(entry, doc, index)
    if (!item.wired) {
      item.details.addEventListener("toggle", () => {
        if (!iuiIsCallable(entry.handler)) return
        const next = Boolean(item.details.open)
        if (typeof entry.openProp === "boolean" && next === entry.openProp) return
        inst.callHandler(entry.handler, [next])
      })
      item.wired = true
    }
    setText(item.title, spec.title)
    if (openAll) {
      item.details.open = props.open
      item.desiredOpen = props.open
    }
    if (spec.children !== null) {
      const targets = []
      for (const child of spec.children) {
        const rendered = renderNode(inst, child, ctx)
        if (rendered && rendered.el) targets.push(rendered.el)
      }
      if (targets.length === 0) targets.push(item.fallback)
      reconcileMounted(item.body, item, targets)
      item.signature = ""
    } else {
      const bodyText = spec.body === "" ? t("iui.no-content") : spec.body
      if (item.signature !== bodyText) {
        const nodes = []
        for (const line of bodyText.split("\n")) {
          const text = line.trim()
          if (text !== "") nodes.push(nodeOf(doc, "p", "iui-text", text))
        }
        if (nodes.length === 0) nodes.push(nodeOf(doc, "p", "iui-accordion-empty", t("iui.no-content")))
        item.body.replaceChildren(...nodes)
        item.mounted = []
        item.signature = bodyText
      }
    }
    mountedItems.push(item.details)
  }
  reconcileMounted(entry.el, entry, mountedItems)
  return entry
}

function kvShape(items) {
  const rows = []
  for (const item of arrayOf(items).slice(0, KV_LIMIT)) {
    if (Array.isArray(item)) {
      rows.push({
        label: iuiClip(iuiFormatValue(item[0] ?? "", IUI_LABEL_LIMIT), IUI_LABEL_LIMIT),
        value: displayValue(item[1], IUI_CELL_LIMIT),
        note: item[2] === undefined || item[2] === null ? "" : iuiClip(iuiFormatValue(item[2], 240), 240),
        tone: "neutral",
      })
      continue
    }
    if (item !== null && typeof item === "object") {
      rows.push({
        label: iuiClip(iuiFormatValue(item.label ?? item.key ?? item.name ?? "", IUI_LABEL_LIMIT), IUI_LABEL_LIMIT),
        value: displayValue(item.value ?? item.text ?? "", IUI_CELL_LIMIT),
        note: item.note === undefined || item.note === null ? "" : iuiClip(iuiFormatValue(item.note, 240), 240),
        tone: toneOf(item.tone, TONES, "neutral"),
      })
      continue
    }
    rows.push({ label: "", value: displayValue(item, IUI_CELL_LIMIT), note: "", tone: "neutral" })
  }
  return rows
}

function buildKeyValue(inst, entry, shape, columns) {
  const doc = inst.doc
  const nodes = []
  for (const row of shape.rows) {
    const wrap = nodeOf(doc, "div", "iui-kv-row")
    const label = nodeOf(doc, "dt", "iui-kv-label", row.label)
    const value = nodeOf(doc, "dd", `iui-kv-value is-${row.tone}`, row.value)
    wrap.appendChild(label)
    wrap.appendChild(value)
    if (row.note !== "") wrap.appendChild(nodeOf(doc, "span", "iui-kv-note", row.note))
    nodes.push(wrap)
  }
  entry.el.replaceChildren(...nodes)
  entry.signature = JSON.stringify([shape.rows, columns])
}

function renderExtraKeyValue(inst, vnode) {
  const props = vnode.props
  const columns = Math.round(numberArg(props.columns, 1))
  const safeColumns = Math.min(4, Math.max(1, columns))
  const entry = entryFor(inst, vnode.key, "keyvalue", inst.doc, "dl", "iui-keyvalue")
  setAttr(entry.el, "data-columns", String(safeColumns))
  const shape = { rows: kvShape(props.items) }
  const signature = JSON.stringify([shape.rows, safeColumns])
  if (entry.signature !== signature) buildKeyValue(inst, entry, shape, safeColumns)
  return entry
}

function listShape(items) {
  const rows = []
  for (const item of arrayOf(items).slice(0, LIST_LIMIT)) {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      const label = item.label ?? item.title ?? item.name ?? ""
      const value = item.value ?? item.text ?? ""
      const text = label !== "" && value !== "" && label !== value ? t("format.colon", [displayValue(label, 160), displayValue(value, IUI_CELL_LIMIT)]) : displayValue(label !== "" ? label : value, IUI_CELL_LIMIT)
      const note = item.note === undefined || item.note === null ? "" : iuiClip(iuiFormatValue(item.note, 240), 240)
      rows.push({ text, note, tone: toneOf(item.tone, TONES, "neutral") })
      continue
    }
    rows.push({ text: displayValue(item, IUI_CELL_LIMIT), note: "", tone: "neutral" })
  }
  return rows
}

function renderExtraList(inst, vnode) {
  const doc = inst.doc
  const ordered = vnode.props.ordered === true
  const entry = entryFor(inst, vnode.key, `list:${ordered}`, doc, ordered ? "ol" : "ul", "iui-list iui-items")
  const rows = listShape(vnode.props.items)
  const signature = JSON.stringify(rows)
  if (entry.signature === signature) return entry
  const nodes = []
  for (const row of rows) {
    const item = nodeOf(doc, "li", "iui-item")
    item.appendChild(nodeOf(doc, "span", "iui-item-text", row.text))
    if (row.note !== "") item.appendChild(nodeOf(doc, "span", "iui-item-note", row.note))
    nodes.push(item)
  }
  entry.el.replaceChildren(...nodes)
  entry.signature = signature
  return entry
}

function renderDivider(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "divider", doc, "div", "iui-divider")
  setAttr(entry.el, "role", "separator")
  if (!entry.text) {
    entry.text = nodeOf(doc, "span", "iui-divider-label")
    entry.el.appendChild(entry.text)
  }
  const label = iuiClip(vnode.props.label ?? "", IUI_LABEL_LIMIT)
  setText(entry.text, label)
  setHidden(entry.text, label === "")
  setClass(entry.el, label === "" ? "iui-divider" : "iui-divider has-label")
  return entry
}

function renderSpacer(inst, vnode) {
  const entry = entryFor(inst, vnode.key, "spacer", inst.doc, "div", "iui-spacer")
  const size = Math.min(8, Math.max(0, Math.round(numberArg(vnode.props.size, 2))))
  setData(entry.el, "data-size", String(size))
  setAttr(entry.el, "aria-hidden", "true")
  return entry
}

function renderLink(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const href = typeof props.href === "string" ? props.href.trim() : ""
  const safe = iuiSafeUrl(href)
  const entry = entryFor(inst, vnode.key, "link", doc, "a", safe ? "iui-link" : "iui-link is-invalid")
  if (safe) {
    setAttr(entry.el, "href", href)
    setAttr(entry.el, "target", "_blank")
    setAttr(entry.el, "rel", "noopener noreferrer")
    setAttr(entry.el, "aria-disabled", null)
  } else {
    setAttr(entry.el, "href", null)
    setAttr(entry.el, "target", null)
    setAttr(entry.el, "rel", null)
    setAttr(entry.el, "aria-disabled", "true")
  }
  if (Array.isArray(vnode.children) && vnode.children.length > 0) setInlineContent(entry.el, doc, vnode.children)
  else setText(entry.el, iuiClip(props.label ?? href, 200))
  return entry
}

function renderExtraCodeBlock(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "codeblock", doc, "pre", `iui-codeblock iui-codeblock-block${vnode.props.wrap === true ? " is-wrap" : ""}`)
  if (!entry.code) {
    entry.gutter = nodeOf(doc, "span", "iui-codeblock-gutter")
    entry.gutter.setAttribute("aria-hidden", "true")
    entry.code = nodeOf(doc, "code", "iui-codeblock-code")
    entry.el.appendChild(entry.gutter)
    entry.el.appendChild(entry.code)
  }
  const language = typeof vnode.props.language === "string" ? iuiClip(vnode.props.language, 32) : typeof vnode.props.lang === "string" ? iuiClip(vnode.props.lang, 32) : ""
  setAttr(entry.el, "data-language", language === "" ? null : language)
  const text = iuiClip(vnode.props.text ?? vnode.props.code ?? "", 20000)
  setText(entry.code, text)
  setText(entry.gutter, codeLineNumbers(text))
  return entry
}

function svgShape(doc, tag, className, attrs) {
  const node = svgOf(doc, tag)
  setClass(node, className)
  for (const key of Object.keys(attrs)) setAttr(node, key, attrs[key])
  return node
}

function renderAsyncImage(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "asyncimage", doc, "figure", "iui-async-image")
  if (!entry.svg) {
    entry.svg = svgOf(doc, "svg")
    setClass(entry.svg, "iui-async-image-svg")
    setAttr(entry.svg, "viewBox", "0 0 640 360")
    setAttr(entry.svg, "role", "img")
    const bg = svgShape(doc, "rect", "iui-async-bg", { x: "0", y: "0", width: "640", height: "360", rx: "16" })
    const sun = svgShape(doc, "circle", "iui-async-sun", { cx: "468", cy: "104", r: "44" })
    const back = svgShape(doc, "path", "iui-async-hill is-back", { d: "M 0 280 L 168 152 L 292 256 L 420 172 L 640 300 L 640 360 L 0 360 Z" })
    const front = svgShape(doc, "path", "iui-async-hill", { d: "M 0 320 L 132 228 L 286 312 L 448 232 L 640 336 L 640 360 L 0 360 Z" })
    entry.svg.appendChild(bg)
    entry.svg.appendChild(sun)
    entry.svg.appendChild(back)
    entry.svg.appendChild(front)
    entry.el.appendChild(entry.svg)
  }
  const query = iuiClip(vnode.props.query ?? "", 160)
  setAttr(entry.svg, "aria-label", query === "" ? t("iui.image-placeholder") : t("iui.image-placeholder-0", [query]))
  return entry
}

function renderSpinner(inst, vnode) {
  const doc = inst.doc
  const size = vnode.props.size === "sm" || vnode.props.size === "lg" ? vnode.props.size : "md"
  const entry = entryFor(inst, vnode.key, "spinner", doc, "div", `iui-spinner is-${size}`)
  setAttr(entry.el, "role", "status")
  if (!entry.glyph) {
    entry.glyph = nodeOf(doc, "span", "iui-spinner-glyph")
    entry.label = nodeOf(doc, "span", "iui-spinner-label")
    entry.el.appendChild(entry.glyph)
    entry.el.appendChild(entry.label)
  }
  const label = iuiClip(vnode.props.label ?? t("iui.loading"), 120)
  setText(entry.label, label)
  setAttr(entry.el, "aria-label", label)
  return entry
}

function renderSkeleton(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "skeleton", doc, "div", "iui-skeleton")
  setAttr(entry.el, "aria-hidden", "true")
  const lines = Math.min(8, Math.max(1, Math.round(numberArg(vnode.props.lines, 3))))
  if (entry.lines !== lines) {
    const nodes = []
    for (let index = 0; index < lines; index += 1) nodes.push(nodeOf(doc, "div", "iui-skeleton-line"))
    entry.el.replaceChildren(...nodes)
    entry.lines = lines
  }
  return entry
}

function radioGroupName(inst, vnode) {
  const custom = typeof vnode.props.name === "string" ? iuiClip(vnode.props.name, 60) : ""
  if (custom !== "") return `iui-radio-${custom.replace(/[^A-Za-z0-9_-]/g, "-")}`
  const key = String(vnode.key ?? "").replace(/[^A-Za-z0-9_-]/g, "-")
  return `iui-radio-${inst.id ?? "inst"}-${key}`
}

function buildRadioOptions(inst, entry, options, name) {
  const doc = inst.doc
  entry.inputs = []
  const nodes = []
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index]
    const row = nodeOf(doc, "label", "iui-radio-option")
    const input = nodeOf(doc, "input", "iui-radio")
    input.setAttribute("type", "radio")
    input.setAttribute("name", name)
    input.setAttribute("value", option.value)
    input.addEventListener("change", () => {
      if (!input.checked) return
      const list = Array.isArray(entry.optionList) ? entry.optionList : []
      const current = list[index]
      if (current) inst.callHandler(entry.handler, [current.raw])
    })
    const text = nodeOf(doc, "span", "iui-radio-label", option.label)
    row.appendChild(input)
    row.appendChild(text)
    nodes.push(row)
    entry.inputs.push({ input, option })
  }
  entry.optionsWrap.replaceChildren(...nodes)
  entry.signature = tabButtonKey(options)
}

function renderRadioGroup(inst, vnode) {
  const doc = inst.doc
  const props = vnode.props
  const entry = entryFor(inst, vnode.key, "radiogroup", doc, "fieldset", "iui-field iui-radio-group")
  if (!entry.legend) {
    entry.legend = nodeOf(doc, "legend", "iui-label")
    entry.optionsWrap = nodeOf(doc, "div", "iui-radio-options")
    entry.el.appendChild(entry.legend)
    entry.el.appendChild(entry.optionsWrap)
  }
  setHidden(entry.legend, false)
  entry.handler = props.onChange ?? props.onInput
  const label = fieldLabel(props)
  setText(entry.legend, label)
  setHidden(entry.legend, label === "")
  setAttr(entry.el, "role", "radiogroup")
  setAttr(entry.el, "aria-label", label || t("focus.options"))
  const options = controlOptions(props.options)
  entry.optionList = options
  const name = radioGroupName(inst, vnode)
  if (entry.signature !== tabButtonKey(options) || entry.groupName !== name) {
    entry.groupName = name
    buildRadioOptions(inst, entry, options, name)
  }
  const selected = selectedIndexOf(options, props.value)
  const disabled = !iuiIsCallable(entry.handler)
  for (let index = 0; index < entry.inputs.length; index += 1) {
    const input = entry.inputs[index].input
    input.checked = index === selected
    input.disabled = disabled
  }
  return entry
}

export function renderExtra(inst, vnode, renderNode, ctx) {
  const name = vnode.name
  if (name === "badge") return renderBadge(inst, vnode)
  if (name === "caption") return renderCaption(inst, vnode)
  if (name === "label") return renderLabel(inst, vnode)
  if (name === "alert" || name === "callout") return renderAlert(inst, vnode, renderNode, ctx)
  if (name === "progress") return renderProgress(inst, vnode)
  if (name === "tabs" || name === "segmented" || name === "segmented-control") return renderTabs(inst, vnode)
  if (name === "accordion" || name === "expand") return renderAccordion(inst, vnode, renderNode, ctx)
  if (name === "keyvalue") return renderExtraKeyValue(inst, vnode)
  if (name === "list") return renderExtraList(inst, vnode)
  if (name === "divider") return renderDivider(inst, vnode)
  if (name === "spacer") return renderSpacer(inst, vnode)
  if (name === "link") return renderLink(inst, vnode)
  if (name === "codeblock") return renderExtraCodeBlock(inst, vnode)
  if (name === "asyncimage") return renderAsyncImage(inst, vnode)
  if (name === "spinner") return renderSpinner(inst, vnode)
  if (name === "skeleton") return renderSkeleton(inst, vnode)
  if (name === "radiogroup" || name === "radio-group") return renderRadioGroup(inst, vnode)
  return null
}
