import { createHash } from "node:crypto"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const MAX_MESSAGE_BYTES = 128 * 1024

const MAX_CONTROL_BYTES = 125

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  426: "Upgrade Required",
  500: "Internal Server Error",
}

type SocketLike = Duplex & {
  setNoDelay?: (flag: boolean) => void
  setTimeout?: (ms: number) => void
}

export interface WsConnectionHandlers {
  onMessage?: (data: Buffer, isBinary: boolean) => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: Error) => void
  onPong?: () => void
  onDrain?: () => void
}

export interface WsUpgradeOptions {
  protocol?: string
  handlers?: WsConnectionHandlers
}

function rawHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  if (Array.isArray(value)) return value.join(",")
  return typeof value === "string" ? value : undefined
}

function hasToken(header: string | undefined, token: string): boolean {
  if (header === undefined) return false
  return header.split(",").some((part) => part.trim().toLowerCase() === token)
}

function validKey(key: string | undefined): key is string {
  const trimmed = key?.trim() ?? ""
  if (!/^[A-Za-z0-9+/]{22}==$/.test(trimmed)) return false
  try {
    return Buffer.from(trimmed, "base64").length === 16
  } catch {
    return false
  }
}

function validOpcode(opcode: number): boolean {
  return opcode === 0x0 || opcode === 0x1 || opcode === 0x2 || opcode === 0x8 || opcode === 0x9 || opcode === 0xa
}

