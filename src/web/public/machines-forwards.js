import { t } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { copyText } from "./clipboard.js"
import { el, fill } from "./web-utils.js"
import { isRemoteMachine, normalizeForward, normalizeMachine } from "./machine-common.js"

const FORWARD_STATES = ["stopped", "starting", "running", "error"]
const FORWARD_POLL_MS = 2500

function forwardStateOf(forward) {
  const state = forward && forward.runtime && typeof forward.runtime.state === "string" ? forward.runtime.state : "stopped"
  return FORWARD_STATES.includes(state) ? state : "stopped"
}

function localAddressOf(forward) {
  return `127.0.0.1:${forward.localPort}`
}

function targetAddressOf(forward) {
  const host = typeof forward.targetHost === "string" && forward.targetHost !== "" ? forward.targetHost : "127.0.0.1"
  const shown = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return `${shown}:${forward.targetPort}`
}

function forwardNameOf(forward) {
  if (typeof forward.label === "string" && forward.label !== "") return forward.label
  if (forward.targetPort > 0) return targetAddressOf(forward)
  return localAddressOf(forward)
}

function forwardsPathOf(machineId) {
  return `${MACHINES_API}/${encodeURIComponent(machineId)}/forwards`
}

function portOf(text) {
  if (!/^\d{1,5}$/.test(text)) return null
  const value = Number.parseInt(text, 10)
  return value >= 1 && value <= 65535 ? value : null
}

export function machineForwardsSection(state, options = {}) {
  return new ForwardsPanel(state, options).section
}

class ForwardsPanel {
  constructor(state, options = {}) {
    this.state = state
    this.refreshAudit = typeof options.refreshAudit === "function" ? options.refreshAudit : () => {}
    this.isActive = typeof options.isActive === "function" ? options.isActive : () => true
    this.section = el("section", "machine-detail-section machine-forwards")
    this.section.id = "machine-forwards"
    const head = el("div", "machine-forwards-head")
    head.append(el("h3", "machine-detail-section-title", t("machines.forwards")))
    this.addButton = el("button", "machine-btn machine-forward-add", t("machines.forward-add"))
    this.addButton.type = "button"
    head.append(this.addButton)
    this.error = el("p", "panel-note is-fail machine-forwards-error")
    this.error.setAttribute("role", "alert")
    this.error.hidden = true
    this.listHost = el("div", "machine-forwards-list-host")
    this.formHost = el("div", "machine-forwards-form-host")
    const note = el("div", "machine-detail-note", t("machines.forward-note"))
    this.section.append(head, this.error, this.listHost, this.formHost, note)
    this.ui = { busy: false, mode: "", editId: "", form: null }
    this.pollTimer = null
    this.pollStopped = false
    this.pollInflight = false
    this.stopPolling = this.stopPolling.bind(this)
    this.addButton.addEventListener("click", () => this.openForm("add"))
    this.section.stopForwardsPolling = this.stopPolling
    this.renderList()
    this.schedulePoll()
  }

  currentForwards() {
    return Array.isArray(this.state.machine && this.state.machine.forwards) ? this.state.machine.forwards : []
  }

  setForwards(next) {
    if (!this.state.machine) return
    this.state.machine = { ...this.state.machine, forwards: Array.isArray(next) ? next : [] }
  }

  setError(text) {
    const message = typeof text === "string" ? text : ""
    this.error.textContent = message
    this.error.hidden = message === ""
  }

  connected() {
    if (this.isActive() === false) return false
    if (this.section.isConnected === false) return false
    if (typeof document !== "undefined" && typeof document.contains === "function" && !document.contains(this.section)) return false
    return true
  }

  syncFormBusy() {
    if (!this.ui.form) return
    this.ui.form.save.disabled = this.ui.busy
    this.ui.form.cancel.disabled = this.ui.busy
    this.ui.form.auto.disabled = this.ui.busy
  }

  markBusy(busy) {
    this.ui.busy = busy === true
    this.addButton.disabled = this.ui.busy
    this.syncFormBusy()
  }

  forwardPath(forwardId) {
    return `${forwardsPathOf(this.state.id)}/${encodeURIComponent(forwardId)}`
  }

  updateForward(id, view) {
    const normalized = normalizeForward(view)
    if (!normalized) return
    const forwards = this.currentForwards()
    const at = forwards.findIndex((item) => item.id === id)
    if (at < 0) this.setForwards([...forwards, normalized])
    else this.setForwards(forwards.map((item, index) => (index === at ? normalized : item)))
  }

