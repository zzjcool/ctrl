import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { Machine, MachineForward, PortForwardRuntime, PortForwardState } from "../shared/machine-types.ts"
import { LOCAL_SSH_AUTH_REF } from "../shared/machine-types.ts"
import { formatForwardListenAddress, formatForwardTargetAddress, parseStoredForwards, PORT_FORWARD_RESERVED_PORT } from "./port-forward-config.ts"
import { isLocalPortFree } from "./port-forward-ports.ts"
import { cleanupOrphanProcesses, readPidRecords, writePidRecords, type PidRecord } from "./port-forward-pids.ts"
import {
  PORT_FORWARD_READY_TIMEOUT_MS,
  PORT_FORWARD_STDERR_MAX,
  PORT_FORWARD_RECONNECT_DELAYS_MS,
  PORT_FORWARD_STOP_TIMEOUT_MS,
  classifyForwardFailure,
  cloneRuntime,
  delay,
  entryKey,
  formattedError,
  forwardFailureMessage,
  forwardRuntimeStopped,
  forwardViewOf,
  sanitizeDetail,
  signalProcessTree,
  type ForwardAuditEvent,
  type ForwardFailureDetail,
  type ForwardStartOptions,
  type ForwardStopOptions,
  type PortForwardErrorCode,
  type PortForwardManagerOptions,
} from "./port-forward-runtime.ts"
import { machinesDir } from "./secrets.ts"
import { isMachineFailure, readPinnedHostKey, tcpReach } from "./ssh-core.ts"
import { prepareSshInvocation, sshForwardArgs } from "./ssh-exec.ts"
import { MachineError, getRemoteMachineFromDb, listRemoteMachinesFromDb, recordMachineAudit } from "./service-store.ts"

export { PORT_FORWARD_READY_TIMEOUT_MS, PORT_FORWARD_RECONNECT_DELAYS_MS, PORT_FORWARD_STOP_TIMEOUT_MS, classifyForwardFailure, forwardFailureMessage, forwardRuntimeStopped, forwardViewOf } from "./port-forward-runtime.ts"
export type { PortForwardErrorCode, ForwardFailureDetail } from "./port-forward-runtime.ts"

interface ManagedAttempt {
  generation: number
  machineId: string
  forwardId: string
  localPort: number
  targetHost: string
  targetPort: number
  startedAt: string
  child?: ChildProcess
  cleanup?: () => void
  exited: boolean
  ready: boolean
  done: boolean
  resolve: (runtime: PortForwardRuntime) => void
  promise: Promise<PortForwardRuntime>
}

interface ManagedEntry {
  machineId: string
  forwardId: string
  runtime: PortForwardRuntime
  desired: boolean
  suppressed: boolean
  generation: number
  consecutiveFailures: number
  retryTimer?: NodeJS.Timeout
  attempt?: ManagedAttempt
  killTimer?: NodeJS.Timeout
}

export class PortForwardManager {
  private readonly ctrlRoot: string
  private readonly homeDir: string | undefined
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly db: () => DatabaseSync | undefined
  private readonly now: () => Date
  private readonly startedAt: string
  private readonly readyTimeoutMs: number
  private readonly readyPollMs: number
  private readonly stopTimeoutMs: number
  private readonly reconnectDelaysMs: number[]
  private readonly portFree: (port: number) => Promise<boolean>
  private readonly entries = new Map<string, ManagedEntry>()
  private readonly pids = new Map<string, PidRecord>()
  private closed = false

  constructor(options: PortForwardManagerOptions) {
    this.ctrlRoot = options.ctrlRoot
    this.homeDir = options.homeDir
    this.env = options.env
    this.db = options.db
    this.now = options.now ?? (() => new Date())
    this.startedAt = this.now().toISOString()
    this.readyTimeoutMs = options.readyTimeoutMs ?? PORT_FORWARD_READY_TIMEOUT_MS
    this.readyPollMs = options.readyPollMs ?? 100
    this.stopTimeoutMs = options.stopTimeoutMs ?? PORT_FORWARD_STOP_TIMEOUT_MS
    this.reconnectDelaysMs = options.reconnectDelaysMs ?? PORT_FORWARD_RECONNECT_DELAYS_MS
    this.portFree = options.portFree ?? ((port) => isLocalPortFree(port))
  }

