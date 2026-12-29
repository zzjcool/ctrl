import { randomUUID } from "node:crypto"
import type { IncomingMessage, Server } from "node:http"
import type { Duplex } from "node:stream"
import type { Machine } from "../shared/machine-types.ts"
import { localMachine } from "../shared/machine-types.ts"
import { unversion } from "../shared/protocol.ts"
import { clip, errorMessage } from "../shared/strings.ts"
import { MachineService } from "../machines/service.ts"
import { recordMachineAudit } from "../machines/service-store.ts"
import { sshConfigHome } from "../machines/ssh-config.ts"
import { isMachineFailure, scrubProxyDiagnostic } from "../machines/ssh.ts"
import {
  classifyTerminalFailure,
  prepareTerminalTarget,
  type TerminalTarget,
} from "../machines/terminal-ssh.ts"
import { spawnPty, type PtyProcess } from "../machines/terminal-pty.ts"
import type { AppContext } from "./route-shared.ts"
import { originAllowed, requestHostAllowed } from "./http.ts"
import { rejectUpgrade, upgradeWebSocket, type WsConnection } from "./terminal-ws.ts"

const DEFAULT_COLS = 80

const DEFAULT_ROWS = 24

const MIN_COLS = 10

const MAX_COLS = 400

const MIN_ROWS = 4

const MAX_ROWS = 200

const MAX_OUTPUT_TAIL = 4096

const PENDING_INPUT_LIMIT = 256 * 1024

const PAUSE_HIGH_WATER = 1024 * 1024

const RESUME_LOW_WATER = 512 * 1024

const HARD_BACKPRESSURE_LIMIT = 8 * 1024 * 1024

const INPUT_RATE_LIMIT = 1024 * 1024

interface Hub {
  sessions: Set<TerminalSession>
}

interface PendingInput {
  data: Buffer
}

interface TerminalSession {
  id: string
  machine: Machine
  transport: "local" | "ssh"
  cols: number
  rows: number
  conn: WsConnection
  ctx: AppContext
  hub: Hub
  startedAt: number
  lastActivity: number
  closed: boolean
  opened: boolean
  openAudited: boolean
  pty?: PtyProcess
  ptyExited: boolean
  cleanup?: () => void
  paused: boolean
  pauseStartedAt?: number
  backpressureMs: number
  inputWindowStart: number
  inputWindowBytes: number
  tail: Buffer
  pendingInput: PendingInput[]
  pendingInputBytes: number
  timers: Set<NodeJS.Timeout>
  exitPromise: Promise<void>
  resolveExit: () => void
}

interface FinalizeOptions {
  closeCode?: number
  closeReason?: string
  frames?: Array<Record<string, unknown>>
  error?: { code: string; message: string }
  exitCode?: number | null
}

interface ParsedTarget {
  machineRef: string
  cols: number
  rows: number
}

type ParseResult =
  | { ok: true; target: ParsedTarget }
  | { ok: false; status: number; message: string }

const hubs = new WeakMap<AppContext, Hub>()

const upgradeListeners = new WeakMap<
  Server,
  { ctx: AppContext; listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void }
>()

function hubFor(ctx: AppContext): Hub {
  const existing = hubs.get(ctx)
  if (existing !== undefined) return existing
  const created: Hub = { sessions: new Set() }
  hubs.set(ctx, created)
  return created
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || !/^-?\d+$/.test(raw)) return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, value)
}

function envPingMs(env: NodeJS.ProcessEnv): number {
  const raw = env.CTRL_TERMINAL_PING_MS?.trim()
  if (raw === undefined || !/^-?\d+$/.test(raw)) return 30000
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.max(1, value)
}