  closeForm() {
    this.ui.mode = ""
    this.ui.editId = ""
    this.ui.form = null
    fill(this.formHost, [])
  }

  inputNode(className, label, value, placeholder, numeric) {
    const input = el("input", `machines-input ${className}`)
    input.type = "text"
    input.autocomplete = "off"
    input.spellcheck = false
    input.value = value
    input.setAttribute("aria-label", label)
    if (placeholder) input.placeholder = placeholder
    if (numeric) input.setAttribute("inputmode", "numeric")
    return input
  }

  fieldNode(label, control) {
    const field = el("div", "machine-forward-field")
    field.append(el("span", "machine-forward-field-label", label), control)
    return field
  }

  initialOf(mode, forward) {
    if (mode === "edit" && forward) {
      return {
        label: forward.label || "",
        localPort: String(forward.localPort),
        targetHost: forward.targetHost || "127.0.0.1",
        targetPort: String(forward.targetPort),
        autoStart: forward.autoStart === true,
      }
    }
    return { label: "", localPort: "", targetHost: "127.0.0.1", targetPort: "", autoStart: false }
  }

  formFields(initial) {
    const labelInput = this.inputNode("machine-forward-label", t("machines.forward-label"), initial.label, "")
    const localInput = this.inputNode("machine-forward-local-port", t("machines.forward-local-port"), initial.localPort, t("machines.forward-local-port-hint"), true)
    const autoButton = el("button", "machine-btn machine-btn-quiet machine-forward-auto-port", t("machines.forward-auto-port"))
    autoButton.type = "button"
    autoButton.addEventListener("click", () => {
      localInput.value = ""
      if (typeof localInput.focus === "function") localInput.focus()
    })
    const localRow = el("div", "machine-forward-local-row")
    localRow.append(localInput, autoButton)
    const hostInput = this.inputNode("machine-forward-target-host", t("machines.forward-target-host"), initial.targetHost, "")
    const portInput = this.inputNode("machine-forward-target-port", t("machines.forward-target-port"), initial.targetPort, "", true)
    const autoLabel = el("label", "machine-forward-check")
    const autoInput = el("input", "machine-forward-auto-start machine-forward-checkbox-input")
    autoInput.type = "checkbox"
    autoInput.checked = initial.autoStart
    autoInput.setAttribute("aria-label", t("machines.forward-autostart"))
    autoLabel.append(autoInput, el("span", "machine-forward-check-text", t("machines.forward-autostart")))
    const fields = el("div", "machine-forward-fields")
    fields.append(
      this.fieldNode(t("machines.forward-label"), labelInput),
      this.fieldNode(t("machines.forward-local-port"), localRow),
      this.fieldNode(t("machines.forward-target-host"), hostInput),
      this.fieldNode(t("machines.forward-target-port"), portInput),
      autoLabel,
    )
    return { fields, inputs: { labelInput, localInput, hostInput, portInput, autoInput }, autoButton }
  }

  openForm(mode, forward) {
    if (this.ui.busy) return
    this.setError("")
    this.ui.mode = mode
    this.ui.editId = mode === "edit" && forward ? forward.id : ""
    const initial = this.initialOf(mode, forward)
    const form = el("form", "machine-forward-form")
    form.setAttribute("novalidate", "")
    form.setAttribute("aria-label", mode === "edit" ? t("machines.forward-edit") : t("machines.forward-add"))
    const { fields, inputs, autoButton } = this.formFields(initial)
    const actionsRow = el("div", "machine-forward-form-actions")
    const cancel = el("button", "machine-btn machine-forward-cancel", t("machines.forward-cancel"))
    cancel.type = "button"
    cancel.addEventListener("click", () => {
      if (this.ui.busy) return
      this.setError("")
      this.closeForm()
    })
    const save = el("button", "machine-btn machine-btn-primary machine-forward-save", t("machines.forward-save"))
    save.type = "submit"
    actionsRow.append(cancel, save)
    form.append(fields, actionsRow)
    form.addEventListener("submit", (event) => {
      event.preventDefault()
      void this.submitForm(inputs)
    })
    this.ui.form = { save, cancel, auto: autoButton }
    fill(this.formHost, [form])
  }

