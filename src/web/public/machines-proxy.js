import { t } from "./i18n.js"
import { el } from "./web-utils.js"

const PROXY_TYPES = ["none", "jump", "command", "socks5"]

function textOf(value) {
  return typeof value === "string" ? value.trim() : ""
}

function objectOf(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {}
}

export function proxyTypeOf(value) {
  return PROXY_TYPES.includes(value) ? value : "none"
}

export function blankProxyFields() {
  return {
    proxyType: "none",
    proxyJump: "",
    proxyCommand: "",
    socks5Host: "",
    socks5Port: "1080",
    socks5Username: "",
    socks5Password: "",
    socks5HasPassword: false,
  }
}

export function normalizeProxy(raw) {
  const value = objectOf(raw)
  const type = textOf(value.type)
  if (type === "jump") {
    const jump = textOf(value.jump)
    if (jump === "") return undefined
    return { type: "jump", jump }
  }
  if (type === "command") {
    const command = textOf(value.command)
    if (command === "") return undefined
    return { type: "command", command }
  }
  if (type === "socks5") {
    const host = textOf(value.host)
    if (host === "") return undefined
    const rawPort = typeof value.port === "number" && Number.isFinite(value.port)
      ? Math.trunc(value.port)
      : Number.parseInt(textOf(value.port), 10)
    const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 1080
    const username = textOf(value.username)
    return {
      type: "socks5",
      host,
      port,
      ...(username === "" ? {} : { username }),
      hasPassword: value.hasPassword === true,
    }
  }
  return undefined
}

export function proxyFieldsFrom(proxy) {
  const fields = blankProxyFields()
  const normalized = normalizeProxy(proxy)
  if (!normalized) return fields
  fields.proxyType = normalized.type
  if (normalized.type === "jump") fields.proxyJump = normalized.jump
  else if (normalized.type === "command") fields.proxyCommand = normalized.command
  else {
    fields.socks5Host = normalized.host
    fields.socks5Port = String(normalized.port)
    fields.socks5Username = normalized.username || ""
    fields.socks5HasPassword = normalized.hasPassword === true
  }
  return fields
}

export function proxyPayload(fields) {
  const value = fields && typeof fields === "object" ? fields : {}
  const type = proxyTypeOf(value.proxyType)
  if (type === "jump") return { type: "jump", jump: String(value.proxyJump ?? "").trim() }
  if (type === "command") return { type: "command", command: String(value.proxyCommand ?? "").trim() }
  if (type === "socks5") {
    const username = String(value.socks5Username ?? "").trim()
    const password = String(value.socks5Password ?? "")
    const portText = String(value.socks5Port ?? "").trim()
    const port = /^\d+$/.test(portText) ? Number.parseInt(portText, 10) : Number.NaN
    return {
      type: "socks5",
      host: String(value.socks5Host ?? "").trim(),
      port,
      ...(username === "" ? {} : { username }),
      ...(password === "" ? {} : { password }),
    }
  }
  return undefined
}

export function proxyProblem(fields) {
  const value = fields && typeof fields === "object" ? fields : {}
  const type = proxyTypeOf(value.proxyType)
  if (type === "jump" && String(value.proxyJump ?? "").trim() === "") return t("machines.proxy-invalid-jump")
  if (type === "command" && String(value.proxyCommand ?? "").trim() === "") return t("machines.proxy-invalid-command")
  if (type === "socks5") {
    if (String(value.socks5Host ?? "").trim() === "") return t("machines.proxy-invalid-socks-host")
    const portText = String(value.socks5Port ?? "").trim()
    const port = /^\d+$/.test(portText) ? Number.parseInt(portText, 10) : Number.NaN
    if (!Number.isInteger(port) || port < 1 || port > 65535) return t("machines.proxy-invalid-socks-port")
  }
  return ""
}

function proxyInput(className, value, ariaLabel, placeholder) {
  const input = el("input", `machines-input ${className}`)
  input.type = "text"
  input.value = value
  input.autocomplete = "off"
  input.spellcheck = false
  input.setAttribute("aria-label", ariaLabel)
  if (placeholder) input.placeholder = placeholder
  return input
}

function proxyField(labelClass, labelText, control, hintText) {
  const field = el("label", "machine-wizard-field")
  field.append(el("span", labelClass, labelText), control)
  if (hintText) field.append(el("span", "machine-wizard-hint", hintText))
  return field
}

function setHidden(node, hidden) {
  node.hidden = hidden
  node.style.display = hidden ? "none" : ""
}