function parseCount(raw: string | null, fallback: number, min: number, max: number): number {
  const text = raw?.trim() ?? ""
  if (!/^-?\d+$/.test(text)) return fallback
  const parsed = Number.parseInt(text, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function parseResizeCount(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.min(max, Math.max(min, Math.floor(value)))
}

function parseTerminalRequest(request: IncomingMessage): ParseResult {
  if ((request.method ?? "").toUpperCase() !== "GET") {
    return { ok: false, status: 400, message: "invalid websocket upgrade" }
  }
  let url: URL
  try {
    url = new URL(request.url ?? "/", "http://127.0.0.1")
  } catch {
    return { ok: false, status: 404, message: "not found" }
  }
  const plain = unversion(url.pathname)
  if (plain.version !== undefined && plain.version !== "v1") {
    return { ok: false, status: 404, message: "not found" }
  }
  if (plain.pathname !== "/api/terminal/ws") return { ok: false, status: 404, message: "not found" }
  const machineRef = (url.searchParams.get("machine") ?? "").trim() || "local"
  const cols = parseCount(url.searchParams.get("cols"), DEFAULT_COLS, MIN_COLS, MAX_COLS)
  const rows = parseCount(url.searchParams.get("rows"), DEFAULT_ROWS, MIN_ROWS, MAX_ROWS)
  return { ok: true, target: { machineRef, cols, rows } }
}

function lookupMachine(ctx: AppContext, ref: string): Machine | undefined {
  const db = ctx.memory.handle()
  if (db === undefined) {
    return ref === "local" || ref === "本机" ? localMachine() : undefined
  }
  const service = new MachineService({ db, ctrlRoot: ctx.root, homeDir: sshConfigHome(ctx.env) })
  return service.get(ref)
}

function sanitizeError(error: unknown, machine: Machine): string {
  const text = clip(scrubProxyDiagnostic(errorMessage(error), machine), 1000)
  return text === "" ? "terminal session failed" : text
}

function sendJson(conn: WsConnection, frame: Record<string, unknown>): void {
  try {
    conn.sendText(JSON.stringify(frame))
  } catch {}
}

function sendErrorFrame(conn: WsConnection, code: string, message: string): void {
  sendJson(conn, { type: "error", code, message })
}

function rejectWs(
  conn: WsConnection,
  code: string,
  message: string,
  closeCode: number,
  closeReason: string,
): void {
  sendErrorFrame(conn, code, message)
  try {
    conn.close(closeCode, closeReason)
  } catch {}
}

function audit(
  session: TerminalSession,
  action: string,
  ok: boolean,
  detail: Record<string, unknown>,
): void {
  try {
    const db = session.ctx.memory.handle()
    if (db === undefined) return
    recordMachineAudit(db, {
      machineId: session.machine.id,
      actor: "human",
      action,
      ok,
      detail,
    })
  } catch {}
}

function recordOpen(session: TerminalSession, ok: boolean, extra: Record<string, unknown> = {}): void {
  session.openAudited = true
  audit(session, "terminal.open", ok, {
    sessionId: session.id,
    transport: session.transport,
    ...extra,
  })
}

function createTerminalSession(
  conn: WsConnection,
  ctx: AppContext,
  machine: Machine,
  hub: Hub,
  transport: "local" | "ssh",
  cols: number,
  rows: number,
): TerminalSession {
  let resolveExit: () => void = () => {}
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  const now = Date.now()
  return {
    id: randomUUID(),
    machine,
    transport,
    cols,
    rows,
    conn,
    ctx,
    hub,
    startedAt: now,
    lastActivity: now,
    closed: false,
    opened: false,
    openAudited: false,
    ptyExited: false,
    paused: false,
    backpressureMs: 30000,
    inputWindowStart: now,
    inputWindowBytes: 0,
    tail: Buffer.alloc(0),
    pendingInput: [],
    pendingInputBytes: 0,
    timers: new Set(),
    exitPromise,
    resolveExit,
  }
}

function touch(session: TerminalSession): void {
  session.lastActivity = Date.now()
}

function addInterval(session: TerminalSession, ms: number, run: () => void): void {
  const timer = setInterval(() => {
    if (!session.closed) run()
  }, ms)
  timer.unref?.()
  session.timers.add(timer)
}

function clearTimers(session: TerminalSession): void {
  for (const timer of session.timers) clearInterval(timer)
  session.timers.clear()
}

function onceCleanup(cleanup: () => void): () => void {
  let done = false
  return () => {
    if (done) return
    done = true
    try {
      cleanup()
    } catch {}
  }
}

function safeCleanup(session: TerminalSession): void {
  const cleanup = session.cleanup
  session.cleanup = undefined
  if (cleanup === undefined) return
  try {
    cleanup()
  } catch {}
}

function appendTail(session: TerminalSession, chunk: Buffer): void {
  if (chunk.length >= MAX_OUTPUT_TAIL) {
    session.tail = Buffer.from(chunk.subarray(chunk.length - MAX_OUTPUT_TAIL))
    return
  }
  const combined = session.tail.length === 0 ? chunk : Buffer.concat([session.tail, chunk])
  if (combined.length > MAX_OUTPUT_TAIL) {
    session.tail = Buffer.from(combined.subarray(combined.length - MAX_OUTPUT_TAIL))
  } else {
    session.tail = Buffer.from(combined)
  }
}

function allowInput(session: TerminalSession, bytes: number): boolean {
  const now = Date.now()
  if (now - session.inputWindowStart >= 1000) {
    session.inputWindowStart = now
    session.inputWindowBytes = 0
  }
  session.inputWindowBytes += bytes
  return session.inputWindowBytes <= INPUT_RATE_LIMIT
}

function queueInput(session: TerminalSession, data: Buffer): void {
  if (session.pendingInputBytes + data.byteLength > PENDING_INPUT_LIMIT) return
  session.pendingInput.push({ data })
  session.pendingInputBytes += data.byteLength
}

function flushPendingInput(session: TerminalSession): void {
  const pending = session.pendingInput.splice(0)
  session.pendingInputBytes = 0
  for (const item of pending) {
    if (session.closed || session.pty === undefined) return
    try {
      session.pty.write(item.data)
    } catch {
      return
    }
  }
}

function handleResizeMessage(session: TerminalSession, message: Record<string, unknown>): void {
  const cols = parseResizeCount(message.cols, MIN_COLS, MAX_COLS)
  const rows = parseResizeCount(message.rows, MIN_ROWS, MAX_ROWS)
  if (cols === undefined || rows === undefined) return
  session.cols = cols
  session.rows = rows
  try {
    session.pty?.resize(cols, rows)
  } catch {}
}

function handleTextMessage(session: TerminalSession, text: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return
  const message = parsed as Record<string, unknown>
  if (message.type === "resize") {
    handleResizeMessage(session, message)
    return
  }
  if (message.type === "ping") {
    sendJson(session.conn, { type: "pong" })
    return
  }
  if (message.type === "close") {
    finalize(session, "client", { closeCode: 1000, closeReason: "client" })
  }
}

function handleIncoming(session: TerminalSession, data: Buffer, isBinary: boolean): void {
  if (session.closed) return
  touch(session)
  if (!allowInput(session, data.byteLength)) {
    finalize(session, "backpressure", {
      error: { code: "BACKPRESSURE", message: "input rate limit exceeded" },
      closeCode: 1008,
      closeReason: "backpressure",
    })
    return
  }
  if (session.pty === undefined) {
    if (isBinary) queueInput(session, data)
    return
  }
  if (isBinary) {
    try {
      session.pty.write(data)
    } catch {}
    return
  }
  handleTextMessage(session, data.toString("utf8"))
}

function checkBackpressure(session: TerminalSession): void {
  if (session.closed) return
  const buffered = session.conn.bufferedAmount
  if (buffered > HARD_BACKPRESSURE_LIMIT) {
    finalize(session, "backpressure", {
      error: { code: "BACKPRESSURE", message: "output backlog exceeded" },
      closeCode: 4002,
      closeReason: "backpressure",
    })
    return
  }
  if (!session.paused) {
    if (buffered > PAUSE_HIGH_WATER) {
      session.paused = true
      session.pauseStartedAt = Date.now()
      try {
        session.pty?.pause()
      } catch {}
    }
    return
  }
  if (buffered < RESUME_LOW_WATER) {
    session.paused = false
    session.pauseStartedAt = undefined
    try {
      session.pty?.resume()
    } catch {}
    return
  }
  const started = session.pauseStartedAt ?? Date.now()
  if (Date.now() - started > session.backpressureMs) {
    finalize(session, "backpressure", {
      error: { code: "BACKPRESSURE", message: "output backlog exceeded" },
      closeCode: 4002,
      closeReason: "backpressure",
    })
  }
}

function handlePtyData(session: TerminalSession, chunk: Buffer): void {
  if (session.closed || chunk.length === 0) return
  touch(session)
  appendTail(session, chunk)
  session.conn.sendBinary(chunk)
  checkBackpressure(session)
}

function handlePtyError(session: TerminalSession, error: Error): void {
  if (session.closed) return
  finalize(session, "error", {
    error: { code: "SPAWN_FAILED", message: sanitizeError(error, session.machine) },
    closeCode: 1011,
    closeReason: "error",
  })
}

function handlePtyExit(session: TerminalSession, code: number | null, signal: string | null): void {
  session.ptyExited = true
  session.resolveExit()
  if (session.closed) return
  const frames: Array<Record<string, unknown>> = [{ type: "exit", code, signal }]
  let failed = false
  if (session.machine.kind === "ssh") {
    const candidate = classifyTerminalFailure(code, session.tail.toString("utf8"), session.machine, {
      local: false,
      proxy: session.machine.proxy !== undefined,
    })
    if (candidate !== undefined) {
      failed = true
      frames.push({
        type: "error",
        code: candidate.code,
        message: clip(scrubProxyDiagnostic(candidate.message, session.machine), 1000),
      })
    }
  }
  finalize(session, "exit", {
    frames,
    closeCode: failed ? 1008 : 1000,
    closeReason: failed ? "error" : "exit",
    exitCode: code,
  })
}

function finalize(session: TerminalSession, reason: string, options: FinalizeOptions = {}): void {
  if (session.closed) return
  session.closed = true
  clearTimers(session)
  for (const frame of options.frames ?? []) sendJson(session.conn, frame)
  if (options.error !== undefined) sendErrorFrame(session.conn, options.error.code, options.error.message)
  if (session.pty !== undefined && !session.ptyExited) {
    try {
      session.pty.kill()
    } catch {}
  }
  safeCleanup(session)
  session.hub.sessions.delete(session)
  if (session.pty === undefined) session.resolveExit()
  try {
    session.conn.close(options.closeCode ?? 1000, options.closeReason ?? reason)
  } catch {}
  if (session.opened) {
    const detail: Record<string, unknown> = {
      sessionId: session.id,
      transport: session.transport,
      durationMs: Math.max(0, Date.now() - session.startedAt),
      reason,
    }
    if (options.exitCode !== undefined) detail.exitCode = options.exitCode
    audit(session, "terminal.close", true, detail)
    return
  }
  if (!session.openAudited) recordOpen(session, false, { code: "CANCELLED" })
}

function failSessionOpen(session: TerminalSession, error: unknown): void {
  if (session.closed) return
  session.closed = true
  clearTimers(session)
  safeCleanup(session)
  session.hub.sessions.delete(session)
  const failure = isMachineFailure(error)
  const code = failure ? error.code : "SPAWN_FAILED"
  const message = sanitizeError(error, session.machine)
  recordOpen(session, false, { code })
  sendErrorFrame(session.conn, code, message)
  try {
    session.conn.close(failure ? 1008 : 1011, "error")
  } catch {}
  if (session.pty === undefined) session.resolveExit()
}

function startTimers(session: TerminalSession): void {
  const env = session.ctx.env
  const idleMs = envInt(env, "CTRL_TERMINAL_IDLE_MS", 900000, 100)
  const pingMs = envPingMs(env)
  session.backpressureMs = envInt(env, "CTRL_TERMINAL_BACKPRESSURE_MS", 30000, 1)
  const idlePoll = Math.max(20, Math.min(1000, Math.floor(idleMs / 3)))
  addInterval(session, idlePoll, () => {
    if (Date.now() - session.lastActivity < idleMs) return
    finalize(session, "idle", {
      error: { code: "IDLE_TIMEOUT", message: "idle timeout" },
      closeCode: 4000,
      closeReason: "idle",
    })
  })
  if (pingMs > 0) {
    addInterval(session, pingMs, () => {
      if (Date.now() - session.lastActivity >= pingMs * 2) {
        finalize(session, "ping-timeout", {
          error: { code: "PING_TIMEOUT", message: "ping timeout" },
          closeCode: 4003,
          closeReason: "ping-timeout",
        })
        return
      }
      session.conn.ping()
    })
  }
  const backpressurePoll = Math.max(10, Math.min(250, Math.floor(session.backpressureMs / 4)))
  addInterval(session, backpressurePoll, () => checkBackpressure(session))
}

function wireConnection(session: TerminalSession): void {
  const conn = session.conn
  conn.onMessage = (data, isBinary) => handleIncoming(session, data, isBinary)
  conn.onPong = () => touch(session)
  conn.onDrain = () => checkBackpressure(session)
  conn.onClose = () => finalize(session, "client")
  conn.onError = () => finalize(session, "error")
}

function sendReady(session: TerminalSession): void {
  sendJson(session.conn, {
    type: "ready",
    sessionId: session.id,
    machine: { id: session.machine.id, name: session.machine.name, kind: session.machine.kind },
    cols: session.cols,
    rows: session.rows,
    transport: session.transport,
  })
}

function handleStartReject(session: TerminalSession, error: unknown): void {
  if (session.closed) return
  if (session.opened) {
    finalize(session, "error", {
      error: { code: "SPAWN_FAILED", message: sanitizeError(error, session.machine) },
      closeCode: 1011,
      closeReason: "error",
    })
    return
  }
  failSessionOpen(session, error)
}

async function startSession(session: TerminalSession): Promise<void> {
  let target: TerminalTarget
  try {
    target = await prepareTerminalTarget(session.machine, {
      ctrlRoot: session.ctx.root,
      env: session.ctx.env,
      homeDir: sshConfigHome(session.ctx.env),
    })
  } catch (error) {
    failSessionOpen(session, error)
    return
  }
  if (session.closed) {
    try {
      target.cleanup()
    } catch {}
    return
  }
  session.cleanup = onceCleanup(target.cleanup)
  try {
    session.pty = spawnPty({
      argv: target.argv,
      env: target.env,
      cols: session.cols,
      rows: session.rows,
      ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
      onData: (chunk) => handlePtyData(session, chunk),
      onExit: (code, signal) => handlePtyExit(session, code, signal),
      onError: (error) => handlePtyError(session, error),
    })
  } catch (error) {
    failSessionOpen(session, error)
    return
  }
  if (session.closed) {
    try {
      session.pty.kill()
    } catch {}
    return
  }
  session.opened = true
  recordOpen(session, true)
  startTimers(session)
  sendReady(session)
  flushPendingInput(session)
}

export function handleTerminalUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  ctx: AppContext,
): void {
  const parsed = parseTerminalRequest(request)
  if (!parsed.ok) {
    rejectUpgrade(socket, parsed.status, parsed.message)
    return
  }
  if (!requestHostAllowed(request, ctx.allowedHosts) || !originAllowed(request, ctx.allowedHosts)) {
    rejectUpgrade(socket, 403, "forbidden")
    return
  }
  if (ctx.auth !== undefined && ctx.auth.required && !ctx.auth.isAuthenticated(request)) {
    rejectUpgrade(socket, 401, "unauthorized")
    return
  }
  const conn = upgradeWebSocket(request, socket, head)
  if (conn === undefined) {
    rejectUpgrade(socket, 400, "invalid websocket upgrade")
    return
  }
  const machine = lookupMachine(ctx, parsed.target.machineRef)
  if (machine === undefined) {
    rejectWs(conn, "MACHINE_UNKNOWN", "machine not found", 1008, "unknown-machine")
    return
  }
  if (machine.policy.disabled || machine.state === "disabled") {
    rejectWs(conn, "MACHINE_DISABLED", "machine is disabled", 1008, "disabled")
    return
  }
  const hub = hubFor(ctx)
  const maxSessions = envInt(ctx.env, "CTRL_TERMINAL_MAX_SESSIONS", 3, 1)
  if (hub.sessions.size >= maxSessions) {
    rejectWs(conn, "TOO_MANY_SESSIONS", "too many terminal sessions", 1013, "limit")
    return
  }
  const maxPerMachine = envInt(ctx.env, "CTRL_TERMINAL_MAX_PER_MACHINE", 2, 1)
  let sameMachine = 0
  for (const existing of hub.sessions) {
    if (existing.machine.id === machine.id) sameMachine += 1
  }
  if (sameMachine >= maxPerMachine) {
    rejectWs(conn, "TOO_MANY_SESSIONS", "too many terminal sessions for machine", 1013, "limit")
    return
  }
  const transport = machine.kind === "local" ? "local" : "ssh"
  const session = createTerminalSession(
    conn,
    ctx,
    machine,
    hub,
    transport,
    parsed.target.cols,
    parsed.target.rows,
  )
  hub.sessions.add(session)
  wireConnection(session)
  void startSession(session).catch((error: unknown) => handleStartReject(session, error))
}

export function installTerminalServer(server: Server, ctx: AppContext): void {
  const existing = upgradeListeners.get(server)
  if (existing !== undefined && existing.ctx === ctx) return
  if (existing !== undefined) server.removeListener("upgrade", existing.listener)
  const listener = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    try {
      handleTerminalUpgrade(request, socket, head, ctx)
    } catch {
      rejectUpgrade(socket, 500, "internal error")
    }
  }
  server.on("upgrade", listener)
  upgradeListeners.set(server, { ctx, listener })
}

function waitForExits(waits: Promise<void>[], ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    timer.unref?.()
    Promise.all(waits).then(finish, finish)
  })
}

export async function closeTerminalServers(ctx: AppContext): Promise<void> {
  const hub = hubs.get(ctx)
  if (hub === undefined) return
  const sessions = [...hub.sessions]
  if (sessions.length === 0) return
  for (const session of sessions) {
    finalize(session, "shutdown", { closeCode: 1001, closeReason: "shutdown" })
  }
  await waitForExits(sessions.map((session) => session.exitPromise), 1000)
  for (const session of sessions) {
    try {
      session.conn.terminate()
    } catch {}
  }
}
