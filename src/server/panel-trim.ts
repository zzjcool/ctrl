const PANEL_JOB_TASK_MAX_CHARS = 48

const PANEL_EVIDENCE_MAX_CHARS = 40

const PANEL_DELIVERABLE_MAX_CHARS = 120

const PANEL_USAGE_KEYS = [
  "calls",
  "promptTokens",
  "completionTokens",
  "cachedTokens",
  "steps",
  "cacheRate",
  "totalTokens",
  "durationMs",
  "avgMs",
  "ttftMs",
  "okCalls",
  "errorCalls",
] as const

function clipPanelText(value: string, max: number): string {
  if (value.length <= max) return value
  const points = Array.from(value)
  if (points.length <= max) return value
  return `${points.slice(0, max).join("")}…`
}

function trimPanelUsage(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value
  const source = value as Record<string, unknown>
  const trimmed: Record<string, unknown> = {}
  for (const key of PANEL_USAGE_KEYS) {
    if (Object.hasOwn(source, key)) trimmed[key] = source[key]
  }
  return trimmed
}

function trimPanelJob(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value
  const source = value as Record<string, unknown>
  const trimmed: Record<string, unknown> = { ...source }
  if (typeof source.task === "string") trimmed.task = clipPanelText(source.task, PANEL_JOB_TASK_MAX_CHARS)
  return trimmed
}

function trimPanelEvidence(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map((entry) => (typeof entry === "string" ? clipPanelText(entry, PANEL_EVIDENCE_MAX_CHARS) : entry))
}

export function trimPanelItem(value: Record<string, unknown>): Record<string, unknown> {
  const trimmed: Record<string, unknown> = { ...value }
  if (Array.isArray(value.jobs)) trimmed.jobs = value.jobs.map(trimPanelJob)
  if (Object.hasOwn(value, "usage")) trimmed.usage = trimPanelUsage(value.usage)
  if (Array.isArray(value.evidence)) trimmed.evidence = trimPanelEvidence(value.evidence)
  if (typeof value.deliverable === "string") {
    trimmed.deliverable = clipPanelText(value.deliverable, PANEL_DELIVERABLE_MAX_CHARS)
  }
  return trimmed
}
