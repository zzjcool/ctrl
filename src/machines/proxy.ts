import net from "node:net"
import type { MachineProxy } from "../shared/machine-types.ts"

export const MAX_PROXY_COMMAND_LENGTH = 2048
export const MAX_PROXY_JUMP_LENGTH = 512
export const MAX_PROXY_SECRET_BYTES = 255
export const MAX_PROXY_USERNAME_BYTES = 255

export interface ProxyParseValue {
  proxy?: MachineProxy
  password?: string
}

export type ProxyParseResult = { ok: true; value: ProxyParseValue } | { ok: false; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value)
}

function validProxyHost(host: string): boolean {
  if (host === "" || host.length > 255) return false
  if (/[\s\u0000-\u001f\u007f@/]/u.test(host) || host.startsWith("-")) return false
  if (host.startsWith("[") || host.endsWith("]")) {
    return /^\[[0-9A-Fa-f:.]+\]$/u.test(host) && net.isIP(host.slice(1, -1)) === 6
  }
  if (host.includes(":")) return net.isIP(host) === 6
  return /^[A-Za-z0-9._-]+$/u.test(host)
}

function validJumpHop(hop: string): string | undefined {
  const match = /^(?:([A-Za-z0-9._-]+)@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/u.exec(hop)
  if (match === null) return "ProxyJump must contain comma-separated [user@]host[:port] hops"
  const user = match[1]
  if (user !== undefined && (user.startsWith("-") || user.length > 64)) return "ProxyJump user is invalid"
  const host = match[2] as string
  if (host.startsWith("-") || host.length > 255) return "ProxyJump host is invalid"
  const portText = match[3]
  if (portText !== undefined) {
    const port = Number.parseInt(portText, 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return "ProxyJump port must be an integer 1–65535"
  }
  return undefined
}

export function parseProxyJump(value: unknown): { ok: true; jump: string } | { ok: false; error: string } {
  if (typeof value !== "string") return { ok: false, error: "proxy.jump must be a string" }
  const jump = value.trim()
  if (jump === "" || jump.length > MAX_PROXY_JUMP_LENGTH) {
    return { ok: false, error: `proxy.jump must be a non-empty string ≤${MAX_PROXY_JUMP_LENGTH} characters` }
  }
  if (hasControl(jump) || /\s/u.test(jump)) return { ok: false, error: "proxy.jump cannot contain whitespace or control characters" }
  if (jump.startsWith("-")) return { ok: false, error: "proxy.jump cannot start with -" }
  if (jump.toLowerCase() === "none") return { ok: false, error: "proxy.jump cannot be none" }
  const hops = jump.split(",")
  if (hops.length > 16) return { ok: false, error: "proxy.jump allows at most 16 hops" }
  for (const hop of hops) {
    if (hop === "") return { ok: false, error: "proxy.jump contains an empty hop" }
    const problem = validJumpHop(hop)
    if (problem !== undefined) return { ok: false, error: problem }
  }
  return { ok: true, jump }
}

export function parseProxyCommand(value: unknown): { ok: true; command: string } | { ok: false; error: string } {
  if (typeof value !== "string") return { ok: false, error: "proxy.command must be a string" }
  const command = value.trim()
  if (command === "" || command.length > MAX_PROXY_COMMAND_LENGTH) {
    return { ok: false, error: `proxy.command must be a non-empty string ≤${MAX_PROXY_COMMAND_LENGTH} characters` }
  }
  if (hasControl(command)) return { ok: false, error: "proxy.command cannot contain NUL, newline or control characters" }
  if (command.toLowerCase() === "none") return { ok: false, error: "proxy.command cannot be none" }
  return { ok: true, command }
}

export function parseSocks5Username(value: unknown): { ok: true; username?: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== "string") return { ok: false, error: "proxy.username must be a string" }
  const username = value.trim()
  if (username === "") return { ok: true }
  if (hasControl(username)) return { ok: false, error: "proxy.username cannot contain control characters" }
  if (Buffer.byteLength(username, "utf8") > MAX_PROXY_USERNAME_BYTES) {
    return { ok: false, error: `proxy.username must be ≤${MAX_PROXY_USERNAME_BYTES} UTF-8 bytes` }
  }
  return { ok: true, username }
}

export function parseSocks5Password(value: unknown): { ok: true; password?: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== "string") return { ok: false, error: "proxy.password must be a string" }
  if (hasControl(value)) return { ok: false, error: "proxy.password cannot contain NUL or control characters" }
  if (Buffer.byteLength(value, "utf8") > MAX_PROXY_SECRET_BYTES) {
    return { ok: false, error: `proxy.password must be ≤${MAX_PROXY_SECRET_BYTES} UTF-8 bytes` }
  }
  return { ok: true, password: value }
}

