interface TurnUsageView {
  outputTokens: number
  generatingMs: number
  steps: number
  live?: boolean
}

interface TurnEntryView<P extends string> {
  running: boolean
  rev?: number
  startedAt: string
  requestStartedAt: string
  partial: string
  thinking: string
  phase: P
  tool: string
  detail?: string
  step?: number
  contextTokens?: number
  usage?: TurnUsageView
  error?: string
  aborted: boolean
  endedAt?: string
  durationMs?: number
}

export interface TurnStateView<P extends string> {
  running: boolean
  rev?: number
  startedAt?: string
  requestStartedAt?: string
  partial?: string
  thinking?: string
  phase?: P
  tool?: string
  detail?: string
  step?: number
  contextTokens?: number
  usage?: TurnUsageView
  error?: string
  aborted?: boolean
  endedAt?: string
  durationMs?: number
}

export function turnUsageView(usage: TurnUsageView): TurnUsageView | undefined {
  if (!Number.isFinite(usage.outputTokens) || !Number.isFinite(usage.generatingMs) || usage.generatingMs <= 0) {
    return undefined
  }
  const live = usage.live === true
  return {
    outputTokens: Math.max(0, Math.round(usage.outputTokens)),
    generatingMs: Math.round(usage.generatingMs),
    steps: Math.max(live ? 0 : 1, Math.round(usage.steps)),
    ...(live ? { live: true } : {}),
  }
}

export function turnStateView<P extends string>(entry: TurnEntryView<P> | undefined): TurnStateView<P> {
  if (entry === undefined) return { running: false }
  const rev = typeof entry.rev === "number" && Number.isInteger(entry.rev) && entry.rev >= 0 ? entry.rev : undefined
  if (entry.running) {
    return {
      running: true,
      ...(rev === undefined ? {} : { rev }),
      startedAt: entry.startedAt,
      requestStartedAt: entry.requestStartedAt,
      phase: entry.phase,
      ...(entry.tool !== "" ? { tool: entry.tool } : {}),
      ...(typeof entry.detail === "string" && entry.detail !== "" ? { detail: entry.detail } : {}),
      ...(typeof entry.step === "number" && Number.isInteger(entry.step) && entry.step >= 1 ? { step: entry.step } : {}),
      ...(typeof entry.contextTokens === "number" && Number.isInteger(entry.contextTokens) && entry.contextTokens >= 1
        ? { contextTokens: entry.contextTokens }
        : {}),
      ...(entry.partial !== "" ? { partial: entry.partial } : {}),
      ...(entry.thinking !== "" ? { thinking: entry.thinking } : {}),
      ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
    }
  }
  return {
    running: false,
    ...(rev === undefined ? {} : { rev }),
    ...(rev !== undefined && typeof entry.startedAt === "string" && entry.startedAt !== "" ? { startedAt: entry.startedAt } : {}),
    phase: entry.phase,
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    ...(entry.aborted ? { aborted: true } : {}),
    ...(typeof entry.endedAt === "string" && entry.endedAt !== "" ? { endedAt: entry.endedAt } : {}),
    ...(typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
      ? { durationMs: entry.durationMs }
      : {}),
  }
}
