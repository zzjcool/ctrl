import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { machineOptionLabel, normalizePolicy, payloadPolicy, effectSummary } from "./roles-policy.js"
import { isRemoteMachine, parseTagInput } from "./machine-common.js"
import { selectedMachineIds, syncExplicitPolicy } from "./role-machines-ui.js"

let TOOL_TEXT = {
  read: t("roles.read"),
  grep: t("roles.grep-search"),
  find: t("roles.find-files"),
  ls: t("roles.ls-list-directory"),
  write: t("roles.write-files"),
  edit: t("roles.edit"),
  bash: t("roles.bash-run-command"),
  codemode: t("roles.codemode-script"),
}
onLocaleChange(() => { TOOL_TEXT = {
  read: t("roles.read"),
  grep: t("roles.grep-search"),
  find: t("roles.find-files"),
  ls: t("roles.ls-list-directory"),
  write: t("roles.write-files"),
  edit: t("roles.edit"),
  bash: t("roles.bash-run-command"),
  codemode: t("roles.codemode-script"),
} })

let APPROVAL_TEXT = {
  allow: t("roles.allow"),
  deny: t("roles.deny"),
  ask: t("roles.ask-p2-read-only-temporarily-unavailable"),
}
onLocaleChange(() => { APPROVAL_TEXT = {
  allow: t("roles.allow"),
  deny: t("roles.deny"),
  ask: t("roles.ask-p2-read-only-temporarily-unavailable"),
} })

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function tagsToText(tags) {
  return Array.isArray(tags) ? tags.join(", ") : ""
}

function parseTags(value) {
  return parseTagInput(value)
}

function rawJson(policy) {
  return JSON.stringify(payloadPolicy(policy), null, 2)
}

function policyWorkdirText(state) {
  const workdir = typeof state.form.workdir === "string" ? state.form.workdir.trim() : ""
  return workdir === "" ? t("roles.working-directory-not-set-uses-machine-direc") : t("roles.working-directory-0", [workdir])
}

function updateDerived(state) {
  const refs = state.refs.policy
  if (!refs) return
  if (refs.summary) refs.summary.textContent = effectSummary(state.policy, state.machines)
  if (refs.raw) refs.raw.textContent = rawJson(state.policy)
  if (refs.workdir) refs.workdir.textContent = policyWorkdirText(state)
}

function modeSelect(state, rerender) {
  const select = el("select", "role-policy-input role-policy-select role-policy-mode")
  select.setAttribute("aria-label", t("roles.work-machine-mode"))
  const options = [
    ["local-only", t("roles.local-only-default")],
    ["selected", t("roles.fixed-machine")],
    ["tagged", t("roles.by-tag")],
    ["any", t("roles.any-remote-machine")],
  ]
  for (const [value, label] of options) {
    const option = el("option", null, label)
    option.value = value
    select.append(option)
  }
  select.value = state.policy.machines.mode
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.modeSelect = select
  select.addEventListener("change", () => {
    const mode = select.value
    const machines = state.policy.machines
    machines.mode = mode
    if (mode === "local-only") {
      machines.ids = []
      machines.tags = []
      machines.default = "local"
    } else {
      if (machines.default === "local" || machines.default === "") machines.default = ""
      if (mode === "selected" && machines.ids.length > 0 && machines.default === "") machines.default = machines.ids[0]
    }
    state.legacyPolicy = false
    rerender()
  })
  return select
}

function fieldShell(labelText, control, hint) {
  const field = el("label", "role-policy-field")
  const label = el("span", "role-policy-label", labelText)
  field.append(label, control)
  if (hint) field.append(el("span", "role-policy-hint", hint))
  return field
}

function machineChecks(state, rerender) {
  const wrap = el("div", "role-policy-machines")
  const remote = state.machines.filter((machine) => isRemoteMachine(machine))
  if (state.machinesError !== "") {
    wrap.append(el("p", "panel-note is-fail role-policy-error", t("machines.failed-to-load-machines-0", [state.machinesError])))
    return wrap
  }
  if (remote.length === 0) {
    wrap.append(el("p", "panel-note role-policy-empty", t("roles.no-remote-machines-yet-add-one-on-the-machin")))
    return wrap
  }
  const selected = new Set(state.policy.machines.ids)
  for (const machine of remote) {
    const label = el("label", "role-policy-check")
    const input = el("input", "role-machine-check role-choice-input")
    input.type = "checkbox"
    input.value = machine.id
    input.checked = selected.has(machine.id)
    input.setAttribute("aria-label", t("roles.allow-machine-0", [machine.name]))
    state.refs.policy = state.refs.policy || {}
    state.refs.policy.machineChecks = state.refs.policy.machineChecks || {}
    state.refs.policy.machineChecks[machine.id] = input
    input.addEventListener("change", () => {
      const next = new Set(state.policy.machines.ids)
      if (input.checked) next.add(machine.id)
      else next.delete(machine.id)
      state.policy.machines.ids = [...next]
      if (input.checked && state.policy.machines.default === "") state.policy.machines.default = machine.id
      if (!next.has(state.policy.machines.default) && state.policy.machines.default !== "local") {
        state.policy.machines.default = next.size > 0 ? [...next][0] : "local"
      }
      state.legacyPolicy = false
      rerender()
    })
    const text = el("span", "role-policy-check-text")
    text.append(el("span", "role-policy-check-name", machineOptionLabel(machine)))
    const status = el("span", "role-policy-check-meta", `${machine.state || "unknown"}${machine.defaultRoot ? ` · ${machine.defaultRoot}` : ""}`)
    text.append(status)
    label.append(input, text)
    wrap.append(label)
  }
  return wrap
}

