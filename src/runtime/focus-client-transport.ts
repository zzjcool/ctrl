import { connect } from "node:net"
import type { Socket } from "node:net"
import {
  encodeFocusFrame,
  isFocusDaemonResponse,
  parseFocusFrame,
  splitFocusFrames,
} from "./focus-protocol.ts"
import type {
  FocusDaemonFrame,
  FocusDaemonOp,
  FocusDaemonRequest,
} from "./focus-protocol.ts"

export interface FocusDaemonPing {
  pid: number
  version: number
  active: number
  running?: number
  workers?: boolean
  speed?: boolean
  buildId?: string
}

export interface DaemonProbe {
  status: "none" | "compatible" | "stale"
  ping?: FocusDaemonPing
  socket?: Socket
  rest?: string
  earlyFrames?: FocusDaemonFrame[]
}

export function parsePingData(data: unknown, fallbackPid: number | undefined): FocusDaemonPing | undefined {
  const record = asRecord(data)
  if (record === undefined) return undefined
  const rawPid = record.pid
  const pid = typeof rawPid === "number" && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : fallbackPid ?? 0
  const version = typeof record.version === "number" ? record.version : 0
  const active = typeof record.active === "number" ? record.active : 0
  const running = typeof record.running === "number" && Number.isFinite(record.running) ? record.running : undefined
  const buildId = typeof record.buildId === "string" && record.buildId.trim() !== "" ? record.buildId.trim() : undefined
  return {
    pid,
    version,
    active,
    ...(running === undefined ? {} : { running }),
    ...(record.workers === true ? { workers: true } : {}),
    ...(record.speed === true ? { speed: true } : {}),
    ...(buildId === undefined ? {} : { buildId }),
  }
}

export function probeFocusDaemon(input: {
  socketPath: string
  pingTimeoutMs: number
  buildId: string
  nextId: () => string
}): Promise<DaemonProbe> {
  const { socketPath, pingTimeoutMs, buildId, nextId } = input
  return new Promise<DaemonProbe>((resolve) => {
    let settled = false
    let buffer = ""
    const earlyFrames: FocusDaemonFrame[] = []
    let timer: NodeJS.Timeout | undefined
    const socket = connect(socketPath)
    const finish = (result: DaemonProbe): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      socket.removeListener("connect", onConnect)
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
      if (result.status === "none" && result.socket !== undefined) {
        try {
          result.socket.destroy()
        } catch {}
      }
      resolve(result)
    }
    const onConnect = (): void => {
      const id = nextId()
      try {
        socket.write(encodeFocusFrame({ id, op: "ping" }))
      } catch {
        finish({ status: "none" })
      }
    }
    const onData = (chunk: Buffer): void => {
      const split = splitFocusFrames(`${buffer}${chunk.toString("utf8")}`)
      buffer = split.rest
      for (const line of split.frames) {
        const frame = parseFocusFrame(line)
        if (frame === undefined) continue
        if (!isFocusDaemonResponse(frame)) {
          earlyFrames.push(frame)
          continue
        }
        if (!frame.ok) {
          finish({ status: "none" })
          return
        }
        const ping = parsePingData(frame.data, undefined)
        if (ping === undefined) {
          finish({ status: "stale", socket, rest: split.rest, earlyFrames })
          return
        }
        socket.pause()
        finish({
          status: ping.buildId === buildId ? "compatible" : "stale",
          ping,
          socket,
          rest: split.rest,
          earlyFrames,
        })
        return
      }
    }
    const onError = (): void => finish({ status: "none" })
    const onClose = (): void => finish({ status: "none" })
    timer = setTimeout(() => finish({ status: "none" }), pingTimeoutMs)
    timer.unref?.()
    socket.on("connect", onConnect)
    socket.on("data", onData)
    socket.on("error", onError)
    socket.on("close", onClose)
  })
}

export function rawFocusDaemonRequest(input: {
  socketPath: string
  op: FocusDaemonOp
  fields?: Record<string, unknown>
  timeoutMs: number
  nextId: () => string
}): Promise<unknown> {
  const { socketPath, op, fields = {}, timeoutMs, nextId } = input
  return new Promise<unknown>((resolve, reject) => {
    const socket = connect(socketPath)
    const id = nextId()
    let buffer = ""
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (error: Error | undefined, value?: unknown): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      socket.removeAllListeners("connect")
      socket.removeAllListeners("data")
      socket.removeAllListeners("error")
      socket.removeAllListeners("close")
      try {
        socket.destroy()
      } catch {}
      if (error !== undefined) reject(error)
      else resolve(value)
    }
    timer = setTimeout(() => finish(new Error(`focus daemon request timed out: ${op}`)), timeoutMs)
    timer.unref?.()
    socket.on("connect", () => {
      try {
        socket.write(encodeFocusFrame({ ...fields, id, op } as FocusDaemonRequest))
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    socket.on("data", (chunk: Buffer) => {
      const split = splitFocusFrames(`${buffer}${chunk.toString("utf8")}`)
      buffer = split.rest
      for (const line of split.frames) {
        const frame = parseFocusFrame(line)
        if (frame === undefined || !isFocusDaemonResponse(frame)) continue
        if (frame.id !== id) continue
        if (frame.ok) finish(undefined, frame.data)
        else finish(new Error(frame.error))
        return
      }
    })
    socket.on("error", (error: Error) => finish(error))
    socket.on("close", () => finish(new Error("focus daemon connection closed")))
  })
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
