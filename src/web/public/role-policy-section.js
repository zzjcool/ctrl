import { t } from "./i18n.js"
import { el } from "./web-utils.js"
import { isRemoteMachine } from "./machine-common.js"
import { machineOptionLabel, selectedMachineIds } from "./role-machines-ui.js"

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
      rerender()
    })
    const text = el("span", "role-policy-check-text")
    text.append(el("span", "role-policy-check-name", machineOptionLabel(machine)))
    text.append(el("span", "role-policy-check-meta", `${machine.state || "unknown"}`))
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
    rerender()
  })
  head.append(clear)
  wrap.append(head)
  wrap.append(el("p", "role-policy-hint", t("roles.available-machines-hint")))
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
  wrap.append(el("p", "role-policy-hint", t("roles.focus-agent-unified-hint")))
  return wrap
}

function buildPolicySections(state, rerender) {
  state.refs.policy = {}
  const section = el("section", "role-policy-section")
  section.dataset.roleSection = "machines"
  section.setAttribute("aria-label", t("roles.working-machine"))
  section.append(el("h3", "role-policy-title", t("roles.working-machine")))
  section.append(availableMachinesBlock(state, rerender))
  return [section]
}

export { buildPolicySections }