export function parseProxyInput(value: unknown): ProxyParseResult {
  if (value === undefined || value === null) return { ok: true, value: {} }
  if (!isRecord(value)) return { ok: false, error: "proxy must be an object" }
  const type = value.type
  if (type === "none" || type === undefined || type === "") {
    const extra = Object.keys(value).filter((key) => key !== "type" && value[key] !== undefined)
    if (type === "none" && extra.length > 0) return { ok: false, error: `proxy: unexpected field(s): ${extra.join(", ")}` }
    if (type === undefined || type === "") {
      if (Object.keys(value).some((key) => value[key] !== undefined)) return { ok: false, error: "proxy.type must be jump, command, socks5 or none" }
      return { ok: true, value: {} }
    }
    return { ok: true, value: {} }
  }
  if (type === "jump") {
    const extra = Object.keys(value).filter((key) => key !== "type" && key !== "jump" && value[key] !== undefined)
    if (extra.length > 0) return { ok: false, error: `proxy: unexpected field(s): ${extra.join(", ")}` }
    const parsed = parseProxyJump(value.jump)
    if (!parsed.ok) return parsed
    return { ok: true, value: { proxy: { type: "jump", jump: parsed.jump } } }
  }
  if (type === "command") {
    const extra = Object.keys(value).filter((key) => key !== "type" && key !== "command" && value[key] !== undefined)
    if (extra.length > 0) return { ok: false, error: `proxy: unexpected field(s): ${extra.join(", ")}` }
    const parsed = parseProxyCommand(value.command)
    if (!parsed.ok) return parsed
    return { ok: true, value: { proxy: { type: "command", command: parsed.command } } }
  }
  if (type === "socks5") {
    const allowed = new Set(["type", "host", "port", "username", "password", "hasPassword"])
    const extra = Object.keys(value).filter((key) => !allowed.has(key) && value[key] !== undefined)
    if (extra.length > 0) return { ok: false, error: `proxy: unexpected field(s): ${extra.join(", ")}` }
    if (typeof value.host !== "string" || !validProxyHost(value.host.trim())) {
      return { ok: false, error: "proxy.host must be a valid IP or hostname without whitespace or parameters" }
    }
    const host = value.host.trim()
    if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
      return { ok: false, error: "proxy.port must be an integer 1–65535" }
    }
    const username = parseSocks5Username(value.username)
    if (!username.ok) return username
    const password = parseSocks5Password(value.password)
    if (!password.ok) return password
    const proxy: MachineProxy = {
      type: "socks5",
      host,
      port: value.port,
      ...(username.username === undefined ? {} : { username: username.username }),
    }
    return { ok: true, value: { proxy, ...(password.password === undefined ? {} : { password: password.password }) } }
  }
  return { ok: false, error: "proxy.type must be jump, command, socks5 or none" }
}

export function parseStoredProxy(raw: unknown): MachineProxy | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === "string") {
    if (raw.trim() === "") return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
    return parseStoredProxy(parsed)
  }
  if (!isRecord(raw)) return undefined
  const result = parseProxyInput(raw)
  if (!result.ok || result.value.proxy === undefined) return undefined
  return result.value.proxy
}

export function maskProxyText(text: string): string {
  return text
    .replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/gu, "://$1:••••@")
    .replace(/(^|[\s'"=-])([^@\s:'"=-]+):(?!\/\/)([^@\s]+)@/gu, "$1$2:••••@")
    .replace(/\b(password|passwd|pass|token|secret|proxy-authorization)=([^\s'";]+)/giu, "$1=••••")
}

export function maskProxyForList(proxy: MachineProxy): MachineProxy {
  if (proxy.type === "command") return { type: "command", command: maskProxyText(proxy.command) }
  return { ...proxy }
}

export function proxyEquals(left: MachineProxy | undefined, right: MachineProxy | undefined): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
}

export function proxySocksHostPort(proxy: Extract<MachineProxy, { type: "socks5" }>): string {
  const host = proxy.host.includes(":") && !proxy.host.startsWith("[") ? `[${proxy.host}]` : proxy.host
  return `${host}:${proxy.port}`
}

export function proxySummaryForAudit(proxy: MachineProxy | undefined): string | undefined {
  if (proxy === undefined) return undefined
  return proxy.type
}
