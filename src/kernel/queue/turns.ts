export interface TurnUsageView {
  outputTokens: number
  generatingMs: number
  steps: number
  live?: boolean
}

export interface TurnEntryView<P extends string> {
  running: boolean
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
}

export interface TurnStateView<P extends string> {
  running: boolean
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
  if (entry.running) {
    return {
      running: true,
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
    phase: entry.phase,
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    ...(entry.aborted ? { aborted: true } : {}),
  }
}