  async submitForm(fields) {
    if (this.ui.busy) return
    const label = fields.labelInput.value.trim()
    const localText = fields.localInput.value.trim()
    let localPort = "auto"
    if (localText !== "" && localText.toLowerCase() !== "auto") {
      const parsedLocal = portOf(localText)
      if (parsedLocal === null) {
        this.setError(t("machines.forward-port-invalid"))
        if (typeof fields.localInput.focus === "function") fields.localInput.focus()
        return
      }
      localPort = parsedLocal
    }
    const targetPort = portOf(fields.portInput.value.trim())
    if (targetPort === null) {
      this.setError(t("machines.forward-port-invalid"))
      if (typeof fields.portInput.focus === "function") fields.portInput.focus()
      return
    }
    const targetHost = fields.hostInput.value.trim() || "127.0.0.1"
    const autoStart = fields.autoInput.checked === true
    const editing = this.ui.mode === "edit"
    const editId = this.ui.editId
    this.markBusy(true)
    this.setError("")
    try {
      const body = { label, localPort, targetHost, targetPort, autoStart }
      if (editing) {
        const view = await request(this.forwardPath(editId), { method: "PATCH", body })
        if (!this.connected()) return
        this.markBusy(false)
        this.updateForward(editId, view)
      } else {
        const view = await request(forwardsPathOf(this.state.id), { method: "POST", body })
        if (!this.connected()) return
        this.markBusy(false)
        const normalized = normalizeForward(view)
        if (normalized) this.setForwards([...this.currentForwards(), normalized])
      }
      this.closeForm()
      this.renderList()
      this.refreshAudit()
    } catch (caught) {
      if (!this.connected()) return
      this.markBusy(false)
      this.setError(t("machines.forward-failed-0", [messageOf(caught)]))
    }
  }

  async runAction(action, forwardId) {
    if (this.ui.busy) return
    this.markBusy(true)
    this.setError("")
    this.renderList()
    try {
      const view = await request(`${this.forwardPath(forwardId)}/${action}`, { method: "POST" })
      if (!this.connected()) return
      this.markBusy(false)
      this.updateForward(forwardId, view)
      this.renderList()
      this.refreshAudit()
    } catch (caught) {
      if (!this.connected()) return
      this.markBusy(false)
      this.setError(t("machines.forward-failed-0", [messageOf(caught)]))
      this.renderList()
    }
  }

  async toggleAutoStart(forwardId, checked) {
    if (this.ui.busy) return
    this.markBusy(true)
    this.setError("")
    try {
      const view = await request(this.forwardPath(forwardId), { method: "PATCH", body: { autoStart: checked } })
      if (!this.connected()) return
      this.markBusy(false)
      this.updateForward(forwardId, view)
      this.renderList()
      this.refreshAudit()
    } catch (caught) {
      if (!this.connected()) return
      this.markBusy(false)
      this.setError(t("machines.forward-failed-0", [messageOf(caught)]))
      this.renderList()
    }
  }

  async removeForward(forwardId) {
    if (this.ui.busy) return
    this.markBusy(true)
    this.setError("")
    this.renderList()
    try {
      await request(this.forwardPath(forwardId), { method: "DELETE" })
      if (!this.connected()) return
      this.markBusy(false)
      if (this.ui.editId === forwardId) this.closeForm()
      this.setForwards(this.currentForwards().filter((item) => item.id !== forwardId))
      this.renderList()
      this.refreshAudit()
    } catch (caught) {
      if (!this.connected()) return
      this.markBusy(false)
      this.setError(t("machines.forward-failed-0", [messageOf(caught)]))
      this.renderList()
    }
  }

  async copyLocal(text) {
    if (this.ui.busy) return
    const result = await copyText(text)
    if (!this.connected()) return
    if (result && result.ok) {
      this.setError("")
      toast(t("machines.forward-copied"))
      return
    }
    this.setError(t("machines.forward-copy-failed"))
  }

  rowMain(nameText, runtimeState) {
    const main = el("div", "machine-forward-main")
    const name = el("span", "machine-forward-name", nameText)
    name.title = nameText
    const stateNode = el("span", "machine-forward-state")
    stateNode.dataset.state = runtimeState
    const dot = el("span", "machine-forward-state-dot")
    dot.setAttribute("aria-hidden", "true")
    stateNode.append(dot, document.createTextNode(t(`machines.forward-state-${runtimeState}`)))
    main.append(name, stateNode)
    return main
  }

