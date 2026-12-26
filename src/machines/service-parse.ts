import type { MachinePolicy, MachineRoot } from "../shared/machine-types.ts"
import {
  LOCAL_MACHINE_ID,
  MACHINE_NAME_MAX,
  MACHINE_ROOT_MAX,
  MACHINE_TAGS_MAX,
  machinePathIsWithin,
  validateRemoteAbsolutePath,
} from "../shared/machine-types.ts"
import { MachineError, isRecord, rejectUnknown } from "./service-store.ts"

export function parseName(value: unknown): string {
  if (typeof value !== "string") throw new MachineError(400, "name must be a string")
  const name = value.trim()
  if (name === "") throw new MachineError(400, "name must be a non-empty string")
  if (Array.from(name).length > MACHINE_NAME_MAX) throw new MachineError(400, `name must be ≤${MACHINE_NAME_MAX} characters`)
  if (name === LOCAL_MACHINE_ID || name === "本机") throw new MachineError(400, "name is reserved for the built-in local machine")
  return name
}

export function parseHost(value: unknown): string {
  if (typeof value !== "string") throw new MachineError(400, "host must be a string")
  const host = value.trim()
  if (host === "" || host.length > 255) throw new MachineError(400, "host must be a non-empty string ≤255 characters")
  if (/[\s\u0000-\u001f\u007f@/]/u.test(host) || /^[-]/u.test(host)) {
    throw new MachineError(400, "host must be an IP or hostname without user@, scheme, whitespace or parameters")
  }
  if (!/^[A-Za-z0-9._:[\]-]+$/u.test(host)) throw new MachineError(400, "host contains unsupported characters")
  return host
}

export function parsePort(value: unknown): number {
  if (value === undefined || value === null) return 22
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new MachineError(400, "port must be an integer 1–65535")
  }
  return value
}

export function parseUsername(value: unknown): string {
  if (typeof value !== "string") throw new MachineError(400, "username must be a string")
  const username = value.trim()
  if (username === "" || username.length > 64) throw new MachineError(400, "username must be 1–64 characters")
  if (/[\s\u0000-\u001f\u007f@:/]/u.test(username)) throw new MachineError(400, "username contains unsupported characters")
  return username
}

export function parseTags(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new MachineError(400, "tags must be an array of strings")
  if (value.length > MACHINE_TAGS_MAX) throw new MachineError(400, `tags allows at most ${MACHINE_TAGS_MAX} items`)
  const seen = new Set<string>()
  const tags: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") throw new MachineError(400, "tags must contain non-empty strings")
    const tag = entry.trim()
    if (tag.length > 32) throw new MachineError(400, "each tag must be ≤32 characters")
    if (seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
  }
  return tags
}

export function parseRoots(value: unknown): MachineRoot[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new MachineError(400, "roots must be an array")
  if (value.length > MACHINE_ROOT_MAX) throw new MachineError(400, `roots allows at most ${MACHINE_ROOT_MAX} items`)
  const seen = new Set<string>()
  const roots: MachineRoot[] = []
  for (const entry of value) {
    if (!isRecord(entry)) throw new MachineError(400, "roots items must be objects")
    rejectUnknown(entry, ["path", "label", "access"], "roots item")
    if (typeof entry.path !== "string") throw new MachineError(400, "roots[].path must be a string")
    const pathProblem = validateRemoteAbsolutePath(entry.path.trim())
    if (pathProblem !== undefined) throw new MachineError(400, `roots[].path: ${pathProblem}`)
    const path = entry.path.trim().replace(/\/+$/u, "") || "/"
    if (seen.has(path)) continue
    seen.add(path)
    const access = entry.access === undefined ? "rw" : entry.access
    if (access !== "ro" && access !== "rw") throw new MachineError(400, "roots[].access must be ro or rw")
    if (entry.label !== undefined && typeof entry.label !== "string") throw new MachineError(400, "roots[].label must be a string")
    const label = typeof entry.label === "string" ? entry.label.trim() : ""
    if (label.length > 80) throw new MachineError(400, "roots[].label must be ≤80 characters")
    roots.push({ path, ...(label === "" ? {} : { label }), access })
  }
  return roots
}

export function parseDefaultRoot(value: unknown, roots: readonly MachineRoot[], existing?: string): string {
  if (value === undefined) {
    if (existing !== undefined && roots.some((root) => root.path === existing)) return existing
    if (roots.length === 0) return ""
    return (roots.find((root) => root.access === "rw") ?? roots[0])?.path ?? ""
  }
  if (typeof value !== "string") throw new MachineError(400, "defaultRoot must be a string")
  const raw = value.trim()
  if (raw === "") return ""
  const problem = validateRemoteAbsolutePath(raw)
  if (problem !== undefined) throw new MachineError(400, `defaultRoot: ${problem}`)
  const pathValue = raw.replace(/\/+$/u, "") || "/"
  if (!roots.some((root) => machinePathIsWithin(root.path, pathValue))) {
    throw new MachineError(400, "defaultRoot must be inside one of the machine roots")
  }
  return pathValue
}

export function parseMachinePolicyInput(value: unknown): MachinePolicy {
  if (value === undefined) return { disabled: false, allowedRoleIds: [] }
  if (!isRecord(value)) throw new MachineError(400, "policy must be an object")
  rejectUnknown(value, ["disabled", "allowedRoleIds"], "policy")
  const disabled = value.disabled === true
  if (value.disabled !== undefined && typeof value.disabled !== "boolean") throw new MachineError(400, "policy.disabled must be a boolean")
  let allowedRoleIds: string[] = []
  if (value.allowedRoleIds !== undefined) {
    if (!Array.isArray(value.allowedRoleIds)) throw new MachineError(400, "policy.allowedRoleIds must be an array of role ids")
    allowedRoleIds = [...new Set(value.allowedRoleIds.map((entry) => {
      if (typeof entry !== "string" || entry.trim() === "") throw new MachineError(400, "policy.allowedRoleIds must contain non-empty strings")
      return entry.trim()
    }))]
  }
  return { disabled, allowedRoleIds }
}

export interface ParsedAuth {
  type: "agent" | "key" | "secret-ref"
  ref?: string
  privateKey?: string
}

export function parseAuthInput(value: unknown, allowEmpty: boolean): ParsedAuth | undefined {
  if (value === undefined) return allowEmpty ? { type: "agent" } : undefined
  if (!isRecord(value)) throw new MachineError(400, "auth must be an object")
  const type = value.type
  if (type === undefined) {
    if (typeof value.privateKey === "string" || typeof value.key === "string") {
      const privateKey = (value.privateKey ?? value.key) as string
      if (privateKey.trim() === "") throw new MachineError(400, "auth.privateKey must not be empty")
      return { type: "key", privateKey }
    }
    return { type: "agent" }
  }
  if (type === "agent") return { type: "agent" }
  if (type === "key") {
    const raw = value.privateKey ?? value.key ?? value.value
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new MachineError(400, "auth.privateKey is required for auth.type=key")
    }
    return { type: "key", privateKey: raw }
  }
  if (type === "secret-ref") {
    if (typeof value.ref !== "string" || !value.ref.startsWith("secret://")) {
      throw new MachineError(400, "auth.ref must be a secret:// reference for auth.type=secret-ref")
    }
    return { type: "secret-ref", ref: value.ref }
  }
  throw new MachineError(400, "auth.type must be agent, key or secret-ref")
}

export function parseBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new MachineError(400, `${field} must be a boolean`)
  return value
}

export function isUniqueNameError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed: machines.name")
}
