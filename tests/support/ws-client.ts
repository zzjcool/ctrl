import { randomBytes } from "node:crypto"
import net from "node:net"

export interface WsEvent {
  type: "text" | "binary" | "close" | "ping" | "pong"
  data: Buffer
  text?: string
  code?: number
  reason?: string
}

export interface WsClientOptions {
  port: number
  host?: string
  path: string
  headers?: Record<string, string | null>
  timeoutMs?: number
  autoPong?: boolean
}

export class WsUpgradeError extends Error {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string

  constructor(status: number, headers: Record<string, string>, body: string) {
    super(`websocket upgrade failed with status ${status}: ${body}`)
    this.name = "WsUpgradeError"
    this.status = status
    this.headers = headers
    this.body = body
  }
}

interface Waiter {
  predicate: (event: WsEvent) => boolean
  resolve: (event: WsEvent) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

function defaultHeaders(host: string, port: number, key: string): Map<string, { name: string; value: string }> {
  const map = new Map<string, { name: string; value: string }>()
  const hostHeader = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`
  map.set("host", { name: "Host", value: hostHeader })
  map.set("upgrade", { name: "Upgrade", value: "websocket" })
  map.set("connection", { name: "Connection", value: "Upgrade" })
  map.set("sec-websocket-version", { name: "Sec-WebSocket-Version", value: "13" })
  map.set("sec-websocket-key", { name: "Sec-WebSocket-Key", value: key })
  return map
}

function applyHeaders(
  headers: Map<string, { name: string; value: string }>,
  extra: Record<string, string | null> | undefined,
): void {
  if (extra === undefined) return
  for (const [name, value] of Object.entries(extra)) {
    const key = name.toLowerCase()
    if (value === null) {
      headers.delete(key)
      continue
    }
    headers.set(key, { name, value })
  }
}

function parseResponseHead(text: string): { status: number; headers: Record<string, string> } {
  const lines = text.split("\r\n")
  const statusLine = lines[0] ?? ""
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/u.exec(statusLine)
  const status = match === null ? 0 : Number.parseInt(match[1]!, 10)
  const headers: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    headers[name] = value
  }
  return { status, headers }
}

export class TestWsClient {
  readonly responseHeaders: Record<string, string>

  private readonly socket: net.Socket
  private readonly autoPong: boolean
  private readonly events: WsEvent[] = []
  private readonly waiters: Waiter[] = []
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private fragmentSize = 0
  private closeEmitted = false
  private socketClosed = false

  constructor(socket: net.Socket, responseHeaders: Record<string, string>, options: WsClientOptions) {
    this.socket = socket
    this.responseHeaders = responseHeaders
    this.autoPong = options.autoPong !== false
    socket.setNoDelay(true)
    socket.on("data", (chunk: Buffer) => this.feed(chunk))
    socket.on("error", () => {
      this.socketClosed = true
      this.socket.destroy()
    })
    socket.on("close", () => this.handleSocketClose())
  }

  sendFrame(
    opcode: number,
    payload: Buffer | string | Uint8Array = Buffer.alloc(0),
    options: { fin?: boolean; masked?: boolean } = {},
  ): void {
    if (this.socket.destroyed) return
    const data = Buffer.isBuffer(payload)
      ? payload
      : typeof payload === "string"
        ? Buffer.from(payload, "utf8")
        : Buffer.from(payload)
    const fin = options.fin !== false
    const masked = options.masked !== false
    const length = data.length
    let header: Buffer
    if (length < 126) {
      header = Buffer.allocUnsafe(2)
      header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
      header[1] = (masked ? 0x80 : 0) | length
    } else if (length <= 0xffff) {
      header = Buffer.allocUnsafe(4)
      header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
      header[1] = (masked ? 0x80 : 0) | 126
      header.writeUInt16BE(length, 2)
    } else {
      header = Buffer.allocUnsafe(10)
      header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
      header[1] = (masked ? 0x80 : 0) | 127
      header.writeBigUInt64BE(BigInt(length), 2)
    }
    const parts: Buffer[] = [header]
    if (masked) {
      const mask = randomBytes(4)
      parts.push(mask)
      const body = Buffer.allocUnsafe(length)
      for (let index = 0; index < length; index += 1) {
        body[index] = data[index]! ^ mask[index & 3]!
      }
      parts.push(body)
    } else if (length > 0) {
      parts.push(data)
    }
    try {
      this.socket.write(Buffer.concat(parts))
    } catch {}
  }

  sendRaw(bytes: Buffer): void {
    if (this.socket.destroyed) return
    try {
      this.socket.write(bytes)
    } catch {}
  }

  sendText(text: string): void {
    this.sendFrame(0x1, Buffer.from(text, "utf8"))
  }

  sendBinary(data: Buffer): void {
    this.sendFrame(0x2, data)
  }

  sendPing(data: Buffer = Buffer.alloc(0)): void {
    this.sendFrame(0x9, data)
  }

  sendPong(data: Buffer = Buffer.alloc(0)): void {
    this.sendFrame(0xa, data)
  }

  sendClose(code = 1000, reason = ""): void {
    const reasonBytes = Buffer.from(reason, "utf8")
    const payload = Buffer.allocUnsafe(2 + reasonBytes.length)
    payload.writeUInt16BE(code & 0xffff, 0)
    reasonBytes.copy(payload, 2)
    this.sendFrame(0x8, payload)
  }

  close(code = 1000, reason = ""): void {
    this.sendClose(code, reason)
    try {
      this.socket.end()
    } catch {}
  }

  terminate(): void {
    try {
      this.socket.destroy()
    } catch {}
  }

  nextEvent(timeoutMs = 2000): Promise<WsEvent> {
    return this.waitFor(() => true, timeoutMs)
  }

  waitFor(predicate: (event: WsEvent) => boolean, timeoutMs = 2000): Promise<WsEvent> {
    const existing = this.events.findIndex(predicate)
    if (existing !== -1) {
      const [event] = this.events.splice(existing, 1)
      return Promise.resolve(event!)
    }
    return new Promise<WsEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index !== -1) this.waiters.splice(index, 1)
        reject(new Error(`timed out after ${timeoutMs}ms waiting for websocket event`))
      }, timeoutMs)
      timer.unref?.()
      const waiter: Waiter = { predicate, resolve, reject, timer }
      this.waiters.push(waiter)
    })
  }

  waitClose(timeoutMs = 2000): Promise<WsEvent> {
    return this.waitFor((event) => event.type === "close", timeoutMs)
  }

  private pushEvent(event: WsEvent): void {
    this.events.push(event)
    for (let index = 0; index < this.waiters.length; index += 1) {
      const waiter = this.waiters[index]!
      const found = this.events.findIndex(waiter.predicate)
      if (found === -1) continue
      const [matched] = this.events.splice(found, 1)
      this.waiters.splice(index, 1)
      index -= 1
      clearTimeout(waiter.timer)
      waiter.resolve(matched!)
    }
  }

  private handleSocketClose(): void {
    this.socketClosed = true
    if (this.closeEmitted) return
    this.closeEmitted = true
    this.pushEvent({ type: "close", data: Buffer.alloc(0), code: 1006, reason: "" })
  }

  feed(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!
      const b1 = this.buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      const len7 = b1 & 0x7f
      const headerLen = 2 + (len7 === 126 ? 2 : len7 === 127 ? 8 : 0) + (masked ? 4 : 0)
      if (this.buffer.length < headerLen) return
      let length = len7
      if (len7 === 126) length = this.buffer.readUInt16BE(2)
      else if (len7 === 127) length = Number(this.buffer.readBigUInt64BE(2))
      const total = headerLen + length
      if (this.buffer.length < total) return
      const payload = Buffer.from(this.buffer.subarray(headerLen, total))
      if (masked) {
        const mask = this.buffer.subarray(headerLen - 4, headerLen)
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] = payload[index]! ^ mask[index & 3]!
        }
      }
      this.buffer = Buffer.from(this.buffer.subarray(total))
      this.handleFrame(fin, opcode, payload)
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      let code = 1005
      let reason = ""
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0)
        reason = payload.subarray(2).toString("utf8")
      }
      if (!this.closeEmitted) {
        this.closeEmitted = true
        this.pushEvent({ type: "close", data: payload, code, reason })
      }
      return
    }
    if (opcode === 0x9) {
      this.pushEvent({ type: "ping", data: payload })
      if (this.autoPong) this.sendPong(payload)
      return
    }
    if (opcode === 0xa) {
      this.pushEvent({ type: "pong", data: payload })
      return
    }
    if (opcode === 0x0) {
      this.fragments.push(payload)
      this.fragmentSize += payload.length
      if (!fin) return
      const data = Buffer.concat(this.fragments, this.fragmentSize)
      const type = this.fragmentOpcode === 0x2 ? "binary" : "text"
      this.fragments = []
      this.fragmentOpcode = 0
      this.fragmentSize = 0
      this.pushData(type, data)
      return
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this.fragmentOpcode = opcode
        this.fragments = [payload]
        this.fragmentSize = payload.length
        return
      }
      this.pushData(opcode === 0x2 ? "binary" : "text", payload)
    }
  }

  private pushData(type: "text" | "binary", data: Buffer): void {
    if (type === "text") {
      this.pushEvent({ type: "text", data, text: data.toString("utf8") })
    } else {
      this.pushEvent({ type: "binary", data })
    }
  }

  get isSocketClosed(): boolean {
    return this.socketClosed
  }
}

function requestHeadOf(host: string, options: WsClientOptions): string {
  const key = randomBytes(16).toString("base64")
  const headers = defaultHeaders(host, options.port, key)
  applyHeaders(headers, options.headers)
  return [
    `GET ${options.path} HTTP/1.1`,
    ...Array.from(headers.values()).map((entry) => `${entry.name}: ${entry.value}`),
    "",
    "",
  ].join("\r\n")
}

class UpgradeHandshake {
  private received = Buffer.alloc(0)
  private handshakeDone = false
  private settled = false
  private expectedBodyLength = 0
  private rejectHeaders: Record<string, string> = {}
  private rejectStatus = 0
  private readonly socket: net.Socket
  private readonly options: WsClientOptions
  private readonly head: string
  private readonly resolve: (client: TestWsClient) => void
  private readonly reject: (error: Error) => void
  private readonly timer: NodeJS.Timeout

  constructor(
    socket: net.Socket,
    options: WsClientOptions,
    head: string,
    resolve: (client: TestWsClient) => void,
    reject: (error: Error) => void,
    timeoutMs: number,
  ) {
    this.socket = socket
    this.options = options
    this.head = head
    this.resolve = resolve
    this.reject = reject
    this.timer = setTimeout(() => {
      this.finishError(new Error(`timed out after ${timeoutMs}ms connecting websocket`))
    }, timeoutMs)
    this.timer.unref?.()
    socket.on("connect", this.onConnect)
    socket.on("data", this.onData)
    socket.on("error", this.onError)
    socket.on("end", this.onEnd)
    socket.on("close", this.onClose)
  }

  private readonly onConnect = (): void => {
    try {
      this.socket.write(this.head)
    } catch (error) {
      this.finishError(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private readonly onData = (chunk: Buffer): void => {
    this.received = Buffer.concat([this.received, chunk])
    if (!this.handshakeDone) {
      this.parseHead()
      return
    }
    if (this.received.length >= this.expectedBodyLength) {
      this.finishReject(this.rejectStatus, this.rejectHeaders, this.received.subarray(0, this.expectedBodyLength))
    }
  }

  private readonly onError = (error: Error): void => {
    this.finishError(error)
  }

  private readonly onEnd = (): void => {
    if (!this.handshakeDone) {
      this.finishError(new Error("connection closed before websocket upgrade response"))
      return
    }
    if (!this.settled) this.finishPending()
  }

  private readonly onClose = (): void => {
    if (!this.settled && this.handshakeDone) this.finishPending()
  }

  private finishPending(): void {
    const body = this.received.subarray(0, this.expectedBodyLength || this.received.length)
    this.finishReject(this.rejectStatus, this.rejectHeaders, body)
  }

  private parseHead(): void {
    const marker = this.received.indexOf("\r\n\r\n")
    if (marker === -1) return
    const headText = this.received.subarray(0, marker).toString("latin1")
    const rest = this.received.subarray(marker + 4)
    const parsed = parseResponseHead(headText)
    if (parsed.status === 101) {
      this.handshakeDone = true
      this.settled = true
      this.cleanup()
      const client = new TestWsClient(this.socket, parsed.headers, this.options)
      this.resolve(client)
      if (rest.length > 0) client.feed(Buffer.from(rest))
      return
    }
    this.handshakeDone = true
    this.rejectHeaders = parsed.headers
    this.rejectStatus = parsed.status
    const declared = Number.parseInt(parsed.headers["content-length"] ?? "0", 10)
    this.expectedBodyLength = Number.isFinite(declared) && declared > 0 ? declared : 0
    this.received = Buffer.from(rest)
    if (this.received.length >= this.expectedBodyLength) {
      this.finishReject(parsed.status, parsed.headers, this.received.subarray(0, this.expectedBodyLength))
    }
  }

  private cleanup(): void {
    clearTimeout(this.timer)
    this.socket.off("connect", this.onConnect)
    this.socket.off("data", this.onData)
    this.socket.off("error", this.onError)
    this.socket.off("end", this.onEnd)
    this.socket.off("close", this.onClose)
  }

  private finishError(error: Error): void {
    if (this.settled) return
    this.settled = true
    this.cleanup()
    try {
      this.socket.destroy()
    } catch {}
    this.reject(error)
  }

  private finishReject(status: number, headers: Record<string, string>, body: Buffer): void {
    this.finishError(new WsUpgradeError(status, headers, body.toString("utf8")))
  }
}

export function connectWs(options: WsClientOptions): Promise<TestWsClient> {
  const host = options.host ?? "127.0.0.1"
  return new Promise<TestWsClient>((resolve, reject) => {
    const socket = net.connect({ host, port: options.port })
    new UpgradeHandshake(socket, options, requestHeadOf(host, options), resolve, reject, options.timeoutMs ?? 3000)
  })
}