  private stamp(): string {
    return this.now().toISOString()
  }

  private pidFile(): string {
    return path.join(machinesDir(this.ctrlRoot), "port-forwards.pids.json")
  }

  runtime(machineId: string, forwardId: string): PortForwardRuntime {
    const entry = this.entries.get(entryKey(machineId, forwardId))
    return entry === undefined ? forwardRuntimeStopped(this.startedAt) : cloneRuntime(entry.runtime)
  }

  viewMachine(machine: Machine): Array<Record<string, unknown>> {
    return parseStoredForwards(machine.forwards).map((forward) => forwardViewOf(forward, this.runtime(machine.id, forward.id)))
  }

  forwardViewOf(machineId: string, forward: MachineForward): Record<string, unknown> {
    return forwardViewOf(forward, this.runtime(machineId, forward.id))
  }

  private entry(machineId: string, forwardId: string): ManagedEntry {
    const key = entryKey(machineId, forwardId)
    const existing = this.entries.get(key)
    if (existing !== undefined) return existing
    const created: ManagedEntry = {
      machineId,
      forwardId,
      runtime: forwardRuntimeStopped(this.startedAt),
      desired: false,
      suppressed: false,
      generation: 0,
      consecutiveFailures: 0,
    }
    this.entries.set(key, created)
    return created
  }

  private machineOf(machineId: string): Machine | undefined {
    const db = this.db()
    if (db === undefined) return undefined
    return getRemoteMachineFromDb(db, machineId)
  }

  private resolveForward(machineId: string, forwardId: string): { machine: Machine; forward: MachineForward } | undefined {
    const machine = this.machineOf(machineId)
    if (machine === undefined) return undefined
    const forward = parseStoredForwards(machine.forwards).find((item) => item.id === forwardId)
    if (forward === undefined) return undefined
    return { machine, forward }
  }

  private audit(event: ForwardAuditEvent): void {
    const detail = event.detail === undefined ? undefined : { ...event.detail }
    try {
      const db = this.db()
      if (db !== undefined) {
        recordMachineAudit(db, {
          machineId: event.machineId,
          actor: event.actor,
          action: event.action,
          ...(event.ok === undefined ? {} : { ok: event.ok }),
          ...(detail === undefined ? {} : { detail }),
        })
      }
    } catch {}
  }

