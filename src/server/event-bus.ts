import type { IncomingMessage, ServerResponse } from "node:http"

export const BUS_TOPICS = [
  "turn.delta",
  "turn.state",
  "tool.execution",
  "job.update",
  "focus.update",
  "focus.actor.event",
  "proposal.update",
  "events.append",
  "preview.show",
  "inbox.update",
  "speed.update",
  "reading.position",
  "reading.owner",
] as const

type BusTopic = (typeof BUS_TOPICS)[number]

export interface BusFrame {
  topic: BusTopic
  at: string
  data: unknown
}

export interface StreamStats {
  active: number
}

type BusListener = (frame: BusFrame) => void

type Unsubscribe = () => void

export const SSE_HEARTBEAT_MS = 25_000

export const SSE_RETRY_MS = 3_000

const SSE_MAX_CONNECTIONS = 64

const SSE_MAX_BUFFER_BYTES = 256 * 1024

export const SSE_PATH = "/api/stream"

export function isBusTopic(value: unknown): value is BusTopic {
  return typeof value === "string" && (BUS_TOPICS as readonly string[]).includes(value)
}

export class EventBus {
  private readonly listeners = new Set<BusListener>()

  subscribe(listener: BusListener): Unsubscribe {
    this.listeners.add(listener)
    let live = true
    return () => {
      if (!live) return
      live = false
      this.listeners.delete(listener)
    }
  }

  size(): number {
    return this.listeners.size
  }

  publish(topic: BusTopic, data: unknown): void {
    if (this.listeners.size === 0) return
    const frame: BusFrame = { topic, at: new Date().toISOString(), data }
    for (const listener of [...this.listeners]) {
      try {
        listener(frame)
      } catch {
        continue
      }
    }
  }

  clear(): void {
    this.listeners.clear()
  }
}

export function sseFrame(event: string, data: unknown, id?: string | number): string {
  const prefix = id === undefined ? "" : `id: ${id}\n`
  return `${prefix}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validRevision(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined
  return value
}

function parseLastEventId(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

function requestHeader(request: IncomingMessage, name: string): string | undefined {
  const headers: Record<string, string | string[] | undefined> | undefined = request.headers
  if (headers === undefined) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    if (typeof value === "string") return value
    if (Array.isArray(value) && typeof value[0] === "string") return value[0]
  }
  return undefined
}

function queryLastEventId(request: IncomingMessage): string | undefined {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    return url.searchParams.get("lastEventId") ?? undefined
  } catch {
    return undefined
  }
}

function requestLastEventId(request: IncomingMessage): number | undefined {
  const header = parseLastEventId(requestHeader(request, "last-event-id"))
  if (header !== undefined) return header
  return parseLastEventId(queryLastEventId(request))
}

function snapshotReadingPosition(
  snapshot: unknown,
): { position: Record<string, unknown>; revision: number } | undefined {
  if (!isRecord(snapshot)) return undefined
  const position = snapshot.readingPosition
  if (!isRecord(position)) return undefined
  const revision = validRevision(position.revision)
  if (revision === undefined) return undefined
  return { position, revision }
}

function replaySseFrame(snapshot: unknown, lastEventId: number | undefined): string | undefined {
  if (lastEventId === undefined) return undefined
  const found = snapshotReadingPosition(snapshot)
  if (found === undefined || found.revision <= lastEventId) return undefined
  const updatedAt = found.position.updatedAt
  const at = typeof updatedAt === "string" ? updatedAt : new Date().toISOString()
  const envelope: BusFrame = { topic: "reading.position", at, data: found.position }
  return sseFrame("reading.position", envelope, String(found.revision))
}

function liveSseFrame(frame: BusFrame): string {
  if (frame.topic !== "reading.position") return sseFrame(frame.topic, frame)
  const revision = isRecord(frame.data) ? validRevision(frame.data.revision) : undefined
  if (revision === undefined) return sseFrame(frame.topic, frame)
  return sseFrame(frame.topic, frame, String(revision))
}

interface StreamSnapshot {
  hello: unknown
  snapshot: unknown
}

interface Connection {
  response: ServerResponse
  detach: Unsubscribe
  timer: NodeJS.Timeout | undefined
}

export class StreamHub {
  private readonly bus: EventBus

  private readonly heartbeatMs: number

  private readonly maxConnections: number

  private readonly connections = new Set<Connection>()

  private closed = false

  constructor(bus: EventBus, heartbeatMs: number = SSE_HEARTBEAT_MS, maxConnections: number = SSE_MAX_CONNECTIONS) {
    this.bus = bus
    this.heartbeatMs = heartbeatMs
    this.maxConnections = maxConnections
  }

  size(): number {
    return this.connections.size
  }

  stats(): StreamStats {
    return { active: this.connections.size }
  }

  open(
    request: IncomingMessage,
    response: ServerResponse,
    snapshot: () => StreamSnapshot,
  ): Connection {
    if (this.closed) throw new Error("the stream hub is closed")
    if (this.connections.size >= this.maxConnections) {
      throw new Error("too many active event streams")
    }
    const frames = snapshot()
    const lastEventId = requestLastEventId(request)
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
    response.flushHeaders?.()
    const connection: Connection = { response, detach: () => undefined, timer: undefined }
    const cleanup = (): void => {
      this.release(connection)
    }
    const write = (chunk: string): void => {
      if (!this.connections.has(connection)) return
      if (response.writableEnded || response.destroyed) {
        this.release(connection)
        return
      }
      if (typeof response.writableLength === "number" && response.writableLength > SSE_MAX_BUFFER_BYTES) {
        this.release(connection)
        request.destroy()
        return
      }
      try {
        response.write(chunk)
      } catch {
        this.release(connection)
        request.destroy()
      }
    }
    this.connections.add(connection)
    request.on("close", cleanup)
    request.on("error", cleanup)
    response.on("close", cleanup)
    response.on("error", cleanup)
    write(`retry: ${SSE_RETRY_MS}\n\n`)
    write(sseFrame("hello", frames.hello))
    write(sseFrame("snapshot", frames.snapshot))
    const replay = replaySseFrame(frames.snapshot, lastEventId)
    if (replay !== undefined) write(replay)
    if (!this.connections.has(connection)) return connection
    connection.detach = this.bus.subscribe((frame) => {
      write(liveSseFrame(frame))
    })
    const timer = setInterval(() => {
      write(": heartbeat\n\n")
    }, this.heartbeatMs)
    timer.unref?.()
    connection.timer = timer
    return connection
  }

  closeAll(): void {
    this.closed = true
    for (const connection of [...this.connections]) {
      this.release(connection)
      try {
        if (!connection.response.writableEnded) connection.response.end()
      } catch {
        continue
      }
    }
    this.connections.clear()
  }

  private release(connection: Connection): void {
    if (connection.timer !== undefined) {
      clearInterval(connection.timer)
      connection.timer = undefined
    }
    connection.detach()
    connection.detach = () => undefined
    this.connections.delete(connection)
  }
}