  rowActions(forward, runtimeState, localText) {
    const actions = el("div", "machine-forward-actions")
    const autoLabel = el("label", "machine-forward-autostart-label")
    const auto = el("input", "machine-forward-autostart machine-forward-checkbox-input")
    auto.type = "checkbox"
    auto.checked = forward.autoStart === true
    auto.disabled = this.ui.busy
    auto.setAttribute("aria-label", t("machines.forward-autostart"))
    auto.addEventListener("change", () => {
      auto.disabled = true
      void this.toggleAutoStart(forward.id, auto.checked)
    })
    autoLabel.append(auto, el("span", "machine-forward-autostart-text", t("machines.forward-autostart")))
    const start = el("button", "machine-btn machine-forward-start", t("machines.forward-start"))
    start.type = "button"
    start.disabled = this.ui.busy || runtimeState === "starting" || runtimeState === "running"
    start.hidden = runtimeState === "starting" || runtimeState === "running"
    start.addEventListener("click", () => void this.runAction("start", forward.id))
    const stop = el("button", "machine-btn machine-forward-stop", t("machines.forward-stop"))
    stop.type = "button"
    stop.disabled = this.ui.busy || (runtimeState !== "starting" && runtimeState !== "running")
    stop.hidden = runtimeState !== "starting" && runtimeState !== "running"
    stop.addEventListener("click", () => void this.runAction("stop", forward.id))
    const copy = el("button", "machine-btn machine-btn-quiet machine-forward-copy", t("machines.forward-copy"))
    copy.type = "button"
    copy.disabled = this.ui.busy
    copy.setAttribute("aria-label", t("machines.forward-copy-aria", [localText]))
    copy.addEventListener("click", () => void this.copyLocal(localText))
    const edit = el("button", "machine-btn machine-btn-quiet machine-forward-edit", t("machines.forward-edit"))
    edit.type = "button"
    edit.disabled = this.ui.busy
    edit.addEventListener("click", () => this.openForm("edit", forward))
    const remove = el("button", "machine-btn machine-btn-danger machine-forward-delete", t("machines.forward-delete"))
    remove.type = "button"
    remove.disabled = this.ui.busy
    remove.addEventListener("click", () => void this.removeForward(forward.id))
    actions.append(autoLabel, start, stop, copy, edit, remove)
    return actions
  }

  forwardRow(forward) {
    const row = el("li", "machine-forward-row")
    row.dataset.forwardId = forward.id
    const nameText = forwardNameOf(forward)
    const localText = localAddressOf(forward)
    const targetText = targetAddressOf(forward)
    const runtimeState = forwardStateOf(forward)
    const main = this.rowMain(nameText, runtimeState)
    const addresses = el("div", "machine-forward-addresses")
    const local = el("span", "machine-forward-local", localText)
    local.title = localText
    const target = el("span", "machine-forward-target", targetText)
    target.title = targetText
    addresses.append(local, target)
    const runtimeError = forward.runtime && typeof forward.runtime.lastError === "string" ? forward.runtime.lastError.trim() : ""
    const errorNode = el("p", "machine-forward-error", runtimeError)
    errorNode.setAttribute("role", "alert")
    errorNode.hidden = runtimeError === ""
    const actions = this.rowActions(forward, runtimeState, localText)
    row.append(main, addresses, errorNode, actions)
    return row
  }

  renderList() {
    const forwards = this.currentForwards()
    if (forwards.length === 0) {
      fill(this.listHost, [el("p", "panel-empty machine-forwards-empty", t("machines.forward-empty"))])
      return
    }
    const list = el("ul", "machine-forwards-list")
    for (const forward of forwards) list.append(this.forwardRow(forward))
    fill(this.listHost, [list])
  }

  stopPolling() {
    this.pollStopped = true
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  canPoll() {
    if (this.pollStopped) return false
    if (!this.connected()) return false
    if (!this.state.machine || this.state.machine.kind !== "ssh" || !isRemoteMachine(this.state.machine)) return false
    return true
  }

  schedulePoll() {
    if (this.pollTimer !== null || this.pollStopped) return
    if (!this.state.machine || this.state.machine.kind !== "ssh" || !isRemoteMachine(this.state.machine)) return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.pollOnce()
    }, FORWARD_POLL_MS)
    if (this.pollTimer && typeof this.pollTimer.unref === "function") this.pollTimer.unref()
  }

  async pollOnce() {
    if (!this.canPoll()) {
      this.stopPolling()
      return
    }
    if (this.pollInflight) {
      this.schedulePoll()
      return
    }
    this.pollInflight = true
    try {
      const raw = await request(`${MACHINES_API}/${encodeURIComponent(this.state.id)}`)
      if (!this.canPoll()) {
        this.stopPolling()
        return
      }
      const machine = normalizeMachine(raw)
      const next = machine.forwards
      if (JSON.stringify(next) !== JSON.stringify(this.currentForwards())) {
        this.setForwards(next)
        this.renderList()
      }
    } catch {}
    finally {
      this.pollInflight = false
      if (this.canPoll()) this.schedulePoll()
      else this.stopPolling()
    }
  }
}
