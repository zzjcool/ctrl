import type { CapabilityKind, CapabilitySource } from "./capability-types.ts"
import { parseRoleMachinePolicy, type RoleMachinePolicy } from "./machine-types.ts"
import { explicitRoleMachines } from "./role-machines.ts"

export interface RoleCapabilitySnapshot {
  id: string
  kind: CapabilityKind
  name: string
  description?: string
  updatedAt: string
  enabled: boolean
  source?: CapabilitySource
  configHash: string
  config?: Record<string, unknown>
  path?: string
}

export interface Role {
  id: string
  name: string
  description: string
  systemPrompt: string
  workdir: string
  skills: string[]
  mcpServers: string[]
  extensions: string[]
  capabilities?: RoleCapabilitySnapshot[]
  machines?: string[]
  machinePolicy?: RoleMachinePolicy
  createdAt: string
  updatedAt: string
}

export type RoleSnapshot = Role

export interface RoleOption {
  name: string
  description?: string
  id?: string
  kind?: "skill" | "mcp" | "extension"
  enabled?: boolean
  status?: "ok" | "unchecked" | "error" | "disabled"
  source?: string
}

export interface RoleOptions {
  skills: RoleOption[]
  mcpServers: RoleOption[]
  extensions: RoleOption[]
  errors: string[]
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every((entry) => typeof entry === "string")) return undefined
  return [...value]
}

function parseCapabilityList(value: unknown): RoleCapabilitySnapshot[] | null | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  const entries: RoleCapabilitySnapshot[] = []
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    const id = text(record.id)
    const kind = text(record.kind)
    const name = text(record.name)
    const updatedAt = text(record.updatedAt)
    const configHash = text(record.configHash)
    if (
      id === undefined ||
      name === undefined ||
      updatedAt === undefined ||
      configHash === undefined ||
      typeof record.enabled !== "boolean" ||
      (kind !== "skill" && kind !== "mcp" && kind !== "extension")
    ) {
      return null
    }
    const entry: RoleCapabilitySnapshot = {
      id,
      kind,
      name,
      updatedAt,
      enabled: record.enabled,
      configHash,
    }
    const description = text(record.description)
    if (description !== undefined) entry.description = description
    const capabilityPath = text(record.path)
    if (capabilityPath !== undefined) entry.path = capabilityPath
    if (typeof record.config === "object" && record.config !== null && !Array.isArray(record.config)) {
      entry.config = record.config as Record<string, unknown>
    }
    if (typeof record.source === "object" && record.source !== null && !Array.isArray(record.source)) {
      const sourceRecord = record.source as Record<string, unknown>
      const sourceType = text(sourceRecord.type)
      if (sourceType !== undefined) {
        const source: CapabilitySource = { type: sourceType }
        for (const key of ["path", "package", "ref", "version", "origin"] as const) {
          const field = text(sourceRecord[key])
          if (field !== undefined) source[key] = field
        }
        entry.source = source
      }
    }
    entries.push(entry)
  }
  return entries
}

export function parseRoleSnapshot(value: unknown): Role | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = text(record.id)
  const name = text(record.name)
  const description = text(record.description)
  const systemPrompt = text(record.systemPrompt)
  const workdir = text(record.workdir) ?? ""
  const skills = stringList(record.skills)
  const mcpServers = stringList(record.mcpServers)
  const extensions = stringList(record.extensions)
  const createdAt = text(record.createdAt)
  const updatedAt = text(record.updatedAt)
  if (
    id === undefined ||
    name === undefined ||
    description === undefined ||
    systemPrompt === undefined ||
    skills === undefined ||
    mcpServers === undefined ||
    extensions === undefined ||
    createdAt === undefined ||
    updatedAt === undefined
  ) {
    return undefined
  }
  const capabilities = parseCapabilityList(record.capabilities)
  if (capabilities === null) return undefined
  const machines = explicitRoleMachines(record)
  if (record.machines !== undefined && machines === undefined) return undefined
  const machinePolicy = parseStoredMachinePolicy(record.machinePolicy)
  return {
    id,
    name,
    description,
    systemPrompt,
    workdir,
    skills,
    mcpServers,
    extensions,
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(machines === undefined ? {} : { machines }),
    ...(machinePolicy === undefined ? {} : { machinePolicy }),
    createdAt,
    updatedAt,
  }
}

export function cloneRole(role: Role): Role {
  return {
    id: role.id,
    name: role.name,
    description: role.description,
    systemPrompt: role.systemPrompt,
    workdir: role.workdir,
    skills: [...role.skills],
    mcpServers: [...role.mcpServers],
    extensions: [...role.extensions],
    ...(role.capabilities === undefined ? {} : { capabilities: structuredClone(role.capabilities) }),
    ...(role.machines === undefined ? {} : { machines: [...role.machines] }),
    ...(role.machinePolicy === undefined ? {} : { machinePolicy: structuredClone(role.machinePolicy) }),
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
  }
}

export function parseStoredMachinePolicy(value: unknown): RoleMachinePolicy | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0) {
    return undefined
  }
  const parsed = parseRoleMachinePolicy(value)
  return parsed.ok ? parsed.policy : undefined
}

export function roleSnapshotKey(role: Role | undefined): string {
  if (role === undefined) return "none"
  return JSON.stringify({
    id: role.id,
    name: role.name,
    description: role.description,
    systemPrompt: role.systemPrompt,
    workdir: role.workdir,
    skills: role.skills,
    mcpServers: role.mcpServers,
    extensions: role.extensions,
    ...(role.capabilities === undefined ? {} : { capabilities: role.capabilities }),
    ...(role.machines === undefined ? {} : { machines: role.machines }),
    ...(role.machinePolicy === undefined ? {} : { machinePolicy: role.machinePolicy }),
  })
}
