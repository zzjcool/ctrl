function remoteMachinesOf(state) {
  return (Array.isArray(state.machines) ? state.machines : []).filter((machine) => machine && machine.id && machine.id !== "local" && machine.kind !== "local")
}

function normalizeList(ids) {
  const seen = new Set(["local"])
  const out = ["local"]
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== "string") continue
    const trimmed = id.trim()
    if (trimmed === "" || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function allowedFromPolicy(state, policy) {
  const machines = remoteMachinesOf(state)
  const mode = policy && policy.machines ? policy.machines.mode : "local-only"
  if (mode === "local-only") return []
  if (mode === "selected") {
    const ids = Array.isArray(policy.machines.ids) ? policy.machines.ids : []
    return machines.filter((machine) => ids.includes(machine.id)).map((machine) => machine.id)
  }
  if (mode === "tagged") {
    const tags = Array.isArray(policy.machines.tags) ? policy.machines.tags : []
    return machines.filter((machine) => (Array.isArray(machine.tags) ? machine.tags : []).some((tag) => tags.includes(tag))).map((machine) => machine.id)
  }
  if (mode === "any") return machines.map((machine) => machine.id)
  return []
}

function selectedMachinesFrom(state, role) {
  if (role && Array.isArray(role.machines) && state.explicitMachines) return normalizeList(role.machines)
  return normalizeList(allowedFromPolicy(state, state.policy))
}

function selectedMachineIds(state) {
  const selected = state.selectedMachines instanceof Set ? state.selectedMachines : new Set(["local"])
  const machines = remoteMachinesOf(state)
  const ids = ["local"]
  for (const machine of machines) if (selected.has(machine.id)) ids.push(machine.id)
  for (const id of selected) {
    if (id !== "local" && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function syncExplicitPolicy(state) {
  const ids = selectedMachineIds(state).filter((id) => id !== "local")
  if (ids.length === 0) {
    state.policy.machines = { mode: "local-only", ids: [], tags: [], default: "local" }
    return
  }
  state.policy.machines = { mode: "selected", ids, tags: [], default: "local" }
  state.legacyPolicy = false
}

export { remoteMachinesOf, normalizeList, allowedFromPolicy, selectedMachinesFrom, selectedMachineIds, syncExplicitPolicy }