function defaultSelect(state, rerender) {
  const select = el("select", "role-policy-input role-policy-select role-machine-default")
  select.setAttribute("aria-label", t("roles.default-machine"))
  const local = el("option", null, t("focus.local-machine"))
  local.value = "local"
  select.append(local)
  const none = el("option", null, t("roles.unspecified"))
  none.value = ""
  if (state.policy.machines.default === "") select.append(none)
  let pool = state.machines.filter((machine) => isRemoteMachine(machine))
  if (state.policy.machines.mode === "selected") {
    pool = pool.filter((machine) => state.policy.machines.ids.includes(machine.id))
  }
  if (state.policy.machines.mode === "tagged") {
    const tags = state.policy.machines.tags
    pool = pool.filter((machine) => machine.tags.some((tag) => tags.includes(tag)))
  }
  let found = false
  for (const machine of pool) {
    const option = el("option", null, machineOptionLabel(machine))
    option.value = machine.id
    if (machine.id === state.policy.machines.default) {
      option.selected = true
      found = true
    }
    select.append(option)
  }
  if (!found && state.policy.machines.default !== "" && state.policy.machines.default !== "local") {
    const missing = el("option", null, t("roles.unknown-machine-0", [state.policy.machines.default]))
    missing.value = state.policy.machines.default
    missing.selected = true
    select.append(missing)
  }
  select.value = state.policy.machines.default === "" ? "" : state.policy.machines.default
  if (state.policy.machines.default === "local") select.value = "local"
  select.disabled = state.policy.machines.mode === "local-only"
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.defaultSelect = select
  select.addEventListener("change", () => {
    state.policy.machines.default = select.value
    state.legacyPolicy = false
    updateDerived(state)
  })
  return select
}

function tagsInput(state) {
  const input = el("input", "role-policy-input role-policy-tags-input")
  input.type = "text"
  input.value = tagsToText(state.policy.machines.tags)
  input.placeholder = "dev, staging"
  input.autocomplete = "off"
  input.spellcheck = false
  input.setAttribute("aria-label", t("roles.machine-labels"))
  input.addEventListener("input", () => {
    state.policy.machines.tags = parseTags(input.value)
    state.legacyPolicy = false
    updateDerived(state)
  })
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.tags = input
  return input
}

function modeDetail(state, rerender) {
  const mode = state.policy.machines.mode
  const wrap = el("div", "role-policy-mode-detail")
  if (mode === "local-only") {
    wrap.append(el("p", "role-policy-hint", t("roles.remote-machines-and-remote-tools-stay-off-lo")))
    return wrap
  }
  if (mode === "selected") {
    wrap.append(el("span", "role-policy-label", t("roles.allowed-fixed-machines")), machineChecks(state, rerender))
  }
  if (mode === "tagged") {
    wrap.append(fieldShell(t("roles.matching-tags-comma-separated"), tagsInput(state), t("roles.a-machine-can-be-used-by-this-role-if-any-of")))
  }
  wrap.append(fieldShell(t("roles.default-machine"), defaultSelect(state, rerender), t("roles.leave-blank-to-let-focus-choose-the-machine")))
  return wrap
}

function rawDetails(state, pre) {
  const details = el("details", "role-policy-raw")
  details.append(el("summary", "role-policy-raw-summary", t("roles.policy-json")))
  pre.textContent = rawJson(state.policy)
  details.append(pre)
  return details
}

