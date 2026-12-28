import net from "node:net"
import type { AddressInfo } from "node:net"

export interface Socks5ProxyOptions {
  targetHost: string
  targetPort: number
  username?: string
  password?: string
  reject?: boolean
  silent?: boolean
  delayMs?: number
}

export interface Socks5ProxyHandle {
  port: number
  close(): Promise<void>
  connections: number
  targets: Array<{ host: string; port: number }>
}

class ServerReader {
  private readonly socket: net.Socket
  private buffer = Buffer.alloc(0)
  private closed = false
  private waiters: Array<() => void> = []
  private readonly onData = (chunk: Buffer): void => {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.wake()
  }
  private readonly onEnd = (): void => {
    this.closed = true
    this.wake()
  }
  private readonly onClose = (): void => {
    this.closed = true
    this.wake()
  }
  constructor(socket: net.Socket) {
    this.socket = socket
    socket.on("data", this.onData)
    socket.on("end", this.onEnd)
    socket.on("close", this.onClose)
  }
  private wake(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const wake of waiters) wake()
  }
  private async waitFor(count: number): Promise<void> {
    while (this.buffer.length < count && !this.closed) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
      })
    }
  }
  async readExact(count: number): Promise<Buffer | undefined> {
    await this.waitFor(count)
    if (this.buffer.length < count) return undefined
    const result = Buffer.from(this.buffer.subarray(0, count))
    this.buffer = this.buffer.subarray(count)
    return result
  }
  takeLeftover(): Buffer {
    const result = this.buffer
    this.buffer = Buffer.alloc(0)
    return result
  }
  detach(): void {
    this.socket.off("data", this.onData)
    this.socket.off("end", this.onEnd)
    this.socket.off("close", this.onClose)
  }
}

