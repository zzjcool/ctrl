import { t, onLocaleChange } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { findDuplicateMachine, normalizeMachine, parseTagInput } from "./machine-common.js"
import { blankSshImport, blankSshImportFields, clearSensitiveSshImport, privateKeyFilePicker, sshConfigIdentityPicker, sshConfigKeyLabel, sshImportSection, syncPrivateKeyFileVisibility } from "./machines-ssh-import.js"
import { fetchLocalSshStatus, fetchSshAgentStatus, localSshHintText, sshAgentHintText, stepTone, stepWord } from "./machines-format.js"
import { el, fill } from "./web-utils.js"
import { draftPayload, draftTestPanel, machineErrorDetail, matchesConfirmed, requestDraftTest } from "./machines-draft-test.js"
import { blankProxyFields, createProxySection, proxyPayload, proxyProblem, proxyTypeOf } from "./machines-proxy.js"

let STEP_LABELS = [
  ["1", t("machines.connection")],
  ["2", t("machines.test-host-key")],
  ["3", t("machines.probe")],
]
onLocaleChange(() => { STEP_LABELS = [
  ["1", t("machines.connection")],
  ["2", t("machines.test-host-key")],
  ["3", t("machines.probe")],
] })

function blankState() {
  return {
    step: 1,
    form: {
      name: "",
      host: "",
      port: "22",
      username: "",
      authType: "local",
      authChoice: "",
      privateKey: "",
      tags: "",
      ...blankProxyFields(),
      ...blankSshImportFields(),
    },
    sshImport: blankSshImport(),
    machine: null,
    test: null,
    probe: null,
    trust: null,
    busy: "",
    error: "",
    status: "",
    probeFor: "",
    draftTest: { result: null, error: "", seq: 0, confirmed: null },
    draftAbort: null,
    agentStatus: null,
    localSshStatus: null,
    closed: false,
    refs: {},
  }
}

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function machinePath(id) {
  return `${MACHINES_API}/${encodeURIComponent(id)}`
}

function authTypeOf(state) {
  return state.form.authType === "agent" ? "agent" : state.form.authType === "local" ? "local" : state.form.authType === "ssh-config" ? "ssh-config" : "key"
}

function fieldShell(labelText, control, hint) {
  const field = el("label", "machine-wizard-field")
  field.append(el("span", "machine-wizard-label", labelText), control)
  if (hint) field.append(el("span", "machine-wizard-hint", hint))
  return field
}

function textInput(name, value, placeholder, className, maxLength) {
  const input = el("input", className ? `machines-input ${className}` : "machines-input")
  input.type = "text"
  input.name = name
  input.value = value
  input.placeholder = placeholder
  input.autocomplete = "off"
  input.spellcheck = false
  if (maxLength) input.maxLength = maxLength
  return input
}

function authChoice(state, value, label) {
  const item = el("label", "machine-auth-option")
  const radio = el("input", "machine-auth-radio machine-choice-input")
  radio.type = "radio"
  radio.name = "machine-auth-type"
  radio.value = value
  radio.checked = state.form.authType === value
  state.refs[value === "agent" ? "authAgent" : value === "local" ? "authLocal" : value === "ssh-config" ? "authConfig" : "authKey"] = radio
  radio.addEventListener("change", () => {
    if (!radio.checked) return
    state.form.authType = value
    state.form.authChoice = value
    if (typeof state.syncDraft === "function") state.syncDraft()
    state.form.authType = value
    state.form.authChoice = value
    if (typeof state.rerender === "function") {
      state.rerender()
      const next = document.querySelector(`input.machine-auth-radio[value="${value}"]`)
      if (next && typeof next.focus === "function") next.focus({ preventScroll: true })
    }
  })
  item.append(radio, document.createTextNode(label))
  return item
}

