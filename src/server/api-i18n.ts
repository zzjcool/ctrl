import { localizeServerText } from "../shared/error-i18n.ts"
import type { Locale } from "../shared/i18n.ts"

interface ValidationLike {
  error?: unknown
  warnings?: unknown
}

function localizeList(value: unknown, locale: Locale): unknown {
  return Array.isArray(value) ? value.map((entry) => (typeof entry === "string" ? localizeServerText(entry, locale) : entry)) : value
}

function localizeValidation(value: unknown, locale: Locale): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  return {
    ...record,
    error: typeof record.error === "string" ? localizeServerText(record.error, locale) : record.error,
    warnings: localizeList(record.warnings, locale),
  }
}

function localizeCapability(value: unknown, locale: Locale): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  const next: Record<string, unknown> = { ...record }
  if ("validation" in record) next.validation = localizeValidation(record.validation, locale)
  return next
}

export function localizeCapabilityPayload<T>(value: T, locale: Locale): T {
  if (locale !== "en-US" || value === null || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if (Array.isArray(record.capabilities)) {
    return { ...record, capabilities: record.capabilities.map((entry) => localizeCapability(entry, locale)) } as T
  }
  if (Array.isArray(record.errors)) {
    return record as T
  }
  if ("ok" in record || "warnings" in record || "validation" in record || "field" in record) {
    return localizeCapability(localizeValidation(record, locale), locale) as T
  }
  if ("id" in record && "kind" in record) {
    return localizeCapability(record, locale) as T
  }
  return value
}
