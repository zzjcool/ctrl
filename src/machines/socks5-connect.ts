import { writeSync } from "node:fs"
import net from "node:net"

const CONNECT_TIMEOUT_MS = 15_000

interface ProxyEndpoint {
  host: string
  port: number
  display: string
}

interface TargetEndpoint {
  host: string
  port: number
  encoded: Buffer
  display: string
}

let failed = false
let activeSocket: net.Socket | undefined

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function fail(message: string): never {
  if (failed) process.exit(1)
  failed = true
  const line = `CTRL_PROXY_ERROR: ${message.replace(/[\r\n]+/gu, " ")}\n`
  try {
    writeSync(2, line)
  } catch {}
  if (activeSocket !== undefined && !activeSocket.destroyed) activeSocket.destroy()
  process.exit(1)
}

function parsePort(text: string, label: string): number {
  if (!/^\d{1,5}$/u.test(text)) throw new Error(`${label} must be an integer from 1 to 65535`)
  const port = Number(text)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label} must be an integer from 1 to 65535`)
  return port
}

function parseProxyEndpoint(value: string): ProxyEndpoint {
  if (value === "") throw new Error("invalid --proxy value: expected host:port")
  let host = ""
  let portText = ""
  if (value.startsWith("[")) {
    const close = value.indexOf("]")
    if (close <= 1 || value[close + 1] !== ":") throw new Error(`invalid --proxy value ${value}: expected [IPv6]:port`)
    host = value.slice(1, close)
    portText = value.slice(close + 2)
    if (net.isIP(host) !== 6) throw new Error(`invalid --proxy value ${value}: bracketed host must be an IPv6 address`)
  } else {
    const first = value.indexOf(":")
    const last = value.lastIndexOf(":")
    if (first <= 0 || first !== last || last === value.length - 1) {
      throw new Error(`invalid --proxy value ${value}: expected host:port`)
    }
    host = value.slice(0, last)
    portText = value.slice(last + 1)
  }
  if (host === "" || /[\s\u0000-\u001f\u007f]/u.test(host)) throw new Error(`invalid --proxy host in ${value}`)
  const port = parsePort(portText, "proxy port")
  return { host, port, display: net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}` }
}

function encodeIPv6(host: string): Buffer {
  if (host.includes("%")) throw new Error(`invalid IPv6 target host: ${host}`)
  const compressed = host.indexOf("::")
  if (compressed !== -1 && compressed !== host.lastIndexOf("::")) throw new Error(`invalid IPv6 target host: ${host}`)
  const parseGroups = (text: string, allowIpv4: boolean): number[] => {
    if (text === "") return []
    const parts = text.split(":")
    const groups: number[] = []
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] as string
      if (part === "") throw new Error(`invalid IPv6 target host: ${host}`)
      if (part.includes(".")) {
        if (!allowIpv4 || index !== parts.length - 1) throw new Error(`invalid IPv6 target host: ${host}`)
        const octets = part.split(".")
        if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/u.test(octet))) {
          throw new Error(`invalid IPv6 target host: ${host}`)
        }
        const values = octets.map((octet) => Number(octet))
        if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
          throw new Error(`invalid IPv6 target host: ${host}`)
        }
        groups.push(((values[0] as number) << 8) | (values[1] as number), ((values[2] as number) << 8) | (values[3] as number))
        continue
      }
      if (!/^[0-9A-Fa-f]{1,4}$/u.test(part)) throw new Error(`invalid IPv6 target host: ${host}`)
      groups.push(Number.parseInt(part, 16))
    }
    return groups
  }
  let groups: number[]
  if (compressed === -1) {
    groups = parseGroups(host, true)
    if (groups.length !== 8) throw new Error(`invalid IPv6 target host: ${host}`)
  } else {
    const left = parseGroups(host.slice(0, compressed), false)
    const right = parseGroups(host.slice(compressed + 2), true)
    const missing = 8 - left.length - right.length
    if (missing < 1) throw new Error(`invalid IPv6 target host: ${host}`)
    groups = [...left, ...new Array<number>(missing).fill(0), ...right]
  }
  if (groups.length !== 8) throw new Error(`invalid IPv6 target host: ${host}`)
  const bytes = Buffer.alloc(16)
  for (let index = 0; index < 8; index += 1) bytes.writeUInt16BE(groups[index] as number, index * 2)
  return bytes
}