function authSection(state) {
  const wrap = el("div", "machine-wizard-field")
  const group = el("div", "machine-auth-group")
  group.setAttribute("role", "radiogroup")
  group.setAttribute("aria-label", t("machines.authentication-method"))
  group.append(
    authChoice(state, "local", t("machines.use-local-ssh-config")),
    authChoice(state, "key", t("machines.import-private-key")),
    authChoice(state, "agent", t("machines.use-local-ssh-agent")),
  )
  if (Array.isArray(state.form.sshConfigIdentities) && state.form.sshConfigIdentities.length > 0) {
    group.append(authChoice(state, "ssh-config", t("machines.use-ssh-config-key-0", [sshConfigKeyLabel(state)])))
  }
  const authType = authTypeOf(state)
  const localHint = el("p", "machine-wizard-hint machine-local-ssh-hint", t("machines.local-ssh-hint"))
  localHint.hidden = authType !== "local"
  const localStatus = el("p", "machine-wizard-hint machine-local-ssh-status")
  localStatus.id = "machine-local-ssh-status"
  localStatus.setAttribute("role", "status")
  localStatus.hidden = authType !== "local" || !state.localSshStatus
  localStatus.dataset.localAvailable = state.localSshStatus ? (state.localSshStatus.available ? "true" : "false") : ""
  localStatus.textContent = state.localSshStatus ? localSshHintText(state.localSshStatus) : ""
  state.refs.localStatus = localStatus
  const agentHint = el("p", "machine-wizard-hint machine-agent-hint", t("machines.agent-hint"))
  agentHint.hidden = authType !== "agent"
  const agentStatus = el("p", "machine-wizard-hint machine-agent-status")
  agentStatus.id = "machine-agent-status"
  agentStatus.setAttribute("role", "status")
  agentStatus.hidden = authType !== "agent" || !state.agentStatus
  agentStatus.dataset.agentAvailable = state.agentStatus ? (state.agentStatus.available ? "true" : "false") : ""
  agentStatus.textContent = state.agentStatus ? sshAgentHintText(state.agentStatus) : ""
  state.refs.agentStatus = agentStatus
  const key = el("textarea", "machines-input machines-key-input")
  key.id = "machine-private-key"
  key.name = "privateKey"
  key.setAttribute("aria-label", t("machines.ssh-private-key"))
  key.rows = 4
  key.placeholder = t("machines.paste-ssh-private-key-not-shown-after-submit")
  key.spellcheck = false
  key.autocomplete = "off"
  key.value = state.form.privateKey
  key.hidden = authType !== "key"
  state.refs.privateKey = key
  wrap.append(el("span", "machine-wizard-label", t("machines.authentication")), group, localHint, localStatus, agentHint, agentStatus)
  const picker = sshConfigIdentityPicker(state)
  if (picker) wrap.append(picker)
  const keyNote = el("span", "machine-wizard-hint machine-key-hint", t("machines.key-contents-are-write-only-and-only-the-las"))
  keyNote.hidden = authType !== "key"
  wrap.append(key, privateKeyFilePicker(state), keyNote)
  return wrap
}

function stepsBar(state) {
  const bar = el("ol", "machine-steps")
  for (const [number, label] of STEP_LABELS) {
    const item = el("li", "machine-step-tab")
    item.dataset.step = number
    const active = String(state.step) === number
    item.setAttribute("aria-current", active ? "step" : "false")
    if (Number(number) < state.step) item.classList.add("is-done")
    item.append(el("span", "machine-step-number", number), el("span", "machine-step-label", label))
    bar.append(item)
  }
  return bar
}

function wizardHeader(state, title, subtitle) {
  const head = el("div", "machine-wizard-head")
  const top = el("div", "machine-wizard-top")
  top.append(el("h2", "machine-wizard-title", title))
  const name = state.machine && state.machine.name ? state.machine.name : state.form.name
  if (name) top.append(el("span", "machine-wizard-machine", name))
  head.append(top, stepsBar(state))
  if (subtitle) head.append(el("p", "machine-wizard-subtitle", subtitle))
  return head
}

