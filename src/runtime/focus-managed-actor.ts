import { emptyFocusActorUsage } from "../ports/focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorEventKind,
  FocusActorMessage,
  FocusActorSpec,
  FocusActorStatus,
  FocusActorSummary,
  FocusActorUsage,
  FocusSendAck,
  FocusSendDisposition,
} from "../ports/focus-actor.ts"
import type { FocusPiConfig, FocusPiResources } from "./pi-config.ts"
import type { FocusCustomToolsFactory, FocusSessionBackend, FocusSessionFactory } from "./focus-session.ts"
import {
  FOCUS_PROMPT_RETRY_DELAY_MS,
  accumulateUsage,
  createFocusStepState,
  errorText,
  focusPromptErrorPayload,
  isTransientPromptError,
  observeFocusActorEvent,
  resetFocusStepPrompt,
  resolveIdleHibernateMs,
} from "./focus-daemon-support.ts"

export interface ManagedFocusInit {
  spec: FocusActorSpec
  sessionFactory: FocusSessionFactory
  config: FocusPiConfig
  resources: FocusPiResources
  customToolsFactory: FocusCustomToolsFactory | undefined
  idleHibernateMs: number | undefined
  eventBufferSize: number
  onEvent: (event: FocusActorEvent) => void
}
export class ManagedFocus {
  readonly spec: FocusActorSpec
  private readonly sessionFactory: FocusSessionFactory
  private readonly config: FocusPiConfig
  private readonly resources: FocusPiResources
  private readonly customToolsFactory: FocusCustomToolsFactory | undefined
  private readonly idleHibernateMs: number | undefined
  private readonly eventBufferSize: number
  private readonly onEvent: (event: FocusActorEvent) => void
  private statusValue: FocusActorStatus = "idle"
  private usageValue: FocusActorUsage = emptyFocusActorUsage()
  private activeSubagentsValue = 0
  private seq = 0
  private lastActivityAt = new Date().toISOString()
  private readonly buffer: FocusActorEvent[] = []
  private backend: FocusSessionBackend | undefined
  private unsubscribeBackend: (() => void) | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private readonly stepState = createFocusStepState()
  private readonly pending: FocusActorMessage[] = []
  private pendingTimer: NodeJS.Timeout | undefined
  private statusSyncTimer: NodeJS.Timeout | undefined
  private promptToken = 0
  private stepCredited = false
  private chain: Promise<unknown> = Promise.resolve()
  constructor(init: ManagedFocusInit) {
    this.spec = init.spec
    this.sessionFactory = init.sessionFactory
    this.config = init.config
    this.resources = init.resources
    this.customToolsFactory = init.customToolsFactory
    this.idleHibernateMs = resolveIdleHibernateMs(init.spec, init.idleHibernateMs)
    this.eventBufferSize = init.eventBufferSize
    this.onEvent = init.onEvent
  }
  async start(): Promise<void> {
    await this.openBackend(false)
    this.armIdleTimer()
  }
  status(): FocusActorStatus {
    return this.statusValue
  }
  summary(): FocusActorSummary {
    return {
      focusId: this.spec.focusId,
      status: this.statusValue,
      activeSubagents: this.activeSubagentsValue,
      usage: { ...this.usageValue },
      lastActivityAt: this.lastActivityAt,
    }
  }
  snapshot(sinceSeq?: number): Record<string, unknown> {
    const events = sinceSeq === undefined || sinceSeq <= 0
      ? [...this.buffer]
      : this.buffer.filter((event) => event.seq > sinceSeq)
    return {
      ...this.summary(),
      seq: this.seq,
      events,
      spec: this.spec,
    }
  }
  async send(message: FocusActorMessage): Promise<FocusSendAck> {
    return await this.exclusive(async () => await this.sendLocked(message))
  }
  async abort(reason?: string): Promise<void> {
    await this.exclusive(async () => {
      if (this.statusValue === "dead" || this.statusValue === "hibernated") return
      const backend = this.backend
      const wasRunning = this.statusValue === "running" || backend?.isBusy?.() === true
      if (!wasRunning && this.pending.length === 0) return
      this.promptToken += 1
      this.clearIdleTimer()
      this.pending.length = 0
      this.clearPendingTimer()
      if (backend !== undefined) {
        try {
          backend.clearQueue?.()
        } catch {}
        try {
          await backend.abort(reason)
        } catch {}
      }
      if (this.statusValue === "running") {
        this.statusValue = "idle"
        const data: Record<string, unknown> = { aborted: true }
        if (reason !== undefined) data.reason = reason
        this.emit("turn_end", data)
      }
      this.armIdleTimer()
    })
  }
  async hibernate(): Promise<void> {
    await this.exclusive(async () => {
      if (this.statusValue === "dead" || this.statusValue === "hibernated") return
      this.clearIdleTimer()
      await this.abortAndDisposeBackend()
      this.statusValue = "hibernated"
      this.emit("hibernated", {})
    })
  }
  private async sendLocked(message: FocusActorMessage): Promise<FocusSendAck> {
    if (this.statusValue === "dead") return { ok: false, reason: "dead" }
    const budget = this.budgetError()
    if (budget !== undefined) return { ok: false, reason: "budget_exceeded", error: budget }
    const wasHibernated = this.statusValue === "hibernated"
    try {
      await this.openBackend(wasHibernated)
    } catch (error) {
      return { ok: false, reason: "rejected", error: errorText(error) }
    }
    this.clearIdleTimer()
    const backend = this.backend
    if (backend === undefined) return { ok: false, reason: "rejected", error: "focus backend unavailable" }
    if (wasHibernated) {
      this.statusValue = "idle"
      this.emit("woken", { reason: "message", messageId: message.id })
    }
    return await this.dispatch(backend, message, wasHibernated ? "woken" : undefined)
  }
  private backendBusy(backend: FocusSessionBackend): boolean {
    if (backend.isBusy !== undefined) return backend.isBusy()
    return this.statusValue === "running"
  }
  private async dispatch(
    backend: FocusSessionBackend,
    message: FocusActorMessage,
    dispositionOverride?: FocusSendDisposition,
  ): Promise<FocusSendAck> {
    if (message.mode === "redirect") return await this.dispatchRedirect(backend, message, dispositionOverride)
    if (this.backendBusy(backend)) return await this.deliverIntoActiveRun(backend, message)
    return this.beginDelivery(backend, message, dispositionOverride ?? "started")
  }
  private async deliverIntoActiveRun(
    backend: FocusSessionBackend,
    message: FocusActorMessage,
  ): Promise<FocusSendAck> {
    try {
      await backend.prompt(message)
      if (this.statusValue !== "dead" && this.statusValue !== "hibernated") this.statusValue = "running"
      return { ok: true, disposition: message.mode === "steer" ? "steered" : "queued" }
    } catch (error) {
      if (isTransientPromptError(error)) {
        this.enqueuePending(message)
        return { ok: true, disposition: "queued" }
      }
      return { ok: false, reason: "rejected", error: errorText(error) }
    }
  }
  private async dispatchRedirect(
    backend: FocusSessionBackend,
    message: FocusActorMessage,
    dispositionOverride?: FocusSendDisposition,
  ): Promise<FocusSendAck> {
    this.promptToken += 1
    this.pending.length = 0
    this.clearPendingTimer()
    try {
      backend.clearQueue?.()
    } catch {}
    try {
      await backend.abort("redirect")
    } catch {}
    if (this.backend !== backend) return { ok: false, reason: "rejected", error: "focus backend changed" }
    try {
      backend.clearQueue?.()
    } catch {}
    if (this.statusValue !== "dead" && this.statusValue !== "hibernated") this.statusValue = "idle"
    return this.beginDelivery(backend, message, dispositionOverride ?? "started")
  }
  private beginDelivery(
    backend: FocusSessionBackend,
    message: FocusActorMessage,
    disposition: FocusSendDisposition,
  ): FocusSendAck {
    const token = ++this.promptToken
    this.statusValue = "running"
    this.clearIdleTimer()
    this.clearPendingTimer()
    resetFocusStepPrompt(this.stepState)
    let pending: Promise<void>
    try {
      pending = backend.prompt(message)
    } catch (error) {
      if (isTransientPromptError(error)) {
        this.statusValue = "idle"
        this.enqueuePending(message)
        return { ok: true, disposition: "queued" }
      }
      this.statusValue = "idle"
      this.emitPromptFailure(error, message)
      this.armIdleTimer()
      return { ok: false, reason: "rejected", error: errorText(error) }
    }
    void Promise.resolve(pending).then(
      () => {
        this.finishDelivery(backend, token)
      },
      (error: unknown) => {
        this.rejectDelivery(error, backend, message, token)
      },
    )
    return { ok: true, disposition }
  }
  private finishDelivery(backend: FocusSessionBackend, token: number): void {
    if (token !== this.promptToken) return
    if (this.statusValue === "dead" || this.statusValue === "hibernated") return
    if (backend !== this.backend) return
    if (backend.isBusy?.() === true) {
      this.statusValue = "running"
      return
    }
    if (this.statusValue === "running") this.statusValue = "idle"
    this.armIdleTimer()
    void this.flushPending()
  }
  private rejectDelivery(
    error: unknown,
    backend: FocusSessionBackend,
    message: FocusActorMessage,
    token: number,
  ): void {
    if (token !== this.promptToken) return
    if (this.statusValue === "dead" || this.statusValue === "hibernated") return
    if (backend !== this.backend) return
    if (isTransientPromptError(error)) {
      this.statusValue = "idle"
      this.enqueuePending(message)
      this.armIdleTimer()
      return
    }
    this.statusValue = "idle"
    this.emitPromptFailure(error, message)
    this.armIdleTimer()
    void this.flushPending()
  }
  private emitPromptFailure(error: unknown, message: FocusActorMessage): void {
    const payload = focusPromptErrorPayload({
      error,
      message,
      state: this.stepState,
      sessionDir: this.spec.sessionDir,
      retryable: false,
      retried: false,
    })
    this.emit("error", payload)
  }
  private enqueuePending(message: FocusActorMessage): void {
    if (this.pending.some((item) => item.id === message.id)) return
    this.pending.push(message)
    this.schedulePendingFlush()
  }
  private clearPendingTimer(): void {
    if (this.pendingTimer === undefined) return
    clearTimeout(this.pendingTimer)
    this.pendingTimer = undefined
  }
  private schedulePendingFlush(): void {
    if (this.pendingTimer !== undefined) return
    if (this.statusValue === "dead" || this.statusValue === "hibernated") return
    if (this.pending.length === 0) return
    const timer = setTimeout(() => {
      this.pendingTimer = undefined
      void this.flushPending()
    }, FOCUS_PROMPT_RETRY_DELAY_MS)
    timer.unref?.()
    this.pendingTimer = timer
  }
  private async flushPending(): Promise<void> {
    if (this.pending.length === 0) return
    await this.exclusive(async () => {
      if (this.pending.length === 0) return
      if (this.statusValue === "dead" || this.statusValue === "hibernated") return
      const backend = this.backend
      if (backend === undefined) return
      if (this.statusValue === "running" || backend.isBusy?.() === true) {
        if (this.statusValue !== "running") this.schedulePendingFlush()
        return
      }
      const next = this.pending.shift()
      if (next === undefined) return
      const ack = this.beginDelivery(backend, next, next.mode === "steer" ? "steered" : "queued")
      if (!ack.ok) this.schedulePendingFlush()
      else if (this.pending.length > 0 && backend.isBusy?.() !== true) this.schedulePendingFlush()
    })
  }
  private async openBackend(restored: boolean): Promise<void> {
    if (this.backend !== undefined) return
    const customTools = this.customToolsFactory === undefined ? undefined : await this.customToolsFactory(this.spec)
    const created = await this.sessionFactory.create({
      spec: this.spec,
      config: this.config,
      resources: this.resources,
      restored,
      ...(customTools === undefined ? {} : { customTools }),
    })
    this.backend = created
    this.unsubscribeBackend = created.subscribe((event) => this.recordEvent(event.kind, event.data))
  }
  private async abortAndDisposeBackend(): Promise<void> {
    const backend = this.backend
    if (backend === undefined) return
    this.promptToken += 1
    this.pending.length = 0
    this.clearPendingTimer()
    this.clearStatusSyncTimer()
    try {
      backend.clearQueue?.()
    } catch {}
    if (this.statusValue === "running" || backend.isBusy?.() === true) {
      try {
        await backend.abort("hibernated")
      } catch {}
      if (this.statusValue === "running") {
        this.statusValue = "idle"
        this.emit("turn_end", { aborted: true, reason: "hibernated" })
      }
    }
    const unsubscribe = this.unsubscribeBackend
    this.unsubscribeBackend = undefined
    this.backend = undefined
    if (unsubscribe !== undefined) unsubscribe()
    try {
      await backend.dispose()
    } catch {}
  }
  private recordEvent(kind: FocusActorEventKind, data: Record<string, unknown>): void {
    if (this.statusValue === "dead") return
    observeFocusActorEvent(this.stepState, kind, data)
    if (kind === "turn_start") {
      this.statusValue = "running"
      this.usageValue.calls += 1
      this.usageValue.steps += 1
      this.stepCredited = true
      this.clearIdleTimer()
      this.clearStatusSyncTimer()
    } else if (kind === "progress" && data.phase === "step_start") {
      if (this.stepCredited) this.stepCredited = false
      else this.usageValue.steps += 1
    } else if (kind === "turn_end") {
      if (data.willRetry !== true && this.backend?.isBusy?.() !== true) this.statusValue = "idle"
    }
    this.emit(kind, data)
    if (kind === "turn_end" && data.willRetry !== true) {
      if (this.statusValue === "idle") {
        this.armIdleTimer()
        void this.flushPending()
      } else {
        this.scheduleStatusSync()
      }
    }
  }
  private scheduleStatusSync(): void {
    if (this.statusSyncTimer !== undefined) return
    const timer = setTimeout(() => {
      this.statusSyncTimer = undefined
      if (this.statusValue !== "running") return
      if (this.backend?.isBusy?.() === true) return
      this.statusValue = "idle"
      this.armIdleTimer()
      void this.flushPending()
    }, 20)
    timer.unref?.()
    this.statusSyncTimer = timer
  }
  private clearStatusSyncTimer(): void {
    if (this.statusSyncTimer === undefined) return
    clearTimeout(this.statusSyncTimer)
    this.statusSyncTimer = undefined
  }
  private emit(kind: FocusActorEventKind, data: Record<string, unknown>): void {
    this.seq += 1
    const at = new Date().toISOString()
    const event: FocusActorEvent = {
      focusId: this.spec.focusId,
      seq: this.seq,
      kind,
      at,
      data: { ...data },
    }
    this.buffer.push(event)
    if (this.buffer.length > this.eventBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.eventBufferSize)
    }
    this.lastActivityAt = at
    if (kind === "usage") accumulateUsage(this.usageValue, data)
    else if (kind === "subagent_update") this.applySubagents(data)
    this.onEvent(event)
  }
  private applySubagents(data: Record<string, unknown>): void {
    if (typeof data.activeSubagents === "number" && Number.isFinite(data.activeSubagents)) {
      this.activeSubagentsValue = Math.max(0, Math.trunc(data.activeSubagents))
      return
    }
    if (typeof data.delta === "number" && Number.isFinite(data.delta)) {
      this.activeSubagentsValue = Math.max(0, this.activeSubagentsValue + Math.trunc(data.delta))
    }
  }
  private budgetError(): string | undefined {
    const limits = this.spec.limits
    if (limits === undefined) return undefined
    const maxTokens = limits.maxTokens
    if (maxTokens !== undefined && maxTokens > 0) {
      const used = this.usageValue.promptTokens + this.usageValue.completionTokens
      if (used >= maxTokens) return `token budget ${maxTokens} exceeded (${used})`
    }
    const maxSteps = limits.maxSteps
    if (maxSteps !== undefined && maxSteps > 0 && this.usageValue.steps >= maxSteps) {
      return `step budget ${maxSteps} exceeded (${this.usageValue.steps})`
    }
    return undefined
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.idleHibernateMs === undefined) return
    if (this.statusValue !== "idle" || this.pending.length > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.statusValue !== "idle" || this.pending.length > 0) return
      void this.hibernate()
    }, this.idleHibernateMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }
}