function availableCheckboxes(state, rerender) {
  const wrap = el("div", "role-policy-machines role-available-checks")
  if (state.machinesError !== "") {
    wrap.append(el("p", "panel-note is-fail role-policy-error", t("machines.failed-to-load-machines-0", [state.machinesError])))
    return wrap
  }
  const remote = state.machines.filter((machine) => isRemoteMachine(machine))
  if (remote.length === 0) {
    wrap.append(el("p", "panel-note role-policy-empty", t("roles.available-machines-none")))
    return wrap
  }
  for (const machine of remote) {
    const label = el("label", "role-policy-check")
    const input = el("input", "role-machine-check role-choice-input role-available-machine")
    input.type = "checkbox"
    input.value = machine.id
    input.checked = state.selectedMachines.has(machine.id)
    input.setAttribute("aria-label", t("roles.allow-machine-0", [machine.name]))
    state.refs.policy.availableChecks = state.refs.policy.availableChecks || {}
    state.refs.policy.availableChecks[machine.id] = input
    input.addEventListener("change", () => {
      const next = new Set(selectedMachineIds(state))
      if (input.checked) next.add(machine.id)
      else next.delete(machine.id)
      state.selectedMachines = next
      state.explicitMachines = true
      state.legacyPolicy = false
      syncExplicitPolicy(state)
      rerender()
    })
    const text = el("span", "role-policy-check-text")
    text.append(el("span", "role-policy-check-name", machineOptionLabel(machine)))
    text.append(el("span", "role-policy-check-meta", `${machine.state || "unknown"}${machine.defaultRoot ? ` · ${machine.defaultRoot}` : ""}`))
    label.append(input, text)
    wrap.append(label)
  }
  return wrap
}

function availableMachinesBlock(state, rerender) {
  const wrap = el("div", "role-policy-row role-available-machines")
  const head = el("div", "role-available-head")
  head.append(el("span", "role-policy-label", t("roles.available-machines")))
  const clear = el("button", "role-available-clear", t("roles.available-machines-clear"))
  clear.type = "button"
  clear.hidden = selectedMachineIds(state).length <= 1
  clear.addEventListener("click", () => {
    state.selectedMachines = new Set(["local"])
    state.explicitMachines = true
    state.legacyPolicy = false
    syncExplicitPolicy(state)
    rerender()
  })
  head.append(clear)
  wrap.append(head)
  const hint = state.explicitMachines ? t("roles.available-machines-hint") : t("roles.available-machines-legacy-hint")
  wrap.append(el("p", "role-policy-hint", hint))
  const localLabel = el("label", "role-policy-check is-local")
  const localInput = el("input", "role-machine-check role-choice-input role-available-machine")
  localInput.type = "checkbox"
  localInput.value = "local"
  localInput.checked = true
  localInput.disabled = true
  localInput.setAttribute("aria-label", t("roles.available-machines-local"))
  const localText = el("span", "role-policy-check-text")
  localText.append(el("span", "role-policy-check-name", t("roles.available-machines-local")))
  localLabel.append(localInput, localText)
  wrap.append(localLabel, availableCheckboxes(state, rerender))
  if (state.explicitMachines) wrap.append(el("p", "role-policy-hint", t("roles.available-machines-tools-hint")))
  return wrap
}

function createMachinePolicySection(state, rerender) {
  state.refs.policy = {}
  const section = el("section", "role-policy-section")
  section.dataset.roleSection = "machines"
  section.setAttribute("aria-label", t("roles.working-machine"))
  section.append(el("h3", "role-policy-title", t("roles.working-machine")))
  section.append(availableMachinesBlock(state, rerender))
  if (!state.explicitMachines) {
    if (state.legacyPolicy) {
      section.append(el("p", "role-policy-legacy", t("roles.local-only-default")))
    }
    const head = el("div", "role-policy-row")
    head.append(modeSelect(state, rerender))
    section.append(head, modeDetail(state, rerender))
  }
  const workdir = el("p", "role-policy-workdir", policyWorkdirText(state))
  const summary = el("p", "role-policy-summary", effectSummary(state.policy, state.machines))
  const raw = el("pre", "role-policy-json")
  const details = rawDetails(state, raw)
  section.append(workdir, summary, details)
  state.refs.policy.workdir = workdir
  state.refs.policy.summary = summary
  state.refs.policy.raw = raw
  return section
}

function toolCheckbox(state, key) {
  const label = el("label", "role-tool-option")
  const input = el("input", "role-tool-check role-choice-input")
  input.type = "checkbox"
  input.dataset.tool = key
  input.checked = state.policy.tools[key] === true
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.toolChecks = state.refs.policy.toolChecks || {}
  state.refs.policy.toolChecks[key] = input
  input.addEventListener("change", () => {
    state.policy.tools[key] = input.checked
    state.legacyPolicy = false
    updateDerived(state)
  })
  const text = el("span", "role-tool-label", TOOL_TEXT[key] || key)
  label.append(input, text)
  return label
}