function statusBlock(state) {
  const wrap = el("div", "machine-wizard-status")
  if (state.error !== "") {
    const error = el("p", "panel-note is-fail machine-wizard-error")
    error.setAttribute("role", "alert")
    error.textContent = state.error
    wrap.append(error)
  }
  if (state.status !== "") {
    const status = el("p", "machine-wizard-note", state.status)
    status.setAttribute("role", "status")
    wrap.append(status)
  }
  return wrap
}

function syncStepOne(state) {
  const refs = state.refs
  state.form.name = refs.name ? refs.name.value : state.form.name
  state.form.host = refs.host ? refs.host.value : state.form.host
  state.form.port = refs.port ? refs.port.value : state.form.port
  state.form.username = refs.username ? refs.username.value : state.form.username
  state.form.tags = refs.tags ? refs.tags.value : state.form.tags
  if (refs.proxyType) state.form.proxyType = proxyTypeOf(refs.proxyType.value)
  if (refs.proxyJump) state.form.proxyJump = refs.proxyJump.value
  if (refs.proxyCommand) state.form.proxyCommand = refs.proxyCommand.value
  if (refs.socks5Host) state.form.socks5Host = refs.socks5Host.value
  if (refs.socks5Port) state.form.socks5Port = refs.socks5Port.value
  if (refs.socks5Username) state.form.socks5Username = refs.socks5Username.value
  if (refs.socks5Password) state.form.socks5Password = refs.socks5Password.value
  const agentChecked = Boolean(refs.authAgent && refs.authAgent.checked)
  const localChecked = Boolean(refs.authLocal && refs.authLocal.checked)
  const keyChecked = Boolean(refs.authKey && refs.authKey.checked)
  const configChecked = Boolean(refs.authConfig && refs.authConfig.checked)
  if (refs.privateKey) state.form.privateKey = refs.privateKey.value
  if (refs.identitySelect) {
    const parsed = Number.parseInt(refs.identitySelect.value, 10)
    if (Number.isInteger(parsed)) state.form.sshConfigIdentityIndex = parsed
  }
  const chosen = state.form.authChoice
  if (chosen === "agent" || chosen === "local" || chosen === "key" || chosen === "ssh-config") state.form.authType = chosen
  else if (localChecked) state.form.authType = "local"
  else if (keyChecked) state.form.authType = "key"
  else if (configChecked) state.form.authType = "ssh-config"
  else if (state.form.privateKey.trim() !== "") state.form.authType = "key"
  else if (agentChecked) state.form.authType = "agent"
}