function connectReply(code: number): Buffer {
  return Buffer.from([0x05, code, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
}

function formatIPv6(bytes: Buffer): string {
  const groups: number[] = []
  for (let index = 0; index < 8; index += 1) groups.push(bytes.readUInt16BE(index * 2))
  let bestStart = -1
  let bestLength = 0
  for (let index = 0; index < 8;) {
    if (groups[index] !== 0) {
      index += 1
      continue
    }
    const start = index
    while (index < 8 && groups[index] === 0) index += 1
    const length = index - start
    if (length > bestLength) {
      bestStart = start
      bestLength = length
    }
  }
  const full = groups.map((group) => group.toString(16))
  if (bestLength < 2) return full.join(":")
  const left = full.slice(0, bestStart).join(":")
  const right = full.slice(bestStart + bestLength).join(":")
  return `${left}::${right}`
}

function waitDelay(delayMs: number | undefined): Promise<void> {
  if (delayMs === undefined || delayMs <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

function trackSocket(sockets: Set<net.Socket>, socket: net.Socket): void {
  sockets.add(socket)
  socket.once("close", () => {
    sockets.delete(socket)
  })
  socket.on("error", () => {})
}

function dialAndPipe(
  client: net.Socket,
  reader: ServerReader,
  options: Socks5ProxyOptions,
  sockets: Set<net.Socket>,
): Promise<void> {
  return new Promise((resolve) => {
    const upstream = net.connect({ host: options.targetHost, port: options.targetPort })
    trackSocket(sockets, upstream)
    let settled = false
    let established = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    upstream.on("error", () => {
      if (!established) {
        established = true
        if (!client.destroyed) client.end(connectReply(0x05))
        finish()
        return
      }
      if (!client.destroyed) client.destroy()
    })
    upstream.once("close", finish)
    client.once("close", () => {
      if (!upstream.destroyed) upstream.destroy()
    })
    upstream.once("connect", () => {
      if (established) return
      established = true
      if (client.destroyed) {
        upstream.destroy()
        finish()
        return
      }
      const leftover = reader.takeLeftover()
      reader.detach()
      client.write(connectReply(0x00))
      if (leftover.length > 0) upstream.write(leftover)
      client.pipe(upstream)
      upstream.pipe(client)
      finish()
    })
  })
}

async function negotiateAuth(client: net.Socket, reader: ServerReader, options: Socks5ProxyOptions): Promise<boolean> {
  const greetingHeader = await reader.readExact(2)
  if (greetingHeader === undefined) return false
  if (greetingHeader[0] !== 0x05) {
    client.destroy()
    return false
  }
  const methodCount = greetingHeader[1] as number
  if (methodCount === 0) {
    client.destroy()
    return false
  }
  const methodBytes = await reader.readExact(methodCount)
  if (methodBytes === undefined) return false
  const offered = new Set<number>([...methodBytes])
  if (options.username !== undefined) {
    if (!offered.has(0x02)) {
      client.end(Buffer.from([0x05, 0xff]))
      return false
    }
    client.write(Buffer.from([0x05, 0x02]))
    const authHeader = await reader.readExact(2)
    if (authHeader === undefined) return false
    if (authHeader[0] !== 0x01) {
      client.destroy()
      return false
    }
    const userLength = authHeader[1] as number
    if (userLength === 0) {
      client.end(Buffer.from([0x01, 0x01]))
      return false
    }
    const userBytes = await reader.readExact(userLength)
    if (userBytes === undefined) return false
    const passLengthByte = await reader.readExact(1)
    if (passLengthByte === undefined) return false
    const passLength = passLengthByte[0] as number
    if (passLength === 0) {
      client.end(Buffer.from([0x01, 0x01]))
      return false
    }
    const passBytes = await reader.readExact(passLength)
    if (passBytes === undefined) return false
    const expectedUser = Buffer.from(options.username, "utf8")
    const expectedPass = Buffer.from(options.password ?? "", "utf8")
    if (!userBytes.equals(expectedUser) || !passBytes.equals(expectedPass)) {
      client.end(Buffer.from([0x01, 0x01]))
      return false
    }
    client.write(Buffer.from([0x01, 0x00]))
  } else {
    if (!offered.has(0x00)) {
      client.end(Buffer.from([0x05, 0xff]))
      return false
    }
    client.write(Buffer.from([0x05, 0x00]))
  }
  return true
}

async function readConnectRequest(
  client: net.Socket,
  reader: ServerReader,
): Promise<{ host: string; port: number; command: number } | undefined> {
  const requestHeader = await reader.readExact(4)
  if (requestHeader === undefined) return undefined
  if (requestHeader[0] !== 0x05 || requestHeader[2] !== 0x00) {
    client.destroy()
    return undefined
  }
  const command = requestHeader[1] as number
  const addressType = requestHeader[3] as number
  let host = ""
  if (addressType === 0x01) {
    const address = await reader.readExact(4)
    if (address === undefined) return undefined
    host = `${address[0]}.${address[1]}.${address[2]}.${address[3]}`
  } else if (addressType === 0x04) {
    const address = await reader.readExact(16)
    if (address === undefined) return undefined
    host = formatIPv6(address)
  } else if (addressType === 0x03) {
    const lengthByte = await reader.readExact(1)
    if (lengthByte === undefined) return undefined
    const length = lengthByte[0] as number
    if (length === 0) {
      client.destroy()
      return undefined
    }
    const address = await reader.readExact(length)
    if (address === undefined) return undefined
    host = address.toString("utf8")
  } else {
    client.destroy()
    return undefined
  }
  const portBytes = await reader.readExact(2)
  if (portBytes === undefined) return undefined
  const port = portBytes.readUInt16BE(0)
  return { host, port, command }
}

async function handleConnection(
  client: net.Socket,
  options: Socks5ProxyOptions,
  targets: Array<{ host: string; port: number }>,
  sockets: Set<net.Socket>,
): Promise<void> {
  const reader = new ServerReader(client)
  if (!await negotiateAuth(client, reader, options)) return
  const request = await readConnectRequest(client, reader)
  if (request === undefined) return
  if (request.command !== 0x01) {
    await waitDelay(options.delayMs)
    if (!client.destroyed) client.end(connectReply(0x07))
    return
  }
  targets.push({ host: request.host, port: request.port })
  if (options.delayMs !== undefined && options.delayMs > 0) await waitDelay(options.delayMs)
  if (client.destroyed) return
  if (options.reject === true) {
    client.end(connectReply(0x05))
    return
  }
  await dialAndPipe(client, reader, options, sockets)
}

export function startSocks5Proxy(options: Socks5ProxyOptions): Promise<Socks5ProxyHandle> {
  const targets: Array<{ host: string; port: number }> = []
  const sockets = new Set<net.Socket>()
  let connections = 0
  let closing: Promise<void> | undefined
  const server = net.createServer((client) => {
    connections += 1
    trackSocket(sockets, client)
    if (options.silent === true) {
      client.resume()
      return
    }
    void handleConnection(client, options, targets, sockets).catch(() => {
      if (!client.destroyed) client.destroy()
    })
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      server.on("error", () => {})
      const address = server.address() as AddressInfo
      const handle: Socks5ProxyHandle = {
        port: address.port,
        targets,
        get connections(): number {
          return connections
        },
        close(): Promise<void> {
          if (closing !== undefined) return closing
          closing = new Promise<void>((done) => {
            server.close(() => done())
            for (const socket of sockets) socket.destroy()
          })
          return closing
        },
      }
      resolve(handle)
    })
  })
}