  private auditDetail(_machineId: string, forward: MachineForward, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      forwardId: forward.id,
      localPort: forward.localPort,
      targetHost: forward.targetHost,
      targetPort: forward.targetPort,
      ...(forward.label === undefined ? {} : { label: forward.label }),
      ...extra,
    }
  }

  async recoverAutoStart(): Promise<void> {
    await this.cleanupOrphans()
    const db = this.db()
    if (db === undefined) return
    for (const machine of listRemoteMachinesFromDb(db)) {
      if (machine.kind !== "ssh" || machine.policy.disabled) continue
      for (const forward of parseStoredForwards(machine.forwards)) {
        if (!forward.autoStart) continue
        this.startForward(machine.id, forward.id, { actor: "system", reason: "autostart", wait: false }).catch(() => {})
      }
    }
  }

  async startForward(machineId: string, forwardId: string, options: ForwardStartOptions = {}): Promise<PortForwardRuntime> {
    if (this.closed) throw new MachineError(503, "port forward runtime is shutting down")
    const resolved = this.resolveForward(machineId, forwardId)
    if (resolved === undefined) throw new MachineError(404, `port forward not found: ${forwardId}`)
    const { machine, forward } = resolved
    if (machine.kind !== "ssh") throw new MachineError(400, "local machine does not support port forwards")
    if (machine.policy.disabled) throw new MachineError(409, "MACHINE_DISABLED: machine is disabled", { errorCode: "MACHINE_DISABLED" })
    if (forward.localPort === PORT_FORWARD_RESERVED_PORT) throw new MachineError(400, `localPort ${PORT_FORWARD_RESERVED_PORT} is reserved by ctrl`)
    const entry = this.entry(machineId, forwardId)
    entry.suppressed = false
    entry.desired = true
    if (options.reason === "manual" || options.reason === "autostart") entry.consecutiveFailures = 0
    if (entry.runtime.state === "running" && entry.attempt !== undefined && !entry.attempt.exited) return cloneRuntime(entry.runtime)
    if (entry.attempt === undefined) {
      const promise = this.kickAttempt(entry, machine, forward, { actor: options.actor ?? "human", reason: options.reason ?? "manual" })
      if (options.wait !== false) return await promise
      return cloneRuntime(entry.runtime)
    }
    return options.wait === false ? cloneRuntime(entry.runtime) : await this.attemptOutcome(entry)
  }

  private async attemptOutcome(entry: ManagedEntry): Promise<PortForwardRuntime> {
    const attempt = entry.attempt
    if (attempt === undefined) return cloneRuntime(entry.runtime)
    return await attempt.promise
  }

  private kickAttempt(
    entry: ManagedEntry,
    machine: Machine,
    forward: MachineForward,
    options: { actor: string; reason: "manual" | "autostart" | "reconnect" | "update" },
  ): Promise<PortForwardRuntime> {
    this.clearRetryTimer(entry)
    const generation = ++entry.generation
    const stamp = this.stamp()
    entry.desired = true
    entry.runtime = {
      state: "starting",
      since: stamp,
      lastAttempt: stamp,
      attempts: entry.runtime.attempts + 1,
    }
    let resolveFn: (runtime: PortForwardRuntime) => void = () => {}
    const promise = new Promise<PortForwardRuntime>((resolve) => {
      resolveFn = resolve
    })
    const attempt: ManagedAttempt = {
      generation,
      machineId: machine.id,
      forwardId: forward.id,
      localPort: forward.localPort,
      targetHost: forward.targetHost,
      targetPort: forward.targetPort,
      startedAt: stamp,
      exited: false,
      ready: false,
      done: false,
      resolve: resolveFn,
      promise,
    }
    entry.attempt = attempt
    void this.executeAttempt(entry, attempt, machine, forward, options)
    return promise
  }

  private finishAttempt(entry: ManagedEntry, attempt: ManagedAttempt, runtime: PortForwardRuntime): void {
    if (attempt.done) return
    attempt.done = true
    if (entry.attempt === attempt) entry.attempt = undefined
    attempt.resolve(runtime)
  }

  private clearAttemptTimers(entry: ManagedEntry): void {
    if (entry.killTimer !== undefined) {
      clearTimeout(entry.killTimer)
      entry.killTimer = undefined
    }
  }

  private clearRetryTimer(entry: ManagedEntry): void {
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = undefined
    }
  }

  private setFailureRuntime(entry: ManagedEntry, attempt: ManagedAttempt, failure: ForwardFailureDetail): void {
    entry.runtime = {
      state: "error",
      errorCode: failure.code,
      lastError: formattedError(failure),
      since: this.stamp(),
      lastAttempt: attempt.startedAt,
      attempts: entry.runtime.attempts,
    }
  }

  private scheduleReconnect(entry: ManagedEntry, attempt: ManagedAttempt, forward: MachineForward, failure: ForwardFailureDetail, options: { actor: string; reason: string }): void {
    if (this.closed || !entry.desired || entry.suppressed) return
    const delays = this.reconnectDelaysMs.length > 0 ? this.reconnectDelaysMs : PORT_FORWARD_RECONNECT_DELAYS_MS
    const delayMs = delays[Math.min(Math.max(0, entry.consecutiveFailures - 1), delays.length - 1)] as number
    const nextRetryAt = new Date(this.now().getTime() + delayMs).toISOString()
    entry.runtime = { ...entry.runtime, nextRetryAt }
    this.audit({
      machineId: entry.machineId,
      actor: "system",
      action: "forward.reconnect",
      ok: false,
      detail: {
        forwardId: forward.id,
        localPort: forward.localPort,
        targetHost: forward.targetHost,
        targetPort: forward.targetPort,
        attempts: entry.runtime.attempts,
        errorCode: failure.code,
        nextRetryAt,
        source: options.reason,
      },
    })
    this.clearRetryTimer(entry)
    const timer = setTimeout(() => {
      entry.retryTimer = undefined
      if (this.closed || !entry.desired || entry.suppressed) return
      const resolved = this.resolveForward(entry.machineId, entry.forwardId)
      if (resolved === undefined) {
        this.setStopped(entry)
        return
      }
      if (resolved.machine.policy.disabled) {
        this.setStopped(entry)
        return
      }
      this.kickAttempt(entry, resolved.machine, resolved.forward, { actor: "system", reason: "reconnect" }).catch(() => {})
    }, delayMs)
    timer.unref?.()
    entry.retryTimer = timer
  }

  private failAttempt(
    entry: ManagedEntry,
    attempt: ManagedAttempt,
    forward: MachineForward,
    failure: ForwardFailureDetail,
    options: { actor: string; reason: string },
  ): void {
    if (attempt.done) return
    this.setFailureRuntime(entry, attempt, failure)
    entry.consecutiveFailures += 1
    if (options.reason !== "reconnect") {
      this.audit({
        machineId: entry.machineId,
        actor: options.actor,
        action: "forward.start",
        ok: false,
        detail: this.auditDetail(entry.machineId, forward, { errorCode: failure.code, source: options.reason }),
      })
    }
    this.scheduleReconnect(entry, attempt, forward, failure, options)
    this.finishAttempt(entry, attempt, cloneRuntime(entry.runtime))
    signalProcessTree(attempt.child, "SIGTERM")
    this.clearAttemptTimers(entry)
    const child = attempt.child
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => {
        signalProcessTree(child, "SIGKILL")
      }, 750)
      timer.unref?.()
      entry.killTimer = timer
    }
  }

  private async markRunning(entry: ManagedEntry, attempt: ManagedAttempt, machine: Machine, forward: MachineForward, options: { actor: string; reason: string }): Promise<void> {
    attempt.ready = true
    entry.consecutiveFailures = 0
    const pid = attempt.child?.pid
    entry.runtime = {
      state: "running",
      since: this.stamp(),
      lastAttempt: attempt.startedAt,
      attempts: entry.runtime.attempts,
      ...(pid === undefined ? {} : { pid }),
    }
    this.audit({
      machineId: machine.id,
      actor: options.actor,
      action: "forward.start",
      ok: true,
      detail: this.auditDetail(machine.id, forward, { source: options.reason === "update" ? "manual" : options.reason }),
    })
    attempt.resolve(cloneRuntime(entry.runtime))
  }

  private async executeAttempt(
    entry: ManagedEntry,
    attempt: ManagedAttempt,
    machine: Machine,
    forward: MachineForward,
    options: { actor: string; reason: "manual" | "autostart" | "reconnect" | "update" },
  ): Promise<void> {
    let cleanup: (() => void) | undefined
    try {
      if (this.closed || !entry.desired || entry.suppressed || entry.generation !== attempt.generation) return
      const free = await this.portFree(attempt.localPort)
      if (attempt.done || entry.generation !== attempt.generation) return
      if (!free) {
        this.failAttempt(entry, attempt, forward, { code: "PORT_IN_USE", message: forwardFailureMessage("PORT_IN_USE", attempt.localPort), detail: "" }, options)
        return
      }
      const prepared = await prepareSshInvocation(machine, this.ctrlRoot, {
        reuse: false,
        ...(this.homeDir === undefined ? {} : { homeDir: this.homeDir }),
        ...(this.env === undefined ? {} : { env: this.env }),
      })
      cleanup = prepared.cleanup
      if (attempt.done || entry.generation !== attempt.generation) {
        cleanup()
        return
      }
      const args = sshForwardArgs(
        machine,
        this.ctrlRoot,
        prepared.keyFile,
        { localPort: forward.localPort, targetHost: forward.targetHost, targetPort: forward.targetPort },
        prepared.baseOptions,
      )
      const env: NodeJS.ProcessEnv = {
        ...prepared.env,
        CTRL_PORT_FORWARD_MACHINE: machine.id,
        CTRL_PORT_FORWARD_ID: forward.id,
      }
      const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"], env, detached: process.platform !== "win32" })
      this.attachChild(entry, attempt, machine, forward, child, cleanup, options)
      await this.watchAttempt(entry, attempt, machine, forward, options)
    } catch (error) {
      if (cleanup !== undefined && attempt.cleanup === undefined) cleanup()
      if (attempt.done || entry.generation !== attempt.generation) return
      const failure = this.failureFromError(error, machine, forward)
      this.failAttempt(entry, attempt, forward, failure, options)
    }
  }

  private failureFromError(error: unknown, machine: Machine, forward: MachineForward): ForwardFailureDetail {
    if (isMachineFailure(error)) {
      const code = error.code as PortForwardErrorCode
      const raw = error.message.startsWith(`${error.code}: `) ? error.message.slice(error.code.length + 2) : error.message
      return { code, message: raw, detail: "" }
    }
    const text = error instanceof Error ? error.message : String(error)
    return { code: "FORWARD_FAILED", message: "could not start ssh port forward", detail: sanitizeDetail(text, machine) }
  }

  private attachChild(
    entry: ManagedEntry,
    attempt: ManagedAttempt,
    machine: Machine,
    forward: MachineForward,
    child: ChildProcess,
    cleanup: () => void,
    options: { actor: string; reason: string },
  ): void {
    attempt.child = child
    attempt.cleanup = cleanup
    const pid = child.pid
    if (pid !== undefined) {
      entry.runtime = { ...entry.runtime, pid }
      this.pids.set(entryKey(entry.machineId, entry.forwardId), {
        pid,
        machineId: entry.machineId,
        forwardId: entry.forwardId,
        localPort: forward.localPort,
        targetHost: forward.targetHost,
        targetPort: forward.targetPort,
        startedAt: attempt.startedAt,
      })
      this.syncPidFile()
    }
    let stderr = ""
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length >= PORT_FORWARD_STDERR_MAX) return
      stderr += chunk.toString("utf8").slice(0, PORT_FORWARD_STDERR_MAX - stderr.length)
    })
    child.stdout?.on("data", () => {})
    child.once("error", () => {})
    child.once("close", (code, signal) => {
      attempt.exited = true
      this.cleanupAttempt(entry, attempt)
      this.handleChildClose(entry, attempt, machine, forward, code, signal, stderr, options)
    })
  }

  private cleanupAttempt(entry: ManagedEntry, attempt: ManagedAttempt): void {
    if (attempt.cleanup !== undefined) {
      attempt.cleanup()
      attempt.cleanup = undefined
    }
    if (attempt.child?.pid !== undefined) {
      const key = entryKey(entry.machineId, entry.forwardId)
      const current = this.pids.get(key)
      if (current !== undefined && current.pid === attempt.child.pid) {
        this.pids.delete(key)
        this.syncPidFile()
      }
    }
    this.clearAttemptTimers(entry)
  }

  private handleChildClose(
    entry: ManagedEntry,
    attempt: ManagedAttempt,
    machine: Machine,
    forward: MachineForward,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
    options: { actor: string; reason: string },
  ): void {
    const current = entry.generation === attempt.generation && entry.desired && !entry.suppressed && !machine.policy.disabled
    const wasRunning = attempt.ready || entry.runtime.state === "running"
    const pinned = readPinnedHostKey(this.ctrlRoot, machine) !== undefined
    const localMode = machine.credentialRef === LOCAL_SSH_AUTH_REF
    const proxyActive = machine.proxy !== undefined
    const suffix = wasRunning ? stderr : stderr === "" ? `ssh exited with code ${String(code ?? signal ?? "unknown")}` : stderr
    const failure = classifyForwardFailure(suffix, machine, pinned, localMode, proxyActive, forward.localPort)
    if (wasRunning && current) {
      this.setFailureRuntime(entry, attempt, failure)
      entry.consecutiveFailures += 1
      this.scheduleReconnect(entry, attempt, forward, failure, options)
      this.finishAttempt(entry, attempt, cloneRuntime(entry.runtime))
      return
    }
    if (attempt.done) return
    if (!current) {
      this.finishAttempt(entry, attempt, cloneRuntime(entry.runtime))
      return
    }
    this.failAttempt(entry, attempt, forward, failure, options)
  }

  private async watchAttempt(
    entry: ManagedEntry,
    attempt: ManagedAttempt,
    machine: Machine,
    forward: MachineForward,
    options: { actor: string; reason: "manual" | "autostart" | "reconnect" | "update" },
  ): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs
    while (!attempt.done && !attempt.exited && entry.generation === attempt.generation && Date.now() < deadline) {
      const reach = await tcpReach("127.0.0.1", forward.localPort, 500)
      if (attempt.done || attempt.exited || entry.generation !== attempt.generation) return
      if (reach.ok) {
        await this.markRunning(entry, attempt, machine, forward, options)
        return
      }
      await delay(this.readyPollMs)
    }
    if (attempt.done || attempt.exited || entry.generation !== attempt.generation) return
    this.failAttempt(
      entry,
      attempt,
      forward,
      {
        code: "TIMEOUT",
        message: forwardFailureMessage("TIMEOUT", forward.localPort),
        detail: "",
      },
      options,
    )
  }

  private setStopped(entry: ManagedEntry): void {
    const previous = entry.runtime
    const next: PortForwardRuntime = {
      state: "stopped" as PortForwardState,
      since: this.stamp(),
      attempts: previous.attempts,
      ...(previous.lastAttempt === undefined ? {} : { lastAttempt: previous.lastAttempt }),
    }
    entry.runtime = next
    entry.desired = false
  }

  private async terminateAttempt(entry: ManagedEntry, attempt: ManagedAttempt | undefined, wait: boolean): Promise<void> {
    if (attempt === undefined) return
    attempt.done = true
    const child = attempt.child
    if (attempt.cleanup !== undefined) {
      attempt.cleanup()
      attempt.cleanup = undefined
    }
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve())
    })
    signalProcessTree(child, "SIGTERM")
    if (!wait) {
      const timer = setTimeout(() => signalProcessTree(child, "SIGKILL"), this.stopTimeoutMs)
      timer.unref?.()
      return
    }
    const term = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), this.stopTimeoutMs)
        timer.unref?.()
      }),
    ])
    if (!term) {
      signalProcessTree(child, "SIGKILL")
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500)
          timer.unref?.()
        }),
      ])
    }
  }

  async stopForward(machineId: string, forwardId: string, options: ForwardStopOptions = {}): Promise<PortForwardRuntime> {
    const entry = this.entries.get(entryKey(machineId, forwardId))
    if (entry === undefined) return forwardRuntimeStopped(this.startedAt)
    const wasActive = entry.runtime.state !== "stopped"
    entry.desired = false
    if (options.byUser === true) entry.suppressed = true
    entry.generation += 1
    this.clearRetryTimer(entry)
    const attempt = entry.attempt
    if (entry.attempt !== undefined) entry.attempt = undefined
    const previous = entry.runtime
    entry.runtime = {
      state: "stopped",
      since: this.stamp(),
      attempts: previous.attempts,
      ...(previous.lastAttempt === undefined ? {} : { lastAttempt: previous.lastAttempt }),
    }
    if (attempt !== undefined) {
      const pending = attempt.promise
      attempt.resolve(cloneRuntime(entry.runtime))
      void pending.catch(() => {})
      await this.terminateAttempt(entry, attempt, options.wait !== false)
    }
    const key = entryKey(machineId, forwardId)
    const current = this.pids.get(key)
    if (current !== undefined) {
      this.pids.delete(key)
      this.syncPidFile()
    }
    if (options.audit !== false && (wasActive || options.byUser === true)) {
      const resolved = this.resolveForward(machineId, forwardId)
      this.audit({
        machineId,
        actor: options.actor ?? (options.byUser === true ? "human" : "system"),
        action: "forward.stop",
        ok: true,
        detail: {
          forwardId,
          ...(resolved === undefined ? {} : { localPort: resolved.forward.localPort, targetHost: resolved.forward.targetHost, targetPort: resolved.forward.targetPort }),
          ...(options.reason === undefined ? {} : { reason: options.reason }),
        },
      })
    }
    return cloneRuntime(entry.runtime)
  }

  async removeForward(machineId: string, forwardId: string, options: { actor?: string } = {}): Promise<void> {
    await this.stopForward(machineId, forwardId, { byUser: false, wait: true, audit: false, ...(options.actor === undefined ? {} : { actor: options.actor }) })
    this.entries.delete(entryKey(machineId, forwardId))
  }

  async stopMachine(machineId: string, options: { actor?: string; reason?: string } = {}): Promise<void> {
    const targets = [...this.entries.values()].filter((entry) => entry.machineId === machineId)
    await Promise.allSettled(
      targets.map((entry) =>
        this.stopForward(machineId, entry.forwardId, {
          actor: options.actor ?? "system",
          byUser: false,
          wait: true,
          audit: true,
          ...(options.reason === undefined ? {} : { reason: options.reason }),
        }),
      ),
    )
  }

  async removeMachine(machineId: string, options: { actor?: string } = {}): Promise<void> {
    await this.stopMachine(machineId, { actor: options.actor ?? "system", reason: "machine deleted" })
    for (const [key, entry] of this.entries) {
      if (entry.machineId === machineId) this.entries.delete(key)
    }
  }

  async onMachineAvailable(machineId: string, options: { actor?: string; reason?: string } = {}): Promise<void> {
    if (this.closed) return
    const resolvedMachine = this.machineOf(machineId)
    if (resolvedMachine === undefined || resolvedMachine.policy.disabled || resolvedMachine.kind !== "ssh") return
    for (const forward of parseStoredForwards(resolvedMachine.forwards)) {
      if (!forward.autoStart) continue
      const entry = this.entries.get(entryKey(machineId, forward.id))
      if (entry !== undefined && (entry.suppressed || entry.runtime.state === "running" || entry.runtime.state === "starting")) continue
      if (entry?.attempt !== undefined && !entry.attempt.done) continue
      if (entry !== undefined) this.clearRetryTimer(entry)
      this.startForward(machineId, forward.id, { actor: options.actor ?? "system", reason: "autostart", wait: false }).catch(() => {})
    }
  }

  async onMachineEndpointChanged(machineId: string, options: { actor?: string } = {}): Promise<void> {
    const machine = this.machineOf(machineId)
    if (machine === undefined) return
    if (machine.policy.disabled) {
      await this.stopMachine(machineId, { actor: options.actor ?? "system", reason: "machine disabled" })
      return
    }
    const targets = [...this.entries.values()].filter((entry) => entry.machineId === machineId)
    const restart: string[] = []
    for (const entry of targets) {
      const active = entry.desired || entry.runtime.state === "running" || entry.runtime.state === "starting"
      if (!active || entry.suppressed) continue
      entry.desired = true
      restart.push(entry.forwardId)
    }
    await Promise.allSettled(restart.map((forwardId) => this.restartForward(machineId, forwardId, options.actor ?? "system")))
  }

  private async restartForward(machineId: string, forwardId: string, actor: string): Promise<void> {
    await this.stopForward(machineId, forwardId, { actor, byUser: false, wait: true, audit: false })
    await this.startForward(machineId, forwardId, { actor, reason: "manual", wait: false }).catch(() => {})
  }

  async handleForwardUpdated(
    machineId: string,
    previous: MachineForward,
    next: MachineForward,
    options: { actor?: string } = {},
  ): Promise<PortForwardRuntime> {
    const actor = options.actor ?? "human"
    const machine = this.machineOf(machineId)
    if (machine === undefined) return forwardRuntimeStopped(this.startedAt)
    const key = entryKey(machineId, next.id)
    const entry = this.entries.get(key)
    if (machine.policy.disabled) {
      if (entry !== undefined) await this.stopForward(machineId, next.id, { actor, byUser: false, wait: true, audit: false, reason: "machine disabled" })
      return this.runtime(machineId, next.id)
    }
    const endpointChanged = previous.localPort !== next.localPort || previous.targetHost !== next.targetHost || previous.targetPort !== next.targetPort
    const autoOn = !previous.autoStart && next.autoStart
    const autoOff = previous.autoStart && !next.autoStart
    const active = entry !== undefined && (entry.desired || entry.runtime.state === "running" || entry.runtime.state === "starting")
    if (endpointChanged) {
      if (active) {
        await this.restartForward(machineId, next.id, actor)
        return this.runtime(machineId, next.id)
      }
      if (autoOn) {
        if (entry !== undefined) entry.suppressed = false
        this.startForward(machineId, next.id, { actor, reason: "autostart", wait: false }).catch(() => {})
      }
      return this.runtime(machineId, next.id)
    }
    if (autoOn) {
      if (entry !== undefined) entry.suppressed = false
      const current = this.runtime(machineId, next.id)
      if (current.state !== "running" && current.state !== "starting") {
        this.startForward(machineId, next.id, { actor, reason: "autostart", wait: false }).catch(() => {})
      }
    } else if (autoOff && entry !== undefined) {
      const waiting = entry.runtime.state === "error" && entry.attempt === undefined && entry.runtime.nextRetryAt !== undefined
      if (waiting) await this.stopForward(machineId, next.id, { actor, byUser: false, wait: true, audit: false, reason: "autoStart off" })
    }
    return this.runtime(machineId, next.id)
  }

  private syncPidFile(): void {
    writePidRecords(this.pidFile(), [...this.pids.values()])
  }

  private async cleanupOrphans(): Promise<void> {
    const file = this.pidFile()
    const records = readPidRecords(file)
    const ownedPids = new Set([...this.pids.values()].map((entry) => entry.pid))
    await cleanupOrphanProcesses(records, ownedPids)
    if (this.pids.size === 0) writePidRecords(file, [])
    else this.syncPidFile()
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const targets = [...this.entries.values()]
    await Promise.allSettled(
      targets.map((entry) =>
        this.stopForward(entry.machineId, entry.forwardId, {
          actor: "system",
          byUser: false,
          wait: true,
          audit: false,
          reason: "shutdown",
        }),
      ),
    )
    this.entries.clear()
    this.pids.clear()
    this.syncPidFile()
  }
}

export function buildForwardCommandPreview(forward: MachineForward): string {
  return `ssh -N -L 127.0.0.1:${forward.localPort}:${formatForwardTargetAddress(forward.targetHost, forward.targetPort)} <machine>`
}
