import type { FocusActorEventKind, FocusActorMessage, FocusActorSpec, FocusActorUsage } from "../ports/focus-actor.ts"
import { latestSessionFile } from "./focus-session.ts"

export const FOCUS_PROMPT_RETRY_DELAY_MS = 100
const FOCUS_ERROR_STACK_MAX = 2000

export interface FocusStepState {
  lastStep?: string
  lastModelError?: string
}

export function createFocusStepState(): FocusStepState {
  return {}
}

export function resetFocusStepPrompt(state: FocusStepState): void {
  state.lastStep = "prompt"
}

export function resolveIdleHibernateMs(spec: FocusActorSpec, daemonDefault: number | undefined): number | undefined {
  const specValue = positive(spec.limits?.idleHibernateMs)
  if (specValue !== undefined) return specValue
  return positive(daemonDefault)
}

export function positive(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

export function accumulateUsage(usage: FocusActorUsage, data: Record<string, unknown>): void {
  const nested = data.usage
  const source =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : data
  addTokenCount(usage, "promptTokens", source.promptTokens)
  addTokenCount(usage, "completionTokens", source.completionTokens)
  addTokenCount(usage, "cachedTokens", source.cachedTokens)
}

function addTokenCount(
  usage: FocusActorUsage,
  key: "promptTokens" | "completionTokens" | "cachedTokens",
  value: unknown,
): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return
  usage[key] += value
}

export function observeFocusActorEvent(
  state: FocusStepState,
  kind: FocusActorEventKind,
  data: Record<string, unknown>,
): void {
  if (kind === "turn_start") {
    state.lastStep = "turn_start"
    return
  }
  if (kind === "progress") {
    const phase = typeof data.phase === "string" ? data.phase : ""
    if (phase === "auto_retry_start") {
      const attempt = typeof data.attempt === "number" ? data.attempt : "?"
      const maxAttempts = typeof data.maxAttempts === "number" ? data.maxAttempts : "?"
      state.lastStep = `auto_retry_start(attempt ${attempt}/${maxAttempts})`
      const errorMessage = nonEmptyDataText(data.errorMessage)
      if (errorMessage !== undefined) state.lastModelError = errorMessage
      return
    }
    if (phase === "auto_retry_end") {
      const success = data.success === true
      const attempt = typeof data.attempt === "number" ? data.attempt : "?"
      state.lastStep = `auto_retry_end(success=${String(success)}, attempt=${attempt})`
      const finalError = nonEmptyDataText(data.finalError)
      if (finalError !== undefined) state.lastModelError = finalError
      else if (success) state.lastModelError = undefined
      return
    }
    if (phase !== "") state.lastStep = phase
    return
  }
  if (kind === "tool_call") {
    state.lastStep = `tool:${nonEmptyDataText(data.toolName) ?? "unknown"}`
    return
  }
  if (kind === "tool_result") {
    state.lastStep = `tool_result:${nonEmptyDataText(data.toolName) ?? "unknown"}`
    return
  }
  if (kind === "usage" && data.ok === false) {
    const error = nonEmptyDataText(data.error)
    if (error !== undefined) state.lastModelError = error
    return
  }
  if (kind === "turn_end") {
    state.lastStep = data.willRetry === true ? "agent_end(willRetry)" : "turn_end"
    return
  }
  if (kind === "error") state.lastStep = "error"
}

export interface FocusPromptRetryInput {
  error: unknown
  message: FocusActorMessage
  retried: boolean
  state: FocusStepState
  sessionDir: string
  isActive: () => boolean
  retry: (retried: boolean) => void
  fail: (payload: Record<string, unknown>) => void
}

export class FocusPromptRetryController {
  private timer: NodeJS.Timeout | undefined

  clear(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  handle(input: FocusPromptRetryInput): "retry" | "failed" | "stale" {
    if (!input.isActive()) return "stale"
    const transient = isTransientPromptError(input.error)
    if (transient && !input.retried) {
      this.clear()
      const timer = setTimeout(() => {
        this.timer = undefined
        if (!input.isActive()) return
        input.retry(true)
      }, FOCUS_PROMPT_RETRY_DELAY_MS)
      timer.unref?.()
      this.timer = timer
      return "retry"
    }
    input.fail(promptErrorPayload(input, transient))
    return "failed"
  }
}

function promptErrorPayload(input: FocusPromptRetryInput, retryable: boolean): Record<string, unknown> {
  const { error, message, retried, state } = input
  const causes: string[] = []
  const causeChain = errorCauseText(error)
  if (causeChain !== undefined) causes.push(causeChain)
  if (
    state.lastModelError !== undefined &&
    causeChain !== state.lastModelError &&
    !causes.includes(state.lastModelError)
  ) {
    causes.push(state.lastModelError)
  }
  const cause = causes.length > 0 ? causes.join(" | ") : errorText(error)
  const logPath = latestSessionFile(input.sessionDir) ?? input.sessionDir
  return {
    message: errorText(error),
    errorName: errorNameOf(error),
    stack: errorStack(error),
    cause,
    phase: "prompt",
    lastStep: state.lastStep ?? "prompt",
    retryable,
    retried,
    messageId: message.id,
    mode: message.mode,
    logPath,
    sessionDir: input.sessionDir,
  }
}

export function isTransientPromptError(error: unknown): boolean {
  return errorTextChain(error).some((text) => /already processing|compaction (?:is )?in progress/iu.test(text))
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function errorTextChain(error: unknown): string[] {
  const out: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (typeof current === "string") {
      const text = current.trim()
      if (text !== "") out.push(text)
      break
    }
    const record = errorRecord(current)
    if (record === undefined) {
      const text = String(current).trim()
      if (text !== "") out.push(text)
      break
    }
    const message = nonEmptyDataText(record.message)
    const code = nonEmptyDataText(record.code)
    if (message !== undefined) out.push(message)
    if (code !== undefined) out.push(code)
    current = record.cause
  }
  return out
}

function errorCauseText(error: unknown): string | undefined {
  const record = errorRecord(error)
  if (record === undefined) return undefined
  const parts: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = record.cause
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (typeof current === "string") {
      const text = current.trim()
      if (text !== "") parts.push(text)
      break
    }
    const currentRecord = errorRecord(current)
    if (currentRecord === undefined) {
      const text = String(current).trim()
      if (text !== "") parts.push(text)
      break
    }
    const message = nonEmptyDataText(currentRecord.message)
    const code = nonEmptyDataText(currentRecord.code)
    if (message !== undefined) parts.push(code === undefined ? message : `${message} (${code})`)
    else if (code !== undefined) parts.push(code)
    current = currentRecord.cause
  }
  return parts.length === 0 ? undefined : parts.join(" <- ")
}

function errorNameOf(error: unknown): string {
  const record = errorRecord(error)
  const name = record === undefined ? undefined : nonEmptyDataText(record.name)
  if (name !== undefined) return name
  if (error instanceof Error && error.constructor.name !== "") return error.constructor.name
  return "Error"
}

function errorStack(error: unknown): string {
  const record = errorRecord(error)
  const stack = record === undefined ? undefined : nonEmptyDataText(record.stack)
  const text = stack ?? `${errorNameOf(error)}: ${errorText(error)}`
  if (text.length <= FOCUS_ERROR_STACK_MAX) return text
  return `${text.slice(0, FOCUS_ERROR_STACK_MAX - 1)}…`
}

function nonEmptyDataText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}
