import { localizeServerText } from "../shared/error-i18n.ts"
import type { Locale } from "../shared/i18n.ts"

interface VerdictLike {
  items?: Array<{ label?: unknown; detail?: unknown; knownBad?: unknown }>
}

interface AnomaliesLike {
  counts?: Array<{ label?: unknown }>
}

interface CostLike {
  notes?: unknown[]
}

interface QueueLike {
  error?: unknown
}

export interface LocalizableObserveReport {
  verdict?: VerdictLike
  anomalies?: AnomaliesLike
  cost?: CostLike
  queue?: QueueLike
}

function localizedText(value: unknown, locale: Locale): unknown {
  return typeof value === "string" ? localizeServerText(value, locale) : value
}

export function localizeObserveReport<T extends LocalizableObserveReport>(report: T, locale: Locale): T {
  if (locale !== "en-US") return report
  const next: T = { ...report }
  if (report.verdict && Array.isArray(report.verdict.items)) {
    next.verdict = {
      ...report.verdict,
      items: report.verdict.items.map((item) => ({
        ...item,
        label: localizedText(item.label, locale),
        detail: localizedText(item.detail, locale),
        knownBad: item.knownBad === null || item.knownBad === undefined ? item.knownBad : localizedText(item.knownBad, locale),
      })),
    }
  }
  if (report.anomalies && Array.isArray(report.anomalies.counts)) {
    next.anomalies = {
      ...report.anomalies,
      counts: report.anomalies.counts.map((item) => ({ ...item, label: localizedText(item.label, locale) })),
    }
  }
  if (report.cost && Array.isArray(report.cost.notes)) {
    next.cost = { ...report.cost, notes: report.cost.notes.map((note) => localizedText(note, locale)) }
  }
  if (report.queue && typeof report.queue.error === "string") {
    next.queue = { ...report.queue, error: localizedText(report.queue.error, locale) }
  }
  return next
}

export function localizeNotes<T>(value: T, locale: Locale): T {
  if (locale !== "en-US") return value
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.notes)) return value
  return { ...record, notes: record.notes.map((note) => localizedText(note, locale)) } as T
}

export function localizeSeriesLabels<T>(value: T, locale: Locale): T {
  if (locale !== "en-US") return value
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.series)) return value
  return {
    ...record,
    series: record.series.map((item) => {
      if (item === null || typeof item !== "object") return item
      const entry = item as Record<string, unknown>
      return { ...entry, label: localizedText(entry.label, locale) }
    }),
  } as T
}

export function localizeMetricsPayload<T>(value: T, locale: Locale): T {
  if (locale !== "en-US") return value
  const notes = localizeNotes(value, locale)
  const labels = localizeSeriesLabels(notes, locale)
  const record = labels as Record<string, unknown>
  if (record.usage !== null && typeof record.usage === "object" && !Array.isArray(record.usage)) {
    return { ...record, usage: localizeNotes(record.usage, locale) } as T
  }
  return labels
}