function stepOneBody(state, rerender) {
  const form = el("form", "machine-wizard-form")
  form.id = "machine-wizard-form"
  form.setAttribute("novalidate", "")
  state.refs.name = textInput("name", state.form.name, t("machines.e-g-dev-box"), "machine-name", 80)
  state.refs.name.id = "machine-name"
  state.refs.host = textInput("host", state.form.host, t("machines.10-0-0-5-or-hostname"), "machine-host", 255)
  state.refs.host.id = "machine-host"
  state.refs.port = textInput("port", state.form.port, "22", "machine-port", 5)
  state.refs.port.id = "machine-port"
  state.refs.username = textInput("username", state.form.username, "dev", "machine-username", 64)
  state.refs.username.id = "machine-username"
  state.refs.tags = textInput("tags", state.form.tags, "dev, staging", "machine-tags", 400)
  state.refs.tags.id = "machine-tags"
  const usernameRow = el("div", "machine-wizard-grid")
  usernameRow.append(fieldShell(t("machines.username"), state.refs.username))
  const portRow = fieldShell(t("machines.port"), state.refs.port)
  const hostRow = el("div", "machine-wizard-grid")
  hostRow.append(fieldShell(t("machines.host-address"), state.refs.host), portRow)
  state.syncDraft = () => syncStepOne(state)
  state.rerender = () => renderWizard(state)
  const auth = authSection(state)
  const proxy = createProxySection({
    variant: "wizard",
    fields: state.form,
    onTypeChange: (value) => { state.form.proxyType = value },
    onInput: (key, value) => { state.form[key] = value },
  })
  Object.assign(state.refs, proxy.controls)
  form.append(
    wizardHeader(state, t("machines.connect-machine"), t("machines.direct-ssh-connection-no-inbound-port-requir")),
    sshImportSection(state, rerender),
    fieldShell(t("capabilities.name"), state.refs.name),
    hostRow,
    usernameRow,
    auth,
    proxy.node,
    fieldShell(t("machines.tags-comma-separated"), state.refs.tags),
  )
  const draftNode = draftTestPanel({
    result: state.draftTest.result,
    error: state.draftTest.error,
    busy: state.busy === "draft-test",
    onConfirm: (fingerprint) => void runDraftTest(state, fingerprint),
  })
  if (draftNode) form.append(draftNode)
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  const test = el("button", "machine-btn machine-wizard-draft-test", state.busy === "draft-test" ? t("machines.testing") : t("machines.test-connection"))
  test.type = "button"
  test.id = "machine-wizard-draft-test"
  test.disabled = state.busy !== ""
  test.addEventListener("click", () => void runDraftTest(state))
  const next = el("button", "machine-btn machine-btn-primary machine-wizard-next", state.busy === "create" ? t("machines.creating") : t("machines.create-and-test"))
  next.type = "submit"
  next.id = "machine-wizard-next"
  next.disabled = state.busy !== ""
  buttons.append(cancel, test, next)
  form.append(statusBlock(state), buttons)
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    void submitStepOne(state)
  })
  return form
}

function validateStepOne(state, forDraft = false) {
  const name = state.form.name.trim()
  const host = state.form.host.trim()
  const username = state.form.username.trim()
  const port = Number.parseInt(state.form.port, 10)
  if (!forDraft && name === "") return t("machines.enter-a-machine-name")
  if (host === "") return t("machines.enter-a-host-address")
  if (username === "") return t("machines.enter-a-username")
  if (!Number.isInteger(port) || port < 1 || port > 65535) return t("machines.port-must-be-an-integer-from-1-to-65535")
  const proxy = proxyProblem(state.form)
  if (proxy !== "") return proxy
  if (state.form.authType === "key" && state.form.privateKey.trim() === "") return t("machines.importing-a-private-key-requires-pasting-the")
  if (state.form.authType === "ssh-config") {
    const identities = Array.isArray(state.form.sshConfigIdentities) ? state.form.sshConfigIdentities : []
    const identity = identities.find((entry) => entry.index === state.form.sshConfigIdentityIndex)
    if (state.form.sshConfigCandidateId === "" || !identity) return t("machines.ssh-config-key-required")
    if (!identity.exists || !identity.readable || !identity.modeOk) return t("machines.ssh-config-identity-unusable-0", [identity.basename])
  }
  if (!forDraft) {
    const duplicate = findDuplicateMachine(state.existingMachines, host, port, username)
    if (duplicate) return t("machines.ssh-config-duplicate-blocked-0", [duplicate.name])
  }
  return ""
}

function createPayload(state) {
  const authType = authTypeOf(state)
  const auth =
    authType === "local"
      ? { type: "local" }
      : authType === "key"
        ? { type: "key", privateKey: state.form.privateKey, ...(state.sshImport.keyFileName !== "" ? { source: "local-file" } : {}) }
        : authType === "ssh-config"
          ? { type: "ssh-config-key", candidateId: state.form.sshConfigCandidateId, identityFileIndex: state.form.sshConfigIdentityIndex }
          : { type: "agent" }
  const proxy = proxyPayload(state.form)
  return {
    name: state.form.name.trim(),
    kind: "ssh",
    host: state.form.host.trim(),
    port: Number.parseInt(state.form.port, 10),
    username: state.form.username.trim(),
    auth,
    tags: parseTagInput(state.form.tags),
    ...(proxy === undefined ? {} : { proxy }),
  }
}

