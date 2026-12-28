function remoteMachinesOf(state) {
  return (Array.isArray(state.machines) ? state.machines : []).filter(
    (machine) => machine && machine.id && machine.id !== "local" && machine.kind !== "local",
  )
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

function selectedMachinesFrom(role) {
  if (role && Array.isArray(role.machines)) return normalizeList(role.machines)
  return normalizeList(["local"])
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

function machineOptionLabel(machine) {
  const name = typeof machine.name === "string" && machine.name.trim() !== "" ? machine.name.trim() : machine.id
  const tags = Array.isArray(machine.tags) ? machine.tags.filter((tag) => typeof tag === "string" && tag !== "") : []
  return tags.length > 0 ? `${name} · ${tags.join(", ")}` : name
}

export { remoteMachinesOf, normalizeList, selectedMachinesFrom, selectedMachineIds, machineOptionLabel }
