import { isRecord, oneLine } from "../shared/strings.ts"

export type LlmFailureKind = "quota" | "rate-limit"

export const QUOTA_ERROR_CODES = ["14018"] as const

export const QUOTA_BODY_MARKERS = ["insufficient_quota", "额度已用尽", "额度已耗尽", "配额已用尽", "配额已耗尽"] as const

function scalarField(payload: Record<string, unknown>, field: string): string | undefined {
  const value = payload[field]
  if (typeof value === "string") return value.trim() === "" ? undefined : value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return undefined
}

function errorPayload(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function errorField(payload: Record<string, unknown> | undefined, field: string): string | undefined {
  if (payload === undefined) return undefined
  const nested = isRecord(payload.error) ? payload.error : undefined
  const own = scalarField(payload, field)
  if (own !== undefined) return own
  return nested === undefined ? undefined : scalarField(nested, field)
}

export function isQuotaBody(body: string): boolean {
  if (body === "") return false
  const payload = errorPayload(body)
  if (payload === undefined) return QUOTA_BODY_MARKERS.some((marker) => body.includes(marker))
  if (errorField(payload, "type") === "insufficient_quota") return true
  const code = errorField(payload, "code")
  if (code !== undefined && (QUOTA_ERROR_CODES as readonly string[]).includes(code)) return true
  return false
}

export function failureKind(status: number, body: string): LlmFailureKind | undefined {
  if (isQuotaBody(body)) return "quota"
  return status === 429 ? "rate-limit" : undefined
}

export function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  if (text === "") return undefined
  const seconds = Number(text)
  if (Number.isFinite(seconds)) {
    if (seconds < 0) return undefined
    return Math.round(seconds * 1000)
  }
  const timestamp = Date.parse(text)
  if (!Number.isFinite(timestamp)) return undefined
  const waitMs = timestamp - Date.now()
  return waitMs > 0 ? waitMs : undefined
}

export function isRetryableStatus(status: number, kind?: LlmFailureKind): boolean {
  if (kind === "quota") return false
  return status === 408 || status === 429 || (status >= 500 && status < 600)
}

export const LLM_ERROR_BODY_CHARS = 300

export class LlmHttpError extends Error {
  readonly status: number
  readonly endpoint: string
  readonly body: string
  readonly retryAfterMs?: number
  readonly kind: LlmFailureKind | undefined
  readonly retryable: boolean

  constructor(
    status: number,
    endpoint: string,
    body: string,
    retryAfterMs?: number,
    kind?: LlmFailureKind,
  ) {
    super(`HTTP ${status} from ${endpoint}: ${body}`)
    this.name = "LlmHttpError"
    this.status = status
    this.endpoint = endpoint
    this.body = body
    this.retryAfterMs = retryAfterMs
    this.kind = kind ?? failureKind(status, body)
    this.retryable = isRetryableStatus(status, this.kind)
  }
}

export function streamOptionsRefused(error: LlmHttpError): boolean {
  return error.status === 400 && /stream_options|include_usage/i.test(error.body)
}

export function reasoningFieldRefused(error: LlmHttpError): boolean {
  if (error.status !== 400) return false
  const body = error.body
  if (/reasoning_content/i.test(body)) return true
  if (/reasoning_effort/i.test(body)) return false
  return /\breasoning\b|\bthinking\b/i.test(body)
}

export function clipSnippet(text: string, limit: number = LLM_ERROR_BODY_CHARS): string {
  const characters = Array.from(text)
  if (characters.length <= limit) return text
  const rest = characters.length - limit
  return `${characters.slice(0, limit).join("")}...<truncated ${rest} of ${characters.length} chars>`
}

export function clipBody(text: string): string {
  const compact = oneLine(text)
  if (compact === "") return "<empty body>"
  return clipSnippet(compact)
}

export function errorDetail(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  let depth = 0
  while (current !== undefined && current !== null && depth < 5) {
    const message = current instanceof Error ? current.message : String(current)
    const field = current as { name?: unknown; code?: unknown; errno?: unknown; syscall?: unknown }
    const code = typeof field.code === "string" && field.code !== "" ? field.code : typeof field.errno === "number" ? String(field.errno) : ""
    parts.push(code === "" ? message : `${message} [${code}]`)
    current = current instanceof Error ? current.cause : undefined
    depth += 1
  }
  return clipSnippet(parts.join(" <- "), 400)
}