function syncProxyVisibility(wrapper, select, fields) {
  const current = proxyTypeOf(select.value)
  wrapper.dataset.proxyType = current
  const jumpVisible = current === "jump"
  const commandVisible = current === "command"
  const socksVisible = current === "socks5"
  setHidden(fields.jumpField, !jumpVisible)
  setHidden(fields.commandField, !commandVisible)
  setHidden(fields.socksField, !socksVisible)
  setHidden(fields.jump, !jumpVisible)
  setHidden(fields.command, !commandVisible)
  setHidden(fields.host, !socksVisible)
  setHidden(fields.port, !socksVisible)
  setHidden(fields.username, !socksVisible)
  setHidden(fields.password, !socksVisible)
}

export function createProxySection(options) {
  const opts = options && typeof options === "object" ? options : {}
  const variant = opts.variant === "edit" ? "edit" : "wizard"
  const labelClass = variant === "edit" ? "machine-edit-field" : "machine-wizard-label"
  const fields = opts.fields && typeof opts.fields === "object" ? opts.fields : {}
  const type = proxyTypeOf(fields.proxyType)
  const section = el("div", "machine-proxy-section machine-wizard-field")
  const select = el("select", "machines-input machines-select machine-proxy-type")
  select.setAttribute("aria-label", t("machines.proxy"))
  for (const [value, key] of [["none", "machines.proxy-none"], ["jump", "machines.proxy-jump"], ["command", "machines.proxy-command"], ["socks5", "machines.proxy-socks5"]]) {
    const option = el("option", null, t(key))
    option.value = value
    select.append(option)
  }
  select.value = type
  const jump = proxyInput("machine-proxy-jump", String(fields.proxyJump ?? ""), t("machines.proxy-jump-label"), t("machines.proxy-jump-placeholder"))
  const command = proxyInput("machine-proxy-command", String(fields.proxyCommand ?? ""), t("machines.proxy-command-label"), t("machines.proxy-command-placeholder"))
  const host = proxyInput("machine-proxy-socks-host", String(fields.socks5Host ?? ""), t("machines.proxy-socks-host"), t("machines.proxy-socks-host-placeholder"))
  const port = proxyInput("machine-proxy-socks-port", String(fields.socks5Port ?? "1080"), t("machines.proxy-socks-port"), "1080")
  const username = proxyInput("machine-proxy-socks-username", String(fields.socks5Username ?? ""), t("machines.proxy-socks-username"), "")
  const password = proxyInput("machine-proxy-socks-password", String(fields.socks5Password ?? ""), t("machines.proxy-socks-password"), fields.socks5HasPassword === true ? t("machines.proxy-socks-password-saved") : "")
  password.type = "password"
  const jumpField = proxyField(labelClass, t("machines.proxy-jump-label"), jump, t("machines.proxy-jump-hint"))
  const commandField = proxyField(labelClass, t("machines.proxy-command-label"), command, t("machines.proxy-command-hint"))
  const socksGrid = el("div", "machine-wizard-grid")
  socksGrid.append(
    proxyField(labelClass, t("machines.proxy-socks-host"), host, ""),
    proxyField(labelClass, t("machines.proxy-socks-port"), port, ""),
  )
  const socksField = el("div", "machine-wizard-field machine-proxy-socks")
  socksField.append(
    socksGrid,
    proxyField(labelClass, t("machines.proxy-socks-username"), username, ""),
    proxyField(labelClass, t("machines.proxy-socks-password"), password, ""),
    el("span", "machine-wizard-hint machine-proxy-socks-hint", t("machines.proxy-socks-hint")),
  )
  const wrapper = el("div", "machine-proxy-fields")
  wrapper.append(jumpField, commandField, socksField)
  const syncVisibility = () => syncProxyVisibility(wrapper, select, {
    jumpField, commandField, socksField, jump, command, host, port, username,
    password,
  })
  select.addEventListener("change", () => {
    const current = proxyTypeOf(select.value)
    if (typeof opts.onTypeChange === "function") opts.onTypeChange(current)
    syncVisibility()
  })
  for (const [key, node] of [["proxyJump", jump], ["proxyCommand", command], ["socks5Host", host], ["socks5Port", port], ["socks5Username", username], ["socks5Password", password]]) {
    node.addEventListener("input", () => {
      if (typeof opts.onInput === "function") opts.onInput(key, node.value)
    })
  }
  syncVisibility()
  section.append(el("span", labelClass, t("machines.proxy")), select, wrapper)
  const controls = {
    proxyType: select,
    proxyJump: jump,
    proxyCommand: command,
    socks5Host: host,
    socks5Port: port,
    socks5Username: username,
    socks5Password: password,
  }
  return { node: section, controls, select, wrapper, syncVisibility }
}