async function runDraftTest(state, confirmFingerprint = "") {
  if (state.busy !== "" || state.closed) return
  syncStepOne(state)
  const problem = validateStepOne(state, true)
  if (problem !== "") {
    state.draftTest = { ...state.draftTest, seq: state.draftTest.seq + 1, error: problem, result: null }
    renderWizard(state)
    const button = byId("machine-wizard-draft-test")
    if (button) button.focus()
    return
  }
  const payload = draftPayload(createPayload(state))
  if (confirmFingerprint !== "") {
    state.draftTest.confirmed = { host: payload.host, port: payload.port, fingerprint: confirmFingerprint }
  }
  if (matchesConfirmed(state.draftTest.confirmed, payload)) payload.hostKeyFingerprint = state.draftTest.confirmed.fingerprint
  const seq = state.draftTest.seq + 1
  state.draftTest = { ...state.draftTest, seq, error: "", result: null }
  if (state.draftAbort) state.draftAbort.abort()
  state.draftAbort = new AbortController()
  const signal = state.draftAbort.signal
  state.busy = "draft-test"
  renderWizard(state)
  try {
    const result = await requestDraftTest(payload, signal)
    if (state.draftTest.seq !== seq || state.closed) return
    state.draftTest.result = result && typeof result === "object" ? result : null
  } catch (error) {
    if (state.draftTest.seq !== seq || state.closed) return
    state.draftTest.error = signal.aborted ? t("machines.draft-test-cancelled") : t("machines.connection-test-failed-0", [messageOf(error)])
  } finally {
    if (state.draftTest.seq === seq) {
      state.busy = ""
      if (!state.closed) {
        renderWizard(state)
        const button = byId("machine-wizard-draft-test")
        if (button) button.focus()
      }
    }
  }
}

async function submitStepOne(state) {
  if (state.busy !== "") return
  syncStepOne(state)
  const problem = validateStepOne(state)
  if (problem !== "") {
    state.error = problem
    renderWizard(state)
    return
  }
  state.busy = "create"
  state.error = ""
  state.status = t("machines.creating-machine")
  renderWizard(state)
  try {
    const raw = await request(MACHINES_API, { method: "POST", body: createPayload(state) })
    const created = normalizeMachine(raw)
    if (state.closed) {
      state.form.privateKey = ""
      state.form.socks5Password = ""
      clearSensitiveSshImport(state)
      void request(machinePath(created.id), { method: "DELETE" }).catch(() => {})
      return
    }
    state.machine = created
    state.form.privateKey = ""
    state.form.socks5Password = ""
    state.sshImport.keyFileName = ""
    state.sshImport.keyError = ""
    state.busy = ""
    state.step = 2
    state.error = ""
    state.status = ""
    renderWizard(state)
    await runTest(state)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = t("machines.creation-failed-0", [messageOf(error)])
    renderWizard(state)
  }
}

function stepTwoBody(state, rerender) {
  const wrap = el("div", "machine-wizard-form")
  wrap.append(wizardHeader(state, t("machines.test-host-key-2"), t("machines.checks-reachability-host-key-login-and-probi")))
  const content = el("div", "machine-wizard-panel")
  if (state.busy === "test") content.append(el("p", "machine-wizard-note", t("machines.testing-connection")))
  else if (state.test) content.append(testSteps(state))
  else content.append(el("p", "machine-wizard-note", t("machines.connection-not-tested-yet")))
  if (state.trust && state.trust.fingerprint) content.append(trustBox(state, rerender))
  wrap.append(content, statusBlock(state))
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  buttons.append(cancel)
  const retest = el("button", "machine-btn machine-wizard-retest", t("machines.retest"))
  retest.type = "button"
  retest.disabled = state.busy !== ""
  retest.addEventListener("click", () => void runTest(state))
  buttons.append(retest)
  if (state.test && state.test.ok && !state.trust) {
    const next = el("button", "machine-btn machine-btn-primary machine-wizard-next", t("machines.next-probe"))
    next.type = "button"
    next.disabled = state.busy !== ""
    next.addEventListener("click", () => void goProbe(state))
    buttons.append(next)
  }
  wrap.append(buttons)
  return wrap
}

