import { LOCAL_MACHINE_ID } from "./machine-types.ts"
import type { Machine } from "./machine-types.ts"

export const ROLE_MACHINES_MAX = 64

export function normalizeMachineId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  if (text === "") return undefined
  if (text === "本机") return LOCAL_MACHINE_ID
  return text
}

export function normalizeRoleMachinesList(raw: readonly string[]): string[] {
  const seen = new Set<string>()
  const remote: string[] = []
  for (const entry of raw) {
    const id = normalizeMachineId(entry)
    if (id === undefined || id === LOCAL_MACHINE_ID || seen.has(id)) continue
    seen.add(id)
    remote.push(id)
  }
  return [LOCAL_MACHINE_ID, ...remote]
}

export function parseRoleMachinesInput(
  value: unknown,
  knownRemoteIds: ReadonlySet<string>,
): { ok: true; machines: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: "machines must be an array of machine ids" }
  if (value.length > ROLE_MACHINES_MAX) {
    return { ok: false, error: `machines allows at most ${ROLE_MACHINES_MAX} items` }
  }
  const normalized: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const id = normalizeMachineId(value[index])
    if (id === undefined) return { ok: false, error: `machines[${index}] must be a non-empty string` }
    if (id !== LOCAL_MACHINE_ID && !knownRemoteIds.has(id)) {
      return { ok: false, error: `machines references unknown machine: ${id}` }
    }
    normalized.push(id)
  }
  return { ok: true, machines: normalizeRoleMachinesList(normalized) }
}

export function parseStoredRoleMachines(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    const ids: string[] = []
    for (const entry of parsed) {
      const id = normalizeMachineId(entry)
      if (id === undefined) return undefined
      ids.push(id)
    }
    return normalizeRoleMachinesList(ids)
  } catch {
    return undefined
  }
}

export function explicitRoleMachines(role: { machines?: unknown } | undefined): string[] | undefined {
  if (role === undefined || !Array.isArray(role.machines)) return undefined
  const ids: string[] = []
  for (const entry of role.machines) {
    const id = normalizeMachineId(entry)
    if (id === undefined) return undefined
    ids.push(id)
  }
  return normalizeRoleMachinesList(ids)
}

export function remoteMachineIds(machines: readonly string[]): string[] {
  return machines.filter((id) => id !== LOCAL_MACHINE_ID)
}

export function roleMachineCwdCandidate(
  roleWorkdir: string | undefined,
  repo: string | undefined,
): string | undefined {
  if (roleWorkdir !== undefined && roleWorkdir.trim() !== "") return roleWorkdir.trim()
  if (repo !== undefined && repo.trim() !== "") return repo.trim()
  return undefined
}

export function roleAllowsMachine(
  role: { id?: string; name?: string; machines?: string[] } | undefined,
  machine: Machine,
): boolean {
  if (machine.kind === "local" || machine.id === LOCAL_MACHINE_ID) return true
  if (role === undefined) return false
  const explicit = explicitRoleMachines(role)
  return explicit !== undefined && explicit.includes(machine.id)
}
