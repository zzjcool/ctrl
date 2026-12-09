import { isRecord } from "../shared/strings.ts"

export const ARG_CHECK_PREFIX = "argument check: "

export type ArgIssueKind = "unknown-key" | "missing-required" | "type" | "enum"

export interface ArgIssue {
  kind: ArgIssueKind
  message: string
}

function issue(kind: ArgIssueKind, message: string): ArgIssue {
  return { kind, message }
}

const KNOWN_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"])

function actualType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function article(type: string): string {
  return type.startsWith("i") || type.startsWith("o") || type.startsWith("a") ? `an ${type}` : `a ${type}`
}

function fitsType(value: unknown, type: string): boolean | undefined {
  if (!KNOWN_TYPES.has(type)) return undefined
  if (type === "object") return isRecord(value)
  if (type === "array") return Array.isArray(value)
  if (type === "integer") return typeof value === "number" && Number.isInteger(value)
  if (type === "number") return typeof value === "number" && Number.isFinite(value)
  if (type === "null") return value === null
  return typeof value === type
}

function renderValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value)
  const type = actualType(value)
  if (type === "object" || type === "array") return type
  return String(value)
}

function renderOption(value: unknown): string {
  return typeof value === "string" ? value : renderValue(value)
}

function topLevelValueIssues(key: string, declared: Record<string, unknown>, value: unknown): ArgIssue[] {
  const issues: ArgIssue[] = []
  const allowed = declared.enum
  const type = declared.type
  let typeFits: boolean | undefined
  if (typeof type === "string") {
    typeFits = fitsType(value, type)
    if (typeFits === false) {
      issues.push(issue("type", `"${key}" should be ${article(type)}, got ${article(actualType(value))}`))
    }
  }
  if (typeFits !== false && Array.isArray(allowed) && allowed.length > 0) {
    if (!allowed.some((option) => Object.is(option, value))) {
      issues.push(issue("enum", `"${key}" must be one of: ${allowed.map(renderOption).join(", ")} (got ${renderValue(value)})`))
    }
  }
  return issues
}

function requiredNames(parameters: Record<string, unknown>): string[] {
  const required = parameters.required
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === "string") : []
}

function topLevelUnknownKeyIssues(properties: Record<string, unknown>, args: Record<string, unknown>): ArgIssue[] {
  const declaredNames = Object.keys(properties)
  if (declaredNames.length === 0) return []
  const allowed = declaredNames.join(", ")
  return Object.keys(args)
    .filter((key) => !Object.hasOwn(properties, key))
    .map((key) => issue("unknown-key", `unknown key "${key}" (allowed: ${allowed})`))
}

function topLevelRequiredIssues(parameters: Record<string, unknown>, args: Record<string, unknown>): ArgIssue[] {
  return requiredNames(parameters)
    .filter((key) => !Object.hasOwn(args, key))
    .map((key) => issue("missing-required", `missing required "${key}"`))
}

function topLevelValueIssuesList(properties: Record<string, unknown>, args: Record<string, unknown>): ArgIssue[] {
  const issues: ArgIssue[] = []
  for (const key of Object.keys(properties)) {
    if (!Object.hasOwn(args, key)) continue
    const declared = properties[key]
    if (!isRecord(declared)) continue
    issues.push(...topLevelValueIssues(key, declared, args[key]))
  }
  return issues
}

function topLevelIssues(parameters: Record<string, unknown>, args: Record<string, unknown>): ArgIssue[] {
  const properties = parameters.properties
  if (!isRecord(properties)) return []
  return [
    ...topLevelUnknownKeyIssues(properties, args),
    ...topLevelRequiredIssues(parameters, args),
    ...topLevelValueIssuesList(properties, args),
  ]
}

export function checkArgs(parameters: Record<string, unknown>, args: Record<string, unknown>): ArgIssue[] {
  if (!isRecord(parameters)) return []
  return topLevelIssues(parameters, isRecord(args) ? args : {})
}
