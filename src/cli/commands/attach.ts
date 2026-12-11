import { errorMessage } from "../../shared/strings.ts"
import { SSE_PATH, SSE_RETRY_MS } from "../../server/event-bus.ts"
import { MAX_EVENTS_PER_CALL } from "../../server/route-shared.ts"
import { apiRequest, baseUrl, bearerHeaders, flatLine, requestOf, tokenOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"
import { AGENT_EVENTS_PATH, LOG_LINE_CHARS, LOG_VIEW, eventLine, eventsPath } from "./log.ts"
import type { CliEvent, CliEventsPayload } from "./log.ts"

export interface AttachOptions extends ClientOptions {
  tail?: number
  signal?: AbortSignal
}

export interface SseChunk {
  event?: string
  data?: string
  retry?: number
}

interface Sink {
  event: (event: CliEvent, line: string) => void
  frame: (topic: string, payload: unknown, line: () => string) => void
}

interface AttachContext {
  options: AttachOptions
  state: { lastSeq: number; retry: number }
  sink: Sink
  err: (line: string) => void
  signal: AbortSignal
}

export function splitSse(buffer: string): { blocks: string[]; rest: string } {
  const parts = buffer.split(/\r?\n\r?\n/u)
  const rest = parts.pop() ?? ""
  return { blocks: parts, rest }
}

export function parseSseBlock(block: string): SseChunk | undefined {
  const chunk: SseChunk = {}
  let data = ""
  for (const line of block.split(/\r?\n/u)) {
    if (line === "" || line.startsWith(":")) continue
    const at = line.indexOf(":")
    const field = at < 0 ? line : line.slice(0, at)
    const raw = at < 0 ? "" : line.slice(at + 1)
    const value = raw.startsWith(" ") ? raw.slice(1) : raw
    if (field === "event") chunk.event = value
    else if (field === "data") data = data === "" ? value : `${data}\n${value}`
    else if (field === "retry") chunk.retry = retryMs(value)
  }
  if (data !== "") chunk.data = data
  const empty = chunk.event === undefined && chunk.data === undefined && chunk.retry === undefined
  return empty ? undefined : chunk
}

function retryMs(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) return undefined
  const parsed = Number.parseInt(trimmed, 10)
  return parsed > 0 ? parsed : undefined
}

