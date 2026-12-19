export const CAPABILITY_KINDS = ["skill", "mcp", "extension"] as const

export type CapabilityKind = (typeof CAPABILITY_KINDS)[number]

export type CapabilityStatus = "ok" | "unchecked" | "error" | "disabled"

export interface CapabilitySource {
  type: string
  path?: string
  package?: string
  ref?: string
  version?: string
  origin?: string
}

export interface CapabilityValidation {
  ok: boolean
  at?: string
  error?: string
  details?: Record<string, unknown>
  warnings?: string[]
}

export interface Capability {
  id: string
  kind: CapabilityKind
  name: string
  description: string
  source: CapabilitySource
  config: Record<string, unknown>
  enabled: boolean
  validation: CapabilityValidation | null
  refs: number
  createdAt: string
  updatedAt: string
}

export interface CapabilityRef {
  id: string
  name: string
}

export interface CapabilityImportError {
  source: string
  message: string
}

export interface CapabilitySecrets {
  $secret: true
  ref?: string
  hasValue?: boolean
  hint?: string
}

export function isCapabilityKind(value: unknown): value is CapabilityKind {
  return typeof value === "string" && (CAPABILITY_KINDS as readonly string[]).includes(value)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function capabilityStatus(enabled: boolean, validation: unknown): CapabilityStatus {
  if (!enabled) return "disabled"
  if (!isRecord(validation)) return "unchecked"
  return validation.ok === true ? "ok" : "error"
}
