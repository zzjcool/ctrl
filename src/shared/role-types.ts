export interface Role {
  id: string
  name: string
  description: string
  systemPrompt: string
  skills: string[]
  mcpServers: string[]
  extensions: string[]
  createdAt: string
  updatedAt: string
}

export type RoleSnapshot = Role

export interface RoleOption {
  name: string
  description?: string
}

export interface RoleOptions {
  skills: RoleOption[]
  mcpServers: RoleOption[]
  extensions: RoleOption[]
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every((entry) => typeof entry === "string")) return undefined
  return [...value]
}

export function parseRoleSnapshot(value: unknown): Role | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = text(record.id)
  const name = text(record.name)
  const description = text(record.description)
  const systemPrompt = text(record.systemPrompt)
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
  return {
    id,
    name,
    description,
    systemPrompt,
    skills,
    mcpServers,
    extensions,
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
    skills: [...role.skills],
    mcpServers: [...role.mcpServers],
    extensions: [...role.extensions],
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
  }
}

export function roleSnapshotKey(role: Role | undefined): string {
  if (role === undefined) return "none"
  return JSON.stringify({
    id: role.id,
    name: role.name,
    description: role.description,
    systemPrompt: role.systemPrompt,
    skills: role.skills,
    mcpServers: role.mcpServers,
    extensions: role.extensions,
  })
}
