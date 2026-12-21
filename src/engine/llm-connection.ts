import { lookup } from "node:dns/promises"
import type { LookupAddress } from "node:dns"
import { connect as netConnect, isIP } from "node:net"
import type { Socket } from "node:net"
import { connect as tlsConnect } from "node:tls"
import { Agent, buildConnector, fetch as undiciFetch } from "undici"

export const CONNECT_STAGGER_MS = 150

export const CONNECT_TIMEOUT_MS = 10_000

const CLIENT_KEEP_ALIVE_MS = 4_000

export interface ConnectAttempt {
  readonly address: string
  readonly family: number
  readonly socket: Socket
  onConnected(listener: () => void): void
  onError(listener: (error: Error) => void): void
  destroy(): void
}

export interface RaceOptions {
  staggerMs?: number
  timeoutMs?: number
  formatAddress?: (address: LookupAddress) => string
}

export interface RacingConnectorOptions {
  staggerMs?: number
  timeoutMs?: number
}

interface ConnectorOptions {
  hostname: string
  host?: string
  protocol: string
  port: string
  servername?: string
  localAddress?: string | null
  socketPath?: string | null
  httpSocket?: Socket
}

type ConnectorCallback = (error: Error | null, socket: Socket | null) => void

interface RaceSettings {
  staggerMs: number
  timeoutMs: number
  formatAddress: (address: LookupAddress) => string
}

class ConnectionRace<T extends ConnectAttempt> {
  private readonly addresses: readonly LookupAddress[]
  private readonly start: (address: LookupAddress) => T
  private readonly settings: RaceSettings
  private readonly resolve: (winner: T) => void
  private readonly reject: (reason: Error) => void
  private readonly attempts: T[] = []
  private readonly attempted: string[] = []
  private index = 0
  private active = 0
  private settled = false
  private lastError: Error | undefined
  private staggerTimer: ReturnType<typeof setTimeout> | undefined
  private deadline: ReturnType<typeof setTimeout> | undefined

  constructor(
    addresses: readonly LookupAddress[],
    start: (address: LookupAddress) => T,
    settings: RaceSettings,
    resolve: (winner: T) => void,
    reject: (reason: Error) => void,
  ) {
    this.addresses = addresses
    this.start = start
    this.settings = settings
    this.resolve = resolve
    this.reject = reject
  }

  run(): void {
    this.deadline = setTimeout(() => this.timeout(), this.settings.timeoutMs)
    this.startNext()
  }

  private timeout(): void {
    const error = new Error(
      `Connect Timeout Error (attempted addresses: ${this.attempted.join(", ")}, timeout: ${this.settings.timeoutMs}ms)`,
    )
    error.name = "ConnectTimeoutError"
    Object.assign(error, { code: "UND_ERR_CONNECT_TIMEOUT" })
    this.finish(undefined, error)
  }

  private finish(winner?: T, failure?: Error): void {
    if (this.settled) return
    this.settled = true
    if (this.staggerTimer !== undefined) clearTimeout(this.staggerTimer)
    if (this.deadline !== undefined) clearTimeout(this.deadline)
    for (const attempt of this.attempts) {
      if (attempt !== winner) attempt.destroy()
    }
    if (winner !== undefined) {
      this.resolve(winner)
      return
    }
    this.reject(failure ?? this.lastError ?? new Error("Connection failed"))
  }

  private startNext(): void {
    if (this.settled || this.index >= this.addresses.length) return
    const address = this.addresses[this.index]
    this.index += 1
    if (address === undefined) return
    this.attempted.push(this.settings.formatAddress(address))
    let attempt: T
    try {
      attempt = this.start(address)
    } catch (error) {
      this.startFailed(error)
      return
    }
    this.attempts.push(attempt)
    this.active += 1
    attempt.onConnected(() => {
      if (!this.settled) this.finish(attempt)
    })
    attempt.onError((error) => {
      if (!this.settled) this.attemptFailed(attempt, error)
    })
    if (this.settled) return
    if (this.index < this.addresses.length && this.staggerTimer === undefined) {
      this.staggerTimer = setTimeout(() => {
        this.staggerTimer = undefined
        this.startNext()
      }, this.settings.staggerMs)
    }
  }

  private startFailed(error: unknown): void {
    this.lastError = error instanceof Error ? error : new Error(String(error))
    if (this.index < this.addresses.length) {
      this.clearStagger()
      this.startNext()
      return
    }
    if (this.active === 0) this.finish(undefined, this.lastError)
  }