function approvalSelect(state, key, labelText) {
  const select = el("select", "role-policy-input role-policy-select role-tool-approval")
  select.dataset.approval = key
  select.setAttribute("aria-label", labelText)
  const current = state.policy.approval[key]
  for (const value of ["allow", "deny"]) {
    const option = el("option", null, APPROVAL_TEXT[value])
    option.value = value
    select.append(option)
  }
  const ask = el("option", null, APPROVAL_TEXT.ask)
  ask.value = "ask"
  ask.disabled = true
  select.append(ask)
  select.value = current
  select.addEventListener("change", () => {
    state.policy.approval[key] = select.value === "allow" ? "allow" : "deny"
    state.legacyPolicy = false
    updateDerived(state)
  })
  return select
}

function limitInput(state, key, min, max, labelText) {
  const input = el("input", "role-policy-input role-limit-input")
  input.type = "number"
  input.min = String(min)
  input.max = String(max)
  input.step = "1"
  input.dataset.limit = key
  input.value = String(state.policy.limits[key])
  input.setAttribute("aria-label", labelText)
  input.addEventListener("input", () => {
    const parsed = Number.parseInt(input.value, 10)
    state.policy.limits[key] = Number.isInteger(parsed) ? parsed : Number.NaN
    state.legacyPolicy = false
    updateDerived(state)
  })
  state.refs.policy = state.refs.policy || {}
  state.refs.policy[key] = input
  return input
}

function createToolPolicySection(state, rerender) {
  const section = el("section", "role-policy-section")
  section.dataset.roleSection = "tools"
  section.setAttribute("aria-label", t("roles.tools-permissions"))
  section.append(el("h3", "role-policy-title", t("roles.tools-permissions")))
  const tools = el("div", "role-tool-grid")
  for (const key of ["read", "grep", "find", "ls", "write", "edit", "bash", "codemode"]) {
    tools.append(toolCheckbox(state, key))
  }
  section.append(tools)
  const approvals = el("div", "role-policy-mode-detail")
  approvals.append(fieldShell(t("roles.remote-bash-approval"), approvalSelect(state, "remoteBash", t("roles.remote-bash-approval"))))
  approvals.append(fieldShell(t("roles.remote-file-write-approval"), approvalSelect(state, "remoteWrite", t("roles.remote-file-write-approval"))))
  approvals.append(el("p", "role-policy-note", t("roles.p2-per-command-ask-approval-is-not-yet-avail")))
  approvals.append(fieldShell(t("roles.bash-timeout-seconds-1-600"), limitInput(state, "bashTimeoutSec", 1, 600, t("roles.bash-timeout-in-seconds"))))
  approvals.append(fieldShell(t("roles.max-concurrency-1-16"), limitInput(state, "maxConcurrent", 1, 16, t("roles.max-concurrency"))))
  section.append(approvals)
  const denied = el("p", "role-policy-denied", t("roles.machine-manage-denied-machine-management-is"))
  section.append(denied)
  const summary = state.refs.policy && state.refs.policy.summary ? state.refs.policy.summary : null
  const raw = state.refs.policy && state.refs.policy.raw ? state.refs.policy.raw : null
  if (summary && raw) {
    summary.textContent = effectSummary(state.policy, state.machines)
    raw.textContent = rawJson(state.policy)
  }
  return section
}

function buildPolicySections(state, rerender) {
  return [createMachinePolicySection(state, rerender), createToolPolicySection(state, rerender)]
}

function syncPolicyInputs(state) {
  const refs = state.refs.policy
  if (!refs) return
  if (refs.tags) state.policy.machines.tags = parseTags(refs.tags.value)
  if (refs.modeSelect && typeof refs.modeSelect.value === "string") state.policy.machines.mode = refs.modeSelect.value || state.policy.machines.mode
  if (refs.machineChecks) {
    const ids = []
    for (const [id, input] of Object.entries(refs.machineChecks)) if (input && input.checked === true) ids.push(id)
    if (state.policy.machines.mode === "selected") state.policy.machines.ids = ids
  }
  if (refs.defaultSelect && typeof refs.defaultSelect.value === "string") state.policy.machines.default = refs.defaultSelect.value
  if (refs.toolChecks) {
    for (const [key, input] of Object.entries(refs.toolChecks)) if (input) state.policy.tools[key] = input.checked === true
  }
  for (const key of ["bashTimeoutSec", "maxConcurrent"]) {
    const input = refs[key]
    if (!input) continue
    const parsed = Number.parseInt(input.value, 10)
    state.policy.limits[key] = Number.isInteger(parsed) ? parsed : Number.NaN
  }
}

function normalizeStatePolicy(state) {
  state.policy = normalizePolicy(state.policy)
  return state.policy
}

export { buildPolicySections, updateDerived, syncPolicyInputs, normalizeStatePolicy, rawJson }