function testSteps(state) {
  const result = state.test || {}
  const steps = result.steps && typeof result.steps === "object" ? result.steps : {}
  const wrap = el("div", "machine-test-steps")
  const specs = [
    ["reach", t("machines.reachable"), steps.reach && typeof steps.reach.latencyMs === "number" ? `${stepWord(steps.reach)} · ${steps.reach.latencyMs}ms` : stepWord(steps.reach), stepTone(steps.reach)],
    ["hostKey", t("machines.host-key"), `${stepWord(steps.hostKey)}${steps.hostKey && steps.hostKey.state ? ` · ${steps.hostKey.state}` : ""}`, stepTone(steps.hostKey)],
    ["auth", t("machines.sign-in"), stepWord(steps.auth), stepTone(steps.auth)],
    ["probe", t("machines.probe"), stepWord(steps.probe), stepTone(steps.probe)],
  ]
  for (const [step, label, text, tone] of specs) {
    const row = el("div", "machine-step")
    row.dataset.step = step
    row.dataset.tone = tone
    row.append(el("span", "machine-step-label", label), el("span", "machine-step-state", text))
    wrap.append(row)
  }
  const testError = machineErrorDetail(result)
  if (testError !== "") wrap.append(el("p", "panel-note is-fail machine-test-error", testError))
  if (result.state === "host_key_changed" || result.errorCode === "HOST_KEY_CHANGED") {
    wrap.append(el("p", "panel-note is-fail machine-hostkey-blocked", t("machines.host-key-has-changed-connection-blocked-veri")))
  }
  return wrap
}

function trustBox(state, rerender) {
  const fingerprint = state.trust.fingerprint
  const box = el("div", "machine-trust-box")
  box.append(el("p", "machine-trust-text", t("machines.on-first-connection-a-human-must-confirm-the")))
  const fp = el("code", "machine-fingerprint", fingerprint)
  box.append(fp)
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  const trust = el("button", "machine-btn machine-btn-primary machine-wizard-trust", state.busy === "trust" ? t("machines.trusting") : t("machines.trust-and-continue"))
  trust.type = "button"
  trust.disabled = state.busy !== ""
  trust.addEventListener("click", () => void confirmTrust(state, fingerprint, rerender))
  buttons.append(cancel, trust)
  box.append(buttons)
  return box
}

function stepThreeBody(state, rerender) {
  const wrap = el("div", "machine-wizard-form")
  wrap.append(wizardHeader(state, t("machines.probe-host"), t("machines.reads-the-os-architecture-home-shell-and-lat")))
  const panel = el("div", "machine-wizard-panel")
  const machine = state.machine ? state.machine : { state: "unknown" }
  const probeOk = Boolean(state.probe && state.probe.ok)
  const status = el("p", "machine-wizard-note", t("machines.connection-status-0-1", [probeOk ? t("machines.online-probe-succeeded") : machine.state || "unknown", state.probe ? t("machines.probe-completed") : machine.health ? t("machines.existing-probe-result") : t("machines.waiting-for-probe")]))
  panel.append(status)
  if (state.busy === "probe") panel.append(el("p", "machine-wizard-note", t("machines.probing")))
  else if (state.probe) panel.append(probeResult(state.probe))
  else if (state.machine && state.machine.health) panel.append(healthRows(state.machine.health))
  else panel.append(el("p", "machine-wizard-note", t("machines.not-probed-yet-2")))
  wrap.append(panel, statusBlock(state))
  const buttons = el("div", "machine-wizard-actions")
  const back = el("button", "machine-btn machine-wizard-back", t("machines.back"))
  back.type = "button"
  back.disabled = state.busy !== ""
  back.addEventListener("click", () => {
    state.step = 2
    state.error = ""
    renderWizard(state)
  })
  const reprobe = el("button", "machine-btn machine-wizard-reprobe", t("machines.probe-again"))
  reprobe.type = "button"
  reprobe.disabled = state.busy !== ""
  reprobe.addEventListener("click", () => void runProbe(state, true))
  const finish = el("button", "machine-btn machine-btn-primary machine-wizard-finish", state.busy === "probe" ? t("machines.probing") : t("machines.finish"))
  finish.type = "button"
  finish.disabled = state.busy !== ""
  finish.addEventListener("click", () => void finishWizard(state))
  buttons.append(back, reprobe, finish)
  wrap.append(buttons)
  return wrap
}