function parseTarget(rawHost: string, port: number): TargetEndpoint {
  let host = rawHost
  if (rawHost.startsWith("[") || rawHost.endsWith("]")) {
    if (!rawHost.startsWith("[") || !rawHost.endsWith("]")) throw new Error(`invalid target host: ${rawHost}`)
    host = rawHost.slice(1, -1)
    if (net.isIP(host) !== 6) throw new Error(`invalid bracketed IPv6 target host: ${rawHost}`)
  }
  if (host === "" || /[\s\u0000-\u001f\u007f]/u.test(host)) throw new Error(`invalid target host: ${rawHost}`)
  const version = net.isIP(host)
  if (version === 4) {
    const octets = host.split(".").map((part) => Number(part))
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      throw new Error(`invalid IPv4 target host: ${rawHost}`)
    }
    return {
      host,
      port,
      encoded: Buffer.concat([Buffer.from([0x01]), Buffer.from(octets)]),
      display: `${host}:${port}`,
    }
  }
  if (version === 6) {
    const bytes = encodeIPv6(host)
    return {
      host,
      port,
      encoded: Buffer.concat([Buffer.from([0x04]), bytes]),
      display: `[${host}]:${port}`,
    }
  }
  if (host.includes(":") || host.includes("[") || host.includes("]")) throw new Error(`invalid target host: ${rawHost}`)
  const bytes = Buffer.from(host, "utf8")
  if (bytes.length === 0 || bytes.length > 255) throw new Error("target host must be between 1 and 255 UTF-8 bytes")
  return {
    host,
    port,
    encoded: Buffer.concat([Buffer.from([0x03, bytes.length]), bytes]),
    display: `${host}:${port}`,
  }
}

function parseArguments(argv: string[]): { proxy: ProxyEndpoint; target: TargetEndpoint } {
  let proxyText: string | undefined
  const positional: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string
    if (argument === "--proxy") {
      if (proxyText !== undefined) throw new Error("--proxy was specified more than once")
      const value = argv[index + 1]
      if (value === undefined) throw new Error("--proxy requires a host:port value")
      proxyText = value
      index += 1
    } else if (argument.startsWith("--proxy=")) {
      if (proxyText !== undefined) throw new Error("--proxy was specified more than once")
      proxyText = argument.slice("--proxy=".length)
    } else if (argument.startsWith("-")) {
      throw new Error(`unknown option: ${argument}`)
    } else {
      positional.push(argument)
    }
  }
  if (proxyText === undefined) throw new Error("missing required --proxy <host:port> argument")
  if (positional.length !== 2) throw new Error("expected target host and target port arguments")
  const proxy = parseProxyEndpoint(proxyText)
  const targetPort = parsePort(positional[1] as string, "target port")
  const target = parseTarget(positional[0] as string, targetPort)
  return { proxy, target }
}

class SocketReader {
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
  async readExact(count: number, proxyDisplay: string): Promise<Buffer> {
    await this.waitFor(count)
    if (this.buffer.length < count) {
      throw new Error(`SOCKS5 proxy ${proxyDisplay} closed the connection during the handshake`)
    }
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

function connectProxy(proxy: ProxyEndpoint): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`SOCKS5 proxy ${proxy.display} connection timed out after 15 seconds`))
    }, CONNECT_TIMEOUT_MS)
    const onConnect = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off("error", onError)
      socket.off("connect", onConnect)
      resolve(socket)
    }
    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off("connect", onConnect)
      socket.off("error", onError)
      socket.destroy()
      reject(new Error(`SOCKS5 proxy ${proxy.display} connection failed (${errorText(error)})`))
    }
    socket.once("connect", onConnect)
    socket.once("error", onError)
  })
}

function replyReason(code: number): string {
  switch (code) {
    case 1:
      return "general SOCKS server failure"
    case 2:
      return "connection not allowed by ruleset"
    case 3:
      return "network unreachable"
    case 4:
      return "host unreachable"
    case 5:
      return "connection refused"
    case 6:
      return "TTL expired"
    case 7:
      return "command not supported"
    case 8:
      return "address type not supported"
    default:
      return `unknown SOCKS reply code ${code}`
  }
}

function connectFailureMessage(code: number, proxy: ProxyEndpoint, target: TargetEndpoint): string {
  if (code === 5) return `SOCKS5 proxy ${proxy.display} refused connection to ${target.display} (connection refused)`
  return `SOCKS5 proxy ${proxy.display} failed to connect to ${target.display} (${replyReason(code)})`
}

async function readConnectReply(reader: SocketReader, proxy: ProxyEndpoint, target: TargetEndpoint): Promise<void> {
  const header = await reader.readExact(4, proxy.display)
  const version = header[0] as number
  const reply = header[1] as number
  const reserved = header[2] as number
  const addressType = header[3] as number
  if (version !== 0x05) throw new Error(`SOCKS5 proxy ${proxy.display} sent an invalid reply (version ${version})`)
  if (reserved !== 0x00) throw new Error(`SOCKS5 proxy ${proxy.display} sent an invalid reply (reserved ${reserved})`)
  if (addressType === 0x01) {
    await reader.readExact(4, proxy.display)
  } else if (addressType === 0x04) {
    await reader.readExact(16, proxy.display)
  } else if (addressType === 0x03) {
    const lengthByte = await reader.readExact(1, proxy.display)
    const length = lengthByte[0] as number
    if (length === 0) throw new Error(`SOCKS5 proxy ${proxy.display} sent an invalid reply (empty domain address)`)
    await reader.readExact(length, proxy.display)
  } else {
    throw new Error(`SOCKS5 proxy ${proxy.display} sent an invalid reply (address type ${addressType})`)
  }
  await reader.readExact(2, proxy.display)
  if (reply !== 0x00) throw new Error(connectFailureMessage(reply, proxy, target))
}