function decodeData(raw: string | undefined): unknown {
  if (raw === undefined || raw === "") return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function sinkOf(options: ClientOptions): Sink {
  const { out } = writers(options)
  if (options.json !== true) {
    return {
      event: (_event, line) => out(line),
      frame: (_topic, _payload, line) => out(line()),
    }
  }
  return {
    event: (event) => out(JSON.stringify({ kind: "event", event })),
    frame: (topic, payload) => out(JSON.stringify({ kind: "frame", topic, payload })),
  }
}

function frameLine(topic: string, payload: unknown): string {
  const inner =
    payload !== null && typeof payload === "object" && "data" in payload ? (payload as { data: unknown }).data : payload
  return `${topic}: ${flatLine(JSON.stringify(inner), LOG_LINE_CHARS)}`
}

function helloLine(payload: unknown): string {
  const hello = (payload ?? {}) as { logId?: unknown; heartbeatMs?: unknown }
  const agent = typeof hello.logId === "string" && hello.logId !== "" ? hello.logId : "agent"
  const beat = typeof hello.heartbeatMs === "number" ? Math.round(hello.heartbeatMs / 1_000) : 0
  return beat > 0 ? `attached — agent ${agent}, heartbeat ${beat}s` : `attached — agent ${agent}`
}

function printEvents(events: readonly CliEvent[], context: AttachContext): void {
  const width = String(Math.max(0, ...events.map((event) => event.seq ?? 0))).length
  for (const event of events) {
    context.sink.event(event, `${String(event.seq ?? 0).padStart(width)} ${eventLine(event)}`)
  }
}

function lastSeqOf(events: readonly CliEvent[], fallback: number): number {
  const last = events.at(-1)
  return typeof last?.seq === "number" ? Math.max(fallback, last.seq) : fallback
}

async function drain(context: AttachContext): Promise<void> {
  for (;;) {
    const path = `${AGENT_EVENTS_PATH}?view=${LOG_VIEW}&since=${context.state.lastSeq + 1}`
    const payload = await apiRequest<CliEventsPayload>(path, requestOf(context.options))
    const events = payload.events ?? []
    if (events.length === 0) return
    printEvents(events, context)
    context.state.lastSeq = lastSeqOf(events, context.state.lastSeq)
    if (events.length < MAX_EVENTS_PER_CALL) return
  }
}

async function onFrame(topic: string, raw: string | undefined, context: AttachContext): Promise<void> {
  const payload = decodeData(raw)
  if (topic === "hello") {
    context.sink.frame(topic, payload, () => helloLine(payload))
    return
  }
  if (topic === "snapshot") return
  if (topic === "events.append") {
    if (context.options.json === true) context.sink.frame(topic, payload, () => "")
    try {
      await drain(context)
    } catch (error) {
      context.err(`ctrl: ${errorMessage(error)}`)
    }
    return
  }
  context.sink.frame(topic, payload, () => frameLine(topic, payload))
}

async function pump(body: ReadableStream<Uint8Array>, context: AttachContext): Promise<number> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  try {
    for (;;) {
      const read = await reader.read()
      if (read.done) break
      pending += decoder.decode(read.value, { stream: true })
      const split = splitSse(pending)
      pending = split.rest
      for (const block of split.blocks) {
        const chunk = parseSseBlock(block)
        if (chunk === undefined) continue
        if (chunk.retry !== undefined) context.state.retry = chunk.retry
        if (chunk.event === undefined) continue
        await onFrame(chunk.event, chunk.data, context)
      }
    }
  } catch (error) {
    if (!context.signal.aborted) throw error
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return context.state.retry
}

async function followStream(context: AttachContext, onOpen: () => void): Promise<number> {
  const env = context.options.env ?? process.env
  const url = `${baseUrl(context.options, env)}${SSE_PATH}`
  const headers = { accept: "text/event-stream", ...bearerHeaders(tokenOf(context.options)) }
  const send = context.options.fetch ?? globalThis.fetch
  let response: Response
  try {
    response = await send(url, { headers, signal: context.signal })
  } catch (error) {
    throw new Error(`GET ${SSE_PATH} failed: ${errorMessage(error)}`)
  }
  if (response.status !== 200) throw new Error(`GET ${SSE_PATH} failed with ${response.status}`)
  const body = response.body
  if (body === null) throw new Error(`GET ${SSE_PATH} answered without a stream`)
  onOpen()
  return await pump(body, context)
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const until = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, ms))])
    until.addEventListener("abort", () => resolve(), { once: true })
  })
}

async function reconnect(context: AttachContext, retry: number, why: string): Promise<void> {
  context.err(`ctrl: ${why} — reconnecting in ${retry}ms`)
  await pause(retry, context.signal)
}

async function follow(context: AttachContext): Promise<number> {
  let connected = false
  for (;;) {
    if (context.signal.aborted) return 0
    try {
      const retry = await followStream(context, () => {
        connected = true
      })
      if (context.signal.aborted) return 0
      await reconnect(context, retry, "the stream closed")
    } catch (error) {
      if (context.signal.aborted) return 0
      if (!connected) {
        context.err(`ctrl: ${errorMessage(error)}`)
        return 1
      }
      await reconnect(context, context.state.retry, errorMessage(error))
    }
  }
}

function trapSignals(outer: AbortSignal | undefined, inner: AbortController): () => void {
  if (outer !== undefined) {
    if (outer.aborted) inner.abort()
    const forward = (): void => inner.abort()
    outer.addEventListener("abort", forward, { once: true })
    return () => outer.removeEventListener("abort", forward)
  }
  const stop = (): void => inner.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  return () => {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  }
}

async function tail(context: AttachContext, count: number): Promise<boolean> {
  try {
    const payload = await apiRequest<CliEventsPayload>(eventsPath(count, LOG_VIEW), requestOf(context.options))
    const events = payload.events ?? []
    printEvents(events, context)
    context.state.lastSeq = lastSeqOf(events, context.state.lastSeq)
    return true
  } catch (error) {
    context.err(`ctrl: ${errorMessage(error)}`)
    return false
  }
}

export async function runAttachCommand(options: AttachOptions): Promise<number> {
  const { err } = writers(options)
  const abort = new AbortController()
  const release = trapSignals(options.signal, abort)
  const state = { lastSeq: 0, retry: SSE_RETRY_MS }
  const context: AttachContext = { options, state, sink: sinkOf(options), err, signal: abort.signal }
  try {
    if (options.tail !== undefined && !(await tail(context, options.tail))) return 1
    return await follow(context)
  } finally {
    release()
  }
}