function detailRows(rows) {
  const list = el("dl", "machine-wizard-facts")
  for (const [key, value] of rows) {
    if (value === undefined || value === null || value === "") continue
    list.append(el("dt", "machine-wizard-fact-key", key), el("dd", "machine-wizard-fact-value", String(value)))
  }
  return list
}

function healthRows(health) {
  return detailRows([
    [t("focus.system"), health.os],
    [t("machines.architecture"), health.arch],
    ["home", health.home],
    ["shell", health.shell],
    ["cwd", health.cwd],
    [t("machines.latency"), typeof health.latencyMs === "number" ? `${health.latencyMs}ms` : ""],
  ])
}

function probeResult(probe) {
  if (!probe.ok) {
    const fail = el("p", "panel-note is-fail machine-probe-error", machineErrorDetail(probe) || probe.error || probe.errorCode || t("machines.probe-failed"))
    return fail
  }
  return healthRows(probe)
}

function renderWizard(state) {
  const host = byId("machines-wizard")
  if (!host || state.closed) return
  state.refs = {}
  let view = null
  if (state.step === 1) view = stepOneBody(state, () => renderWizard(state))
  else if (state.step === 2) view = stepTwoBody(state, () => renderWizard(state))
  else view = stepThreeBody(state, () => renderWizard(state))
  fill(host, [view])
  host.hidden = false
}

async function runTest(state) {
  if (!state.machine || state.busy !== "") return
  state.busy = "test"
  state.error = ""
  state.status = ""
  state.trust = null
  renderWizard(state)
  try {
    const result = await request(`${machinePath(state.machine.id)}/test`, { method: "POST" })
    state.test = result && typeof result === "object" ? result : null
    state.busy = ""
    const fingerprint = result && typeof result.fingerprint === "string"
      ? result.fingerprint
      : (result && result.steps && result.steps.hostKey && result.steps.hostKey.fingerprint) || ""
    const blocked = result && (result.state === "host_key_changed" || result.errorCode === "HOST_KEY_CHANGED")
    if (result && result.needsTrust && fingerprint !== "" && !blocked) {
      state.trust = { fingerprint }
      state.status = t("machines.host-key-pending-confirmation")
    } else if (blocked) {
      state.status = t("machines.host-key-changed-connection-blocked")
      state.error = t("machines.host-key-changed-host-key-does-not-match-the")
    } else if (result && result.ok) {
      state.status = t("machines.test-passed")
    } else {
      state.status = ""
      state.error = machineErrorDetail(result) || t("machines.connection-test-failed")
    }
    if (result && result.machine) state.machine = normalizeMachine(result.machine)
    renderWizard(state)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = t("machines.connection-test-failed-0", [messageOf(error)])
    renderWizard(state)
  }
}

