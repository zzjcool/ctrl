import type { IncomingMessage, ServerResponse } from "node:http"

export const BUS_TOPICS = [
  "turn.delta",
  "turn.state",
  "job.update",
  "focus.update",
  "proposal.update",
  "events.append",
] as const

export type BusTopic = (typeof BUS_TOPICS)[number]

export interface BusFrame {
  topic: BusTopic
  at: string
  data: unknown
}

export type BusListener = (frame: BusFrame) => void

export type Unsubscribe = () => void

export const SSE_HEARTBEAT_MS = 25_000

export const SSE_RETRY_MS = 3_000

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

export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export interface StreamSnapshot {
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

  private readonly connections = new Set<Connection>()

  private closed = false

  constructor(bus: EventBus, heartbeatMs: number = SSE_HEARTBEAT_MS) {
    this.bus = bus
    this.heartbeatMs = heartbeatMs
  }

  size(): number {
    return this.connections.size
  }

  open(
    request: IncomingMessage,
    response: ServerResponse,
    snapshot: () => StreamSnapshot,
  ): Connection {
    if (this.closed) throw new Error("the stream hub is closed")
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
    response.flushHeaders?.()
    const connection: Connection = { response, detach: () => undefined, timer: undefined }
    const write = (chunk: string): void => {
      if (connection.timer === undefined && !this.connections.has(connection)) return
      if (response.writableEnded || response.destroyed) return
      try {
        response.write(chunk)
      } catch {
        request.destroy()
      }
    }
    response.write(`retry: ${SSE_RETRY_MS}\n\n`)
    const frames = snapshot()
    response.write(sseFrame("hello", frames.hello))
    response.write(sseFrame("snapshot", frames.snapshot))
    connection.detach = this.bus.subscribe((frame) => {
      write(sseFrame(frame.topic, frame))
    })
    const timer = setInterval(() => {
      write(": heartbeat\n\n")
    }, this.heartbeatMs)
    timer.unref?.()
    connection.timer = timer
    this.connections.add(connection)
    const cleanup = (): void => {
      this.release(connection)
    }
    request.on("close", cleanup)
    response.on("close", cleanup)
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