async function handshake(
  socket: net.Socket,
  reader: SocketReader,
  proxy: ProxyEndpoint,
  target: TargetEndpoint,
  username: string | undefined,
  password: string | undefined,
): Promise<void> {
  const methods = username !== undefined ? [0x00, 0x02] : [0x00]
  socket.write(Buffer.from([0x05, methods.length, ...methods]))
  const greetingReply = await reader.readExact(2, proxy.display)
  if (greetingReply[0] !== 0x05) {
    throw new Error(`SOCKS5 proxy ${proxy.display} sent an invalid authentication reply (version ${greetingReply[0]})`)
  }
  const method = greetingReply[1] as number
  if (method === 0xff) throw new Error(`SOCKS5 proxy ${proxy.display} rejected all offered authentication methods`)
  if (method === 0x02) {
    if (username === undefined || password === undefined) {
      throw new Error(`SOCKS5 proxy ${proxy.display} requested authentication but credentials are missing`)
    }
    const userBytes = Buffer.from(username, "utf8")
    const passwordBytes = Buffer.from(password, "utf8")
    if (userBytes.length === 0 || userBytes.length > 255 || passwordBytes.length === 0 || passwordBytes.length > 255) {
      throw new Error(`SOCKS5 proxy ${proxy.display} cannot use credentials with invalid lengths`)
    }
    const authRequest = Buffer.concat([
      Buffer.from([0x01, userBytes.length]),
      userBytes,
      Buffer.from([passwordBytes.length]),
      passwordBytes,
    ])
    socket.write(authRequest)
    const authReply = await reader.readExact(2, proxy.display)
    if (authReply[0] !== 0x01) {
      throw new Error(`SOCKS5 proxy ${proxy.display} sent an invalid authentication reply (version ${authReply[0]})`)
    }
    const status = authReply[1] as number
    if (status !== 0x00) throw new Error(`SOCKS5 proxy ${proxy.display} authentication failed (status ${status})`)
  } else if (method !== 0x00) {
    throw new Error(`SOCKS5 proxy ${proxy.display} selected unsupported authentication method ${method}`)
  }
  const portBytes = Buffer.alloc(2)
  portBytes.writeUInt16BE(target.port, 0)
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), target.encoded, portBytes]))
  await readConnectReply(reader, proxy, target)
}

function activateTunnel(socket: net.Socket, proxy: ProxyEndpoint, target: TargetEndpoint): void {
  socket.setTimeout(0)
  process.stdout.on("error", (error: Error) => {
    fail(`SOCKS5 proxy ${proxy.display} output error for ${target.display} (${errorText(error)})`)
  })
  process.stdin.on("error", (error: Error) => {
    fail(`SOCKS5 proxy ${proxy.display} input error for ${target.display} (${errorText(error)})`)
  })
  process.stdin.once("end", () => {
    if (!socket.destroyed) socket.end()
  })
  socket.once("close", () => {
    process.stdin.unpipe(socket)
    process.stdin.destroy()
    process.exitCode = 0
  })
  process.stdin.pipe(socket, { end: false })
  socket.pipe(process.stdout, { end: false })
}

async function main(): Promise<void> {
  const { proxy, target } = parseArguments(process.argv.slice(2))
  const envUser = process.env.CTRL_SOCKS5_USER
  const envPassword = process.env.CTRL_SOCKS5_PASSWORD
  const username = envUser !== undefined && envUser !== "" ? envUser : undefined
  const password = envPassword !== undefined && envPassword !== "" ? envPassword : undefined
  const socket = await connectProxy(proxy)
  activeSocket = socket
  socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
    fail(`SOCKS5 proxy ${proxy.display} timed out during the SOCKS5 handshake to ${target.display}`)
  })
  socket.on("error", (error: Error) => {
    fail(`SOCKS5 proxy ${proxy.display} connection failed (${errorText(error)})`)
  })
  const reader = new SocketReader(socket)
  await handshake(socket, reader, proxy, target, username, password)
  socket.setTimeout(0)
  reader.detach()
  const leftover = reader.takeLeftover()
  if (leftover.length > 0) process.stdout.write(leftover)
  activateTunnel(socket, proxy, target)
}

main().catch((error: unknown) => {
  fail(errorText(error))
})