async function confirmTrust(state, fingerprint, rerender) {
  if (!state.machine || state.busy !== "") return
  state.busy = "trust"
  state.error = ""
  renderWizard(state)
  try {
    const result = await request(`${machinePath(state.machine.id)}/trust`, { method: "POST", body: { fingerprint: fingerprint } })
    state.trust = null
    state.busy = ""
    state.status = t("machines.host-key-trusted")
    if (result && typeof result === "object" && result.machine) state.machine = normalizeMachine(result.machine)
    state.step = 3
    renderWizard(state)
    await runProbe(state, true)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = t("machines.trust-failed-0", [messageOf(error)])
    renderWizard(state)
  }
}

async function goProbe(state) {
  state.step = 3
  state.error = ""
  state.status = ""
  renderWizard(state)
  await runProbe(state, true)
}

async function runProbe(state, force) {
  if (!state.machine || state.busy !== "") return
  if (!force && state.probeFor === state.machine.id) return
  state.busy = "probe"
  state.error = ""
  renderWizard(state)
  try {
    const result = await request(`${machinePath(state.machine.id)}/probe`, { method: "POST" })
    state.probe = result && typeof result === "object" ? result : null
    state.probeFor = state.machine.id
    state.busy = ""
    state.status = result && result.ok ? t("machines.probe-completed-2") : ""
    if (!result || !result.ok) state.error = machineErrorDetail(result) || t("machines.probe-failed")
    renderWizard(state)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = t("machines.probe-failed-0", [messageOf(error)])
    renderWizard(state)
  }
}

async function finishWizard(state) {
  if (!state.machine || state.busy !== "") return
  const done = state.onDone
  const machine = normalizeMachine(state.machine)
  state.closed = true
  state.draftTest.seq += 1
  if (state.draftAbort) state.draftAbort.abort()
  state.form.privateKey = ""
  state.form.socks5Password = ""
  clearSensitiveSshImport(state)
  toast(t("machines.machine-saved"))
  if (typeof done === "function") done(machine)
}

async function cancelWizard(state) {
  if (state.busy === "delete") return
  const id = state.machine && state.machine.id ? state.machine.id : ""
  state.closed = true
  state.draftTest.seq += 1
  if (state.draftAbort) state.draftAbort.abort()
  state.form.privateKey = ""
  state.form.socks5Password = ""
  clearSensitiveSshImport(state)
  if (state.refs.privateKey) state.refs.privateKey.value = ""
  if (id !== "") {
    state.busy = "delete"
    state.error = ""
    renderWizard(state)
    try {
      await request(machinePath(id), { method: "DELETE" })
    } catch {}
  }
  const host = byId("machines-wizard")
  if (host) host.replaceChildren()
  const cancel = state.onCancel
  if (typeof cancel === "function") cancel()
}

export function mountMachineWizard(options) {
  const host = byId("machines-wizard")
  if (!host) return false
  const opts = options && typeof options === "object" ? options : {}
  const state = blankState()
  state.onCancel = opts.onCancel
  state.onDone = opts.onDone
  state.existingMachines = Array.isArray(opts.existingMachines) ? opts.existingMachines : []
  host.replaceChildren()
  host.hidden = false
  renderWizard(state)
  void fetchLocalSshStatus().then((status) => {
    if (state.closed) return
    state.localSshStatus = status
    if (status && status.available !== true && state.form.authType === "local" && state.form.authChoice === "" && state.step === 1 && state.busy === "") {
      syncStepOne(state)
      state.form.authType = "key"
      if (!state.closed) renderWizard(state)
    }
    const localNode = state.refs.localStatus
    if (localNode) {
      localNode.hidden = state.form.authType !== "local" || !status
      localNode.textContent = status ? localSshHintText(status) : ""
      localNode.dataset.localAvailable = status && status.available ? "true" : "false"
    }
  })
  void fetchSshAgentStatus().then((status) => {
    if (state.closed) return
    state.agentStatus = status
    const node = state.refs.agentStatus
    if (!node) return
    node.hidden = state.form.authType !== "agent"
    node.textContent = sshAgentHintText(status)
    node.dataset.agentAvailable = status.available ? "true" : "false"
  })
  return true
}