function truncateReason(reason: string): Buffer {
  const raw = Buffer.from(reason, "utf8")
  if (raw.length <= 123) return raw
  let end = 123
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end -= 1
  return raw.subarray(0, end)
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length
  let header: Buffer
  if (length < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | opcode
    header[1] = length
  } else if (length <= 0xffff) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  if (length === 0) return header
  return Buffer.concat([header, payload])
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export class WsConnection {
  onMessage?: (data: Buffer, isBinary: boolean) => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: Error) => void
  onPong?: () => void
  onDrain?: () => void

  private readonly socket: SocketLike
  private chunks: Buffer[] = []
  private queued = 0
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private fragmentSize = 0
  private closeState = false
  private closeWritten = false
  private closeReceived = false
  private closeNotified = false
  private socketClosed = false
  private lastCloseCode = 1006
  private lastCloseReason = ""

  constructor(socket: SocketLike, head: Buffer = Buffer.alloc(0), handlers?: WsConnectionHandlers) {
    this.socket = socket
    if (handlers !== undefined) this.setHandlers(handlers)
    socket.setNoDelay?.(true)
    socket.setTimeout?.(0)
    socket.on("data", (chunk: Buffer | string) => {
      this.ingest(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    socket.on("close", () => {
      this.socketClosed = true
      this.notifyClose(this.lastCloseCode, this.lastCloseReason)
    })
    socket.on("end", () => {
      this.socketClosed = true
      this.notifyClose(this.lastCloseCode, this.lastCloseReason)
      if (!socket.destroyed) socket.destroy()
    })
    socket.on("error", (error: Error) => {
      this.emitError(error)
      this.socketClosed = true
      if (!socket.destroyed) socket.destroy()
      this.notifyClose(this.lastCloseCode, this.lastCloseReason)
    })
    socket.on("drain", () => {
      if (!this.closeState) this.safeCall(() => this.onDrain?.())
    })
    if (head.length > 0) {
      queueMicrotask(() => {
        if (!this.closeState && !this.socketClosed) this.ingest(head)
      })
    }
  }

  set handlers(handlers: WsConnectionHandlers) {
    this.setHandlers(handlers)
  }

  setHandlers(handlers: WsConnectionHandlers): void {
    if (handlers.onMessage !== undefined) this.onMessage = handlers.onMessage
    if (handlers.onClose !== undefined) this.onClose = handlers.onClose
    if (handlers.onError !== undefined) this.onError = handlers.onError
    if (handlers.onPong !== undefined) this.onPong = handlers.onPong
    if (handlers.onDrain !== undefined) this.onDrain = handlers.onDrain
  }

  get bufferedAmount(): number {
    return this.socket.writableLength
  }

  get closed(): boolean {
    return this.closeState
  }

  sendBinary(data: Buffer): void {
    if (this.closeState) return
    this.writeRaw(encodeFrame(0x2, data))
  }

  sendText(text: string): void {
    if (this.closeState) return
    this.writeRaw(encodeFrame(0x1, Buffer.from(text, "utf8")))
  }

  ping(): void {
    if (this.closeState) return
    this.writeRaw(encodeFrame(0x9, Buffer.alloc(0)))
  }

  close(code = 1000, reason = ""): void {
    if (this.closeState) return
    this.closeState = true
    this.lastCloseCode = code
    this.lastCloseReason = reason
    this.sendCloseFrame(code, reason)
    try {
      if (!this.socket.destroyed) this.socket.end()
    } catch {}
    this.scheduleDestroy()
  }

  terminate(): void {
    this.closeState = true
    try {
      if (!this.socket.destroyed) this.socket.destroy()
    } catch {}
    this.notifyClose(this.lastCloseCode, this.lastCloseReason)
  }

  private scheduleDestroy(): void {
    const timer = setTimeout(() => {
      try {
        if (!this.socket.destroyed) this.socket.destroy()
      } catch {}
    }, 500)
    timer.unref?.()
  }

  private sendCloseFrame(code: number, reason: string): void {
    if (this.closeWritten) return
    this.closeWritten = true
    const reasonBytes = truncateReason(reason)
    const payload = Buffer.allocUnsafe(2 + reasonBytes.length)
    payload.writeUInt16BE(code & 0xffff, 0)
    reasonBytes.copy(payload, 2)
    this.writeRaw(encodeFrame(0x8, payload))
  }

  private writeRaw(frame: Buffer): void {
    if (this.socket.destroyed || !this.socket.writable) return
    try {
      this.socket.write(frame)
    } catch (error) {
      this.emitError(toError(error))
    }
  }

  private safeCall(run: () => void): void {
    try {
      run()
    } catch (error) {
      this.emitError(toError(error))
    }
  }

  private emitError(error: Error): void {
    try {
      this.onError?.(error)
    } catch {}
  }

  private notifyClose(code: number, reason: string): void {
    if (this.closeNotified) return
    this.closeNotified = true
    this.safeCall(() => this.onClose?.(code, reason))
  }

  private fail(code: number, reason: string): void {
    if (this.closeState) return
    this.closeState = true
    this.lastCloseCode = code
    this.lastCloseReason = reason
    this.sendCloseFrame(code, reason)
    try {
      if (!this.socket.destroyed) this.socket.end()
    } catch {}
    this.scheduleDestroy()
  }

  private ingest(chunk: Buffer): void {
    if (this.closeState || this.socketClosed || chunk.length === 0) return
    this.chunks.push(chunk)
    this.queued += chunk.length
    try {
      this.drainFrames()
    } catch (error) {
      this.emitError(toError(error))
      this.fail(1011, "internal error")
    }
  }

  private peek(length: number): Buffer | undefined {
    if (this.queued < length) return undefined
    const out = Buffer.allocUnsafe(length)
    let offset = 0
    for (const chunk of this.chunks) {
      const need = length - offset
      if (need <= 0) break
      const take = Math.min(need, chunk.length)
      chunk.copy(out, offset, 0, take)
      offset += take
    }
    return out
  }

  private take(length: number): Buffer {
    const out = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const chunk = this.chunks[0]!
      const need = length - offset
      if (chunk.length <= need) {
        chunk.copy(out, offset)
        offset += chunk.length
        this.chunks.shift()
      } else {
        chunk.copy(out, offset, 0, need)
        this.chunks[0] = chunk.subarray(need)
        offset += need
      }
    }
    this.queued -= length
    return out
  }

  private drainFrames(): void {
    while (!this.closeState && this.queued >= 2) {
      const first = this.peek(2)!
      const b0 = first[0]!
      const b1 = first[1]!
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      const len7 = b1 & 0x7f
      if (rsv !== 0 || !validOpcode(opcode)) {
        this.fail(1002, "protocol error")
        return
      }
      if (!masked) {
        this.fail(1002, "unmasked frame")
        return
      }
      const isControl = opcode >= 0x8
      if (isControl && (!fin || len7 > MAX_CONTROL_BYTES)) {
        this.fail(1002, "invalid control frame")
        return
      }
      const headerLen = 2 + (len7 === 126 ? 2 : len7 === 127 ? 8 : 0) + 4
      if (this.queued < headerLen) return
      const header = this.peek(headerLen)!
      let payloadLen = len7
      if (len7 === 126) {
        payloadLen = header.readUInt16BE(2)
      } else if (len7 === 127) {
        const big = header.readBigUInt64BE(2)
        if (big > BigInt(MAX_MESSAGE_BYTES)) {
          this.fail(1009, "message too big")
          return
        }
        payloadLen = Number(big)
      }
      if (isControl) {
        if (payloadLen > MAX_CONTROL_BYTES) {
          this.fail(1002, "invalid control frame")
          return
        }
      } else {
        if (payloadLen > MAX_MESSAGE_BYTES) {
          this.fail(1009, "message too big")
          return
        }
        if (opcode === 0x0) {
          if (this.fragmentOpcode === 0) {
            this.fail(1002, "unexpected continuation")
            return
          }
          if (this.fragmentSize + payloadLen > MAX_MESSAGE_BYTES) {
            this.fail(1009, "message too big")
            return
          }
        } else if (this.fragmentOpcode !== 0) {
          this.fail(1002, "unexpected data frame")
          return
        }
      }
      if (this.queued < headerLen + payloadLen) return
      const frame = this.take(headerLen + payloadLen)
      const mask = frame.subarray(headerLen - 4, headerLen)
      const payload = frame.subarray(headerLen)
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] = payload[index]! ^ mask[index & 3]!
      }
      this.processFrame(fin, opcode, payload)
    }
  }

  private processFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      this.handleCloseFrame(payload)
      return
    }
    if (opcode === 0x9) {
      this.writeRaw(encodeFrame(0xa, payload))
      return
    }
    if (opcode === 0xa) {
      this.safeCall(() => this.onPong?.())
      return
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.safeCall(() => this.onMessage?.(payload, opcode === 0x2))
        return
      }
      this.fragmentOpcode = opcode
      this.fragmentSize = payload.length
      this.fragments = [payload]
      return
    }
    if (opcode === 0x0) {
      this.fragmentSize += payload.length
      if (this.fragmentSize > MAX_MESSAGE_BYTES) {
        this.fail(1009, "message too big")
        return
      }
      this.fragments.push(payload)
      if (!fin) return
      const data = Buffer.concat(this.fragments, this.fragmentSize)
      const binary = this.fragmentOpcode === 0x2
      this.fragments = []
      this.fragmentOpcode = 0
      this.fragmentSize = 0
      this.safeCall(() => this.onMessage?.(data, binary))
    }
  }

  private handleCloseFrame(payload: Buffer): void {
    if (payload.length === 1) {
      this.fail(1002, "invalid close frame")
      return
    }
    let code = 1000
    let reason = ""
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0)
      reason = payload.subarray(2).toString("utf8")
    }
    if (this.closeReceived || this.closeState) return
    this.closeReceived = true
    this.lastCloseCode = code
    this.lastCloseReason = reason
    this.closeState = true
    this.sendCloseFrame(code, reason)
    try {
      if (!this.socket.destroyed) this.socket.end()
    } catch {}
    this.notifyClose(code, reason)
    this.scheduleDestroy()
  }
}

