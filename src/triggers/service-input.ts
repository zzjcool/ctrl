import { TriggerError } from "./model.ts"

export function inputRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TriggerError(400, "request body must be a JSON object")
  }
  return raw as Record<string, unknown>
}

export function textInput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new TriggerError(400, "value must be a string")
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

export function boolInput(value: unknown, fallback: boolean, fieldName: string): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value === "boolean") return value
  if (value === 1 || value === "1" || value === "true") return true
  if (value === 0 || value === "0" || value === "false") return false
  throw new TriggerError(400, `${fieldName} must be a boolean`)
}

export function optionalBoolInput(value: unknown, fieldName: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  return boolInput(value, false, fieldName)
}
