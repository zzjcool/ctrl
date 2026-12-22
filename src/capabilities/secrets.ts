import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isRecord, type CapabilitySource, type CapabilityValidation } from "../shared/capability-types.ts"

export const SECRET_PREFIX = "secret://"

export function secretsFileOf(ctrlRoot: string): string {
  return path.join(ctrlRoot, "secrets", "capabilities.json")
}

export function isSecretRef(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(SECRET_PREFIX)
}

export function sentinelOf(capId: string, field: string, key: string): string {
  return `${SECRET_PREFIX}${encodeURIComponent(capId)}/${encodeURIComponent(field)}/${encodeURIComponent(key)}`
}

export function secretStorageKey(sentinel: string): string | undefined {
  if (!isSecretRef(sentinel)) return undefined
  const parts = sentinel.slice(SECRET_PREFIX.length).split("/")
  if (parts.length !== 3) return undefined
  try {
    return `${decodeURIComponent(parts[0] as string)}:${decodeURIComponent(parts[1] as string)}:${decodeURIComponent(parts[2] as string)}`
  } catch {
    return undefined
  }
}

export function readSecrets(file: string): Record<string, string> {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return {}
  }
  const trimmed = text.trim()
  if (trimmed === "") return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isRecord(parsed)) return {}
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

export function writeSecrets(file: string, secrets: Record<string, string>): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {}
}

export function resolveSecretRef(sentinel: string, file: string): string | undefined {
  const key = secretStorageKey(sentinel)
  if (key === undefined) return undefined
  return readSecrets(file)[key]
}

function hintOf(value: string): string {
  if (value.length <= 4) return "••••"
  return `••••${value.slice(-4)}`
}

export function maskValue(value: unknown, file: string): unknown {
  if (!isSecretRef(value)) return value
  const stored = resolveSecretRef(value, file)
  return {
    $secret: true,
    ref: value,
    hasValue: stored !== undefined,
    hint: stored === undefined ? "••••" : hintOf(stored),
  }
}

export function maskConfigForApi(config: Record<string, unknown>, ctrlRoot: string): Record<string, unknown> {
  const file = secretsFileOf(ctrlRoot)
  const clone: Record<string, unknown> = { ...config }
  for (const field of ["env", "headers"]) {
    const value = clone[field]
    if (!isRecord(value)) continue
    const masked: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) masked[key] = maskValue(entry, file)
    clone[field] = masked
  }
  if (isRecord(clone.oauth) && clone.oauth.clientSecret !== undefined) {
    clone.oauth = { ...clone.oauth, clientSecret: maskValue(clone.oauth.clientSecret, file) }
  }
  return clone
}

export function resolveConfigSecrets(config: Record<string, unknown>, ctrlRoot: string): Record<string, unknown> {
  const file = secretsFileOf(ctrlRoot)
  const clone: Record<string, unknown> = { ...config }
  for (const field of ["env", "headers"]) {
    const value = clone[field]
    if (!isRecord(value)) continue
    const resolved: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (isSecretRef(entry)) {
        const stored = resolveSecretRef(entry, file)
        if (stored !== undefined) resolved[key] = stored
        continue
      }
      resolved[key] = entry
    }
    clone[field] = resolved
  }
  if (isRecord(clone.oauth) && isSecretRef(clone.oauth.clientSecret)) {
    const stored = resolveSecretRef(clone.oauth.clientSecret, file)
    const oauth: Record<string, unknown> = { ...clone.oauth }
    if (stored === undefined) delete oauth.clientSecret
    else oauth.clientSecret = stored
    clone.oauth = oauth
  }
  return clone
}

function existingSentinel(existing: Record<string, unknown> | undefined, field: string, key: string): string | undefined {
  if (existing === undefined) return undefined
  const values = existing[field]
  if (!isRecord(values)) return undefined
  const current = values[key]
  return isSecretRef(current) ? current : undefined
}

function secureValue(
  raw: unknown,
  capId: string,
  field: string,
  key: string,
  existing: Record<string, unknown> | undefined,
  secrets: Record<string, string>,
): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (isRecord(raw) && raw.$secret === true) {
    if (isSecretRef(raw.ref)) return raw.ref
    const prior = existingSentinel(existing, field, key)
    if (prior !== undefined) return prior
    return undefined
  }
  if (typeof raw !== "string") return undefined
  if (raw === "" || raw.startsWith("${") || raw.startsWith("!")) return raw
  if (isSecretRef(raw)) return raw
  const sentinel = sentinelOf(capId, field, key)
  secrets[secretStorageKey(sentinel) as string] = raw
  return sentinel
}

export function secureMcpConfig(
  capId: string,
  input: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
  ctrlRoot: string,
): Record<string, unknown> {
  const file = secretsFileOf(ctrlRoot)
  const secrets = readSecrets(file)
  const clone: Record<string, unknown> = { ...input }
  for (const field of ["env", "headers"]) {
    const value = clone[field]
    if (value === undefined) continue
    if (!isRecord(value)) continue
    const secured: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      const next = secureValue(entry, capId, field, key, existing, secrets)
      if (next === undefined) continue
      secured[key] = next
    }
    if (Object.keys(secured).length === 0) delete clone[field]
    else clone[field] = secured
  }
  if (isRecord(clone.oauth) && clone.oauth.clientSecret !== undefined) {
    const oauth: Record<string, unknown> = { ...clone.oauth }
    const next = secureValue(oauth.clientSecret, capId, "oauth", "clientSecret", existing, secrets)
    if (next === undefined) delete oauth.clientSecret
    else oauth.clientSecret = next
    clone.oauth = oauth
  }
  writeSecrets(file, secrets)
  return clone
}

export function pruneCapabilitySecrets(capId: string, ctrlRoot: string): void {
  const file = secretsFileOf(ctrlRoot)
  const secrets = readSecrets(file)
  let changed = false
  for (const key of Object.keys(secrets)) {
    if (!key.startsWith(`${capId}:`)) continue
    delete secrets[key]
    changed = true
  }
  if (changed) writeSecrets(file, secrets)
}

export function parseSource(value: unknown): CapabilitySource {
  if (!isRecord(value)) return { type: "" }
  const source: CapabilitySource = { type: typeof value.type === "string" ? value.type : "" }
  for (const key of ["path", "package", "ref", "version", "origin"] as const) {
    const entry = value[key]
    if (typeof entry === "string" && entry !== "") source[key] = entry
  }
  return source
}

export function parseValidation(value: unknown): CapabilityValidation | null {
  if (!isRecord(value) || typeof value.ok !== "boolean") return null
  const ok = value.ok === true
  const result: CapabilityValidation = { ok }
  if (typeof value.at === "string") result.at = value.at
  if (typeof value.error === "string") result.error = value.error
  if (isRecord(value.details)) result.details = value.details
  if (Array.isArray(value.warnings)) {
    result.warnings = value.warnings.filter((entry): entry is string => typeof entry === "string")
  }
  return result
}