export function upgradeWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: WsUpgradeOptions = {},
): WsConnection | undefined {
  if ((request.method ?? "").toUpperCase() !== "GET") return undefined
  if (!hasToken(rawHeader(request, "upgrade"), "websocket")) return undefined
  if (!hasToken(rawHeader(request, "connection"), "upgrade")) return undefined
  if (rawHeader(request, "sec-websocket-version")?.trim() !== "13") return undefined
  const key = rawHeader(request, "sec-websocket-key")
  if (!validKey(key)) return undefined
  const accept = createHash("sha1").update(`${key.trim()}${WS_GUID}`).digest("base64")
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ]
  const protocol = options.protocol?.trim()
  if (protocol !== undefined && protocol !== "") lines.push(`Sec-WebSocket-Protocol: ${protocol}`)
  lines.push("", "")
  try {
    socket.write(lines.join("\r\n"))
  } catch {
    return undefined
  }
  return new WsConnection(socket as SocketLike, head ?? Buffer.alloc(0), options.handlers)
}

export function rejectUpgrade(
  socket: Duplex,
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  try {
    const body = Buffer.from(JSON.stringify({ error: message }), "utf8")
    const lines = [
      `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}`,
      "Content-Type: application/json",
      `Content-Length: ${body.byteLength}`,
      "Connection: close",
    ]
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) continue
      lines.push(`${name}: ${value}`)
    }
    lines.push("", "")
    const head = Buffer.from(lines.join("\r\n"), "utf8")
    if (!socket.destroyed) {
      socket.write(Buffer.concat([head, body]))
      socket.end()
    } else {
      socket.destroy()
    }
  } catch {
    try {
      socket.destroy()
    } catch {}
  }
}