  private attemptFailed(attempt: T, error: unknown): void {
    this.active -= 1
    this.lastError = error instanceof Error ? error : new Error(String(error))
    attempt.destroy()
    if (this.settled) return
    if (this.index < this.addresses.length) {
      this.clearStagger()
      this.startNext()
      return
    }
    if (this.active === 0) this.finish(undefined, this.lastError)
  }

  private clearStagger(): void {
    if (this.staggerTimer === undefined) return
    clearTimeout(this.staggerTimer)
    this.staggerTimer = undefined
  }
}

export function raceConnections<T extends ConnectAttempt>(
  addresses: readonly LookupAddress[],
  start: (address: LookupAddress) => T,
  options: RaceOptions = {},
): Promise<T> {
  if (addresses.length === 0) return Promise.reject(new Error("No addresses to connect"))
  const settings: RaceSettings = {
    staggerMs: Math.max(0, options.staggerMs ?? CONNECT_STAGGER_MS),
    timeoutMs: Math.max(1, options.timeoutMs ?? CONNECT_TIMEOUT_MS),
    formatAddress: options.formatAddress ?? ((address: LookupAddress) => address.address),
  }
  return new Promise<T>((resolve, reject) => {
    new ConnectionRace(addresses, start, settings, resolve, reject).run()
  })
}

function openAttempt(
  address: LookupAddress,
  protocol: string,
  hostname: string,
  port: number,
  servername: string | undefined,
  localAddress: string | null | undefined,
): ConnectAttempt {
  const encrypted = protocol === "https:"
  const common = {
    host: address.address,
    port,
    autoSelectFamily: false,
    ...(localAddress === null || localAddress === undefined ? {} : { localAddress }),
  }
  const sni = servername ?? (isIP(hostname) === 0 ? hostname : undefined)
  const socket = encrypted
    ? tlsConnect({
        ...common,
        ...(sni === undefined ? {} : { servername: sni }),
        ALPNProtocols: ["http/1.1"],
      })
    : netConnect(common)
  socket.setNoDelay(true)
  socket.setKeepAlive(true, 60_000)
  return {
    address: address.address,
    family: address.family,
    socket,
    onConnected: (listener) => {
      socket.once(encrypted ? "secureConnect" : "connect", listener)
    },
    onError: (listener) => {
      socket.on("error", listener)
    },
    destroy: () => {
      socket.on("error", () => {})
      socket.destroy()
    },
  }
}

export function createRacingConnector(options: RacingConnectorOptions = {}): (opts: ConnectorOptions, callback: ConnectorCallback) => void {
  const timeoutMs = options.timeoutMs ?? CONNECT_TIMEOUT_MS
  const staggerMs = options.staggerMs ?? CONNECT_STAGGER_MS
  const fallback = buildConnector({ allowH2: false, timeout: timeoutMs })
  return (opts: ConnectorOptions, callback: ConnectorCallback): void => {
    if (opts.socketPath !== undefined && opts.socketPath !== null || opts.httpSocket !== undefined) {
      fallback(opts as never, callback as never)
      return
    }
    const port = Number(opts.port) || (opts.protocol === "https:" ? 443 : 80)
    void lookup(opts.hostname, { all: true })
      .then((resolved) =>
        raceConnections(
          resolved,
          (address) =>
            openAttempt(address, opts.protocol, opts.hostname, port, opts.servername, opts.localAddress),
          {
            staggerMs,
            timeoutMs,
            formatAddress: (address) => `${address.address}:${port}`,
          },
        ),
      )
      .then((winner) => callback(null, winner.socket))
      .catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), null))
  }
}

let sharedDispatcher: Agent | undefined

export function llmDispatcher(): Agent {
  if (sharedDispatcher === undefined) {
    sharedDispatcher = new Agent({
      connect: createRacingConnector() as never,
      connectTimeout: CONNECT_TIMEOUT_MS,
      keepAliveTimeout: CLIENT_KEEP_ALIVE_MS,
    })
  }
  return sharedDispatcher
}

export function closeLlmDispatcher(): Promise<void> | undefined {
  const dispatcher = sharedDispatcher
  sharedDispatcher = undefined
  return dispatcher?.close()
}

export function defaultLlmFetch(baseUrl: string): typeof fetch {
  if (!baseUrl.startsWith("https://")) return fetch
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    undiciFetch(input as never, { ...(init ?? {}), dispatcher: llmDispatcher() } as never) as unknown as Promise<Response>) as typeof fetch
}
