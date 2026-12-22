import { reasoningTextOf } from "../shared/reasoning.ts"
import { isRecord } from "../shared/strings.ts"

export const DEFAULT_LLM_FIRST_TOKEN_TIMEOUT_MS = 120_000

export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 30_000

const FIRST_TOKEN_ENV = "CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS"

const STREAM_IDLE_ENV = "CTRL_LLM_STREAM_IDLE_TIMEOUT_MS"

export type StreamStallPhase = "first" | "stream"

export class LlmStreamStallError extends Error {
  readonly phase: StreamStallPhase
  readonly timeoutMs: number

  constructor(phase: StreamStallPhase, timeoutMs: number) {
    super(
      phase === "stream"
        ? `LLM stream stalled: no new output for ${timeoutMs}ms`
        : `LLM stream stalled: no first output within ${timeoutMs}ms`,
    )
    this.name = "LlmStreamStallError"
    this.phase = phase
    this.timeoutMs = timeoutMs
  }
}

export interface StreamGuardOptions {
  firstTokenTimeoutMs?: number
  streamIdleTimeoutMs?: number
  env?: NodeJS.ProcessEnv
}

interface GuardLimits {
  firstMs: number
  idleMs: number
}

function positiveTimeout(explicit: number | undefined, raw: string | undefined, fallback: number): number {
  const rawValue = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw)
  const value = explicit === undefined ? rawValue : explicit
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function abortError(): Error {
  const error = new Error("LLM request aborted")
  error.name = "AbortError"
  return error
}

class GuardClock {
  private timer: ReturnType<typeof setTimeout> | undefined
  private timeoutError: LlmStreamStallError | undefined
  private readonly controller = new AbortController()
  private readonly parent: AbortSignal | undefined
  private readonly onParent = (): void => {
    this.controller.abort()
  }

  constructor(parent: AbortSignal | undefined) {
    this.parent = parent
    if (parent?.aborted === true) this.controller.abort()
    else parent?.addEventListener("abort", this.onParent, { once: true })
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  arm(phase: StreamStallPhase, ms: number): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = undefined
      const error = new LlmStreamStallError(phase, ms)
      this.timeoutError = error
      process.stderr.write(`ctrl: llm.idle phase=${phase === "stream" ? "stream" : "first-token"} timeout=${ms}ms\n`)
      this.controller.abort(error)
    }, ms)
  }

  clearTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  dispose(): void {
    this.clearTimer()
    this.parent?.removeEventListener("abort", this.onParent)
  }

  failure(): Error {
    return this.timeoutError ?? abortError()
  }
}

function waitWithAbort<T>(work: Promise<T>, signal: AbortSignal, failure: () => Error): Promise<T> {
  if (signal.aborted) return Promise.reject(failure())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(failure())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

function cleanHeaders(source: Headers): Headers {
  const headers = new Headers(source)
  headers.delete("content-encoding")
  headers.delete("content-length")
  return headers
}

function sseLineProgress(raw: string): boolean {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
  if (!line.startsWith("data:")) return false
  const data = line.slice(5).trim()
  if (data === "") return false
  if (data === "[DONE]") return true
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    return true
  }
  if (!isRecord(payload)) return true
  if (isRecord(payload.usage)) return true
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
  if (!isRecord(choice)) return false
  if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") return true
  const delta = isRecord(choice.delta) ? choice.delta : undefined
  if (delta === undefined) return false
  if (reasoningTextOf(delta) !== "") return true
  if (typeof delta.content === "string" && delta.content !== "") return true
  return Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0
}

function inspectSseChunk(buffer: string, text: string): { rest: string; progress: boolean } {
  const lines = (buffer + text).split("\n")
  const rest = lines.pop() ?? ""
  let progress = false
  for (const line of lines) {
    if (progress) continue
    if (sseLineProgress(line)) progress = true
  }
  return { rest, progress }
}

function guardResponseBody(
  body: ReadableStream<Uint8Array>,
  clock: GuardClock,
  contentType: string,
  limits: GuardLimits,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const sse = contentType.includes("text/event-stream")
  let buffer = ""
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    clock.dispose()
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await waitWithAbort(reader.read(), clock.signal, () => clock.failure())
        if (chunk.done) {
          finish()
          controller.close()
          return
        }
        let progress = true
        if (sse) {
          const inspected = inspectSseChunk(buffer, decoder.decode(chunk.value, { stream: true }))
          buffer = inspected.rest
          progress = inspected.progress
        }
        if (progress) clock.arm("stream", limits.idleMs)
        controller.enqueue(chunk.value)
      } catch (error) {
        finish()
        try {
          await reader.cancel()
        } catch {}
        controller.error(error)
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  })
}

async function guardedFetch(
  base: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  limits: GuardLimits,
): Promise<Response> {
  const clock = new GuardClock(init?.signal ?? undefined)
  clock.arm("first", limits.firstMs)
  try {
    const pending = base(input, { ...(init ?? {}), signal: clock.signal })
    const response = await waitWithAbort(pending, clock.signal, () => clock.failure())
    const body = response.body as ReadableStream<Uint8Array> | null | undefined
    const bodylessStatus = response.status === 204 || response.status === 205 || response.status === 304
    if (bodylessStatus || body === null || body === undefined || typeof body.getReader !== "function") {
      clock.dispose()
      return response
    }
    const stream = guardResponseBody(body, clock, response.headers.get("content-type") ?? "", limits)
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: cleanHeaders(response.headers),
    })
  } catch (error) {
    clock.dispose()
    throw error
  }
}

export function guardStreamFetch(base: typeof fetch, options: StreamGuardOptions = {}): typeof fetch {
  const env = options.env ?? process.env
  const limits: GuardLimits = {
    firstMs: positiveTimeout(options.firstTokenTimeoutMs, env[FIRST_TOKEN_ENV], DEFAULT_LLM_FIRST_TOKEN_TIMEOUT_MS),
    idleMs: positiveTimeout(options.streamIdleTimeoutMs, env[STREAM_IDLE_ENV], DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS),
  }
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> =>
    guardedFetch(base, input, init, limits)) as typeof fetch
}
