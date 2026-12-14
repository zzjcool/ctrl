import { FOCUS_ACTOR_PROTOCOL_VERSION, emptyFocusActorUsage } from "./focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorEventKind,
  FocusActorHandle,
  FocusActorMessage,
  FocusActorRuntime,
  FocusActorSpec,
  FocusActorStatus,
  FocusActorSummary,
  FocusActorUsage,
  FocusSendAck,
} from "./focus-actor.ts"

export type FocusActorEmit = (kind: FocusActorEventKind, data?: Record<string, unknown>) => void

export type FocusActorScript = (
  focusId: string,
  message: FocusActorMessage,
  emit: FocusActorEmit,
) => void | Promise<void>

export interface FakeFocusActorOptions {
  script?: FocusActorScript
}

interface FakeActorRecord {
  readonly focusId: string
  readonly spec: FocusActorSpec
  status: FocusActorStatus
  usage: FocusActorUsage
  seq: number
  events: FocusActorEvent[]
  messages: FocusActorMessage[]
  listeners: Set<(event: FocusActorEvent) => void>
  activeSubagents: number
  lastActivityAt: string
  version: number
  queue: FocusActorMessage[]
  handle: FocusActorHandle | undefined
}

export class FakeFocusActorRuntime implements FocusActorRuntime {
  readonly protocolVersion = FOCUS_ACTOR_PROTOCOL_VERSION
  private readonly records = new Map<string, FakeActorRecord>()
  private readonly active = new Map<string, FakeActorRecord>()
  private readonly scripts = new Map<string, FocusActorScript>()
  private defaultScript: FocusActorScript | undefined
  private closed = false

  constructor(options: FakeFocusActorOptions = {}) {
    this.defaultScript = options.script
  }

  setScript(focusId: string, script: FocusActorScript): void {
    this.scripts.set(focusId, script)
  }

  setDefaultScript(script: FocusActorScript | undefined): void {
    this.defaultScript = script
  }

  async open(spec: FocusActorSpec): Promise<FocusActorHandle> {
    if (this.closed) throw new Error("fake focus actor runtime is closed")
    const record = createRecord(spec)
    const handle = this.createHandle(record)
    record.handle = handle
    this.records.set(spec.focusId, record)
    this.active.set(spec.focusId, record)
    return handle
  }

  async attach(focusId: string): Promise<FocusActorHandle | undefined> {
    return this.active.get(focusId)?.handle
  }

  async listActive(): Promise<FocusActorSummary[]> {
    return [...this.active.values()]
      .filter((record) => record.status !== "dead")
      .map((record) => ({
        focusId: record.focusId,
        status: record.status,
        activeSubagents: record.activeSubagents,
        usage: { ...record.usage },
        lastActivityAt: record.lastActivityAt,
      }))
      .sort((left, right) => left.focusId.localeCompare(right.focusId))
  }

  async close(): Promise<void> {
    this.closed = true
    for (const record of this.active.values()) {
      record.version += 1
      record.status = "dead"
      record.queue.length = 0
    }
    this.active.clear()
  }

  messagesOf(focusId: string): FocusActorMessage[] {
    return [...(this.records.get(focusId)?.messages ?? [])]
  }

  eventsOf(focusId: string): FocusActorEvent[] {
    return [...(this.records.get(focusId)?.events ?? [])]
  }

  simulateCrash(focusId: string): boolean {
    const record = this.active.get(focusId)
    if (record === undefined) return false
    record.version += 1
    record.status = "dead"
    record.queue.length = 0
    this.emit(record, "error", { reason: "crash" })
    return true
  }

  simulateRestart(): string[] {
    const restarted: string[] = []
    for (const record of this.active.values()) {
      record.version += 1
      record.status = "dead"
      record.queue.length = 0
      this.emit(record, "error", { reason: "restart" })
      restarted.push(record.focusId)
    }
    this.active.clear()
    return restarted.sort()
  }

  private createHandle(record: FakeActorRecord): FocusActorHandle {
    return {
      focusId: record.focusId,
      send: (message) => this.sendTo(record, message),
      abort: async (reason) => {
        this.abortRecord(record, reason)
      },
      hibernate: async () => {
        this.hibernateRecord(record)
      },
      onEvent: (listener) => {
        record.listeners.add(listener)
        return () => {
          record.listeners.delete(listener)
        }
      },
      status: () => record.status,
      usage: () => ({ ...record.usage }),
    }
  }

  private async sendTo(record: FakeActorRecord, message: FocusActorMessage): Promise<FocusSendAck> {
    record.messages.push(message)
    if (record.status === "dead") return { ok: false, reason: "dead" }
    const budgetError = this.budgetError(record)
    if (budgetError !== undefined) return { ok: false, reason: "budget_exceeded", error: budgetError }
    if (record.status === "hibernated") {
      record.status = "idle"
      this.emit(record, "woken", { reason: "message", messageId: message.id })
      this.beginTurn(record, message)
      return { ok: true, disposition: "woken" }
    }
    if (record.status === "running") return this.sendWhileRunning(record, message)
    this.beginTurn(record, message)
    return { ok: true, disposition: "started" }
  }

  private sendWhileRunning(record: FakeActorRecord, message: FocusActorMessage): FocusSendAck {
    if (message.mode === "redirect") {
      record.version += 1
      record.queue.length = 0
      this.emit(record, "turn_end", { aborted: true, reason: "redirect", messageId: message.id })
      record.status = "idle"
      this.beginTurn(record, message)
      return { ok: true, disposition: "started" }
    }
    if (message.mode === "steer") {
      this.runSteer(record, message)
      return { ok: true, disposition: "steered" }
    }
    record.queue.push(message)
    return { ok: true, disposition: "queued" }
  }

  private beginTurn(record: FakeActorRecord, message: FocusActorMessage): void {
    record.status = "running"
    record.usage.calls += 1
    record.usage.steps += 1
    const version = record.version
    this.emit(record, "turn_start", { messageId: message.id, mode: message.mode })
    void this.runTurn(record, message, version)
  }

  private async runTurn(record: FakeActorRecord, message: FocusActorMessage, version: number): Promise<void> {
    const script = this.scriptFor(record.focusId)
    if (script !== undefined) {
      try {
        await script(record.focusId, message, (kind, data) => this.emit(record, kind, data))
      } catch (error) {
        this.emit(record, "error", { message: errorText(error) })
      }
    }
    if (record.version !== version || record.status !== "running") return
    this.emit(record, "turn_end", { messageId: message.id })
    record.status = "idle"
    this.pumpQueue(record)
  }

  private runSteer(record: FakeActorRecord, message: FocusActorMessage): void {
    const script = this.scriptFor(record.focusId)
    if (script === undefined) {
      this.emit(record, "progress", { messageId: message.id, mode: message.mode, disposition: "steered" })
      return
    }
    try {
      const result = script(record.focusId, message, (kind, data) => this.emit(record, kind, data))
      if (result !== undefined) {
        void Promise.resolve(result).catch((error: unknown) => {
          this.emit(record, "error", { message: errorText(error) })
        })
      }
    } catch (error) {
      this.emit(record, "error", { message: errorText(error) })
    }
  }

  private pumpQueue(record: FakeActorRecord): void {
    if (record.status !== "idle") return
    const next = record.queue.shift()
    if (next === undefined) return
    this.beginTurn(record, next)
  }

  private abortRecord(record: FakeActorRecord, reason?: string): void {
    if (record.status !== "running") return
    record.version += 1
    record.queue.length = 0
    const data: Record<string, unknown> = { aborted: true }
    if (reason !== undefined) data.reason = reason
    this.emit(record, "turn_end", data)
    record.status = "idle"
  }

  private hibernateRecord(record: FakeActorRecord): void {
    if (record.status === "dead" || record.status === "hibernated") return
    if (record.status === "running") {
      record.version += 1
      this.emit(record, "turn_end", { aborted: true, reason: "hibernated" })
    }
    record.queue.length = 0
    record.status = "hibernated"
    this.emit(record, "hibernated", {})
  }

  private scriptFor(focusId: string): FocusActorScript | undefined {
    return this.scripts.get(focusId) ?? this.defaultScript
  }

  private budgetError(record: FakeActorRecord): string | undefined {
    const limits = record.spec.limits
    if (limits === undefined) return undefined
    const maxTokens = limits.maxTokens
    if (maxTokens !== undefined && maxTokens > 0) {
      const used = record.usage.promptTokens + record.usage.completionTokens
      if (used >= maxTokens) return `token budget ${maxTokens} exceeded (${used})`
    }
    const maxSteps = limits.maxSteps
    if (maxSteps !== undefined && maxSteps > 0 && record.usage.steps >= maxSteps) {
      return `step budget ${maxSteps} exceeded (${record.usage.steps})`
    }
    return undefined
  }

  private emit(record: FakeActorRecord, kind: FocusActorEventKind, data: Record<string, unknown> = {}): void {
    record.seq += 1
    const at = new Date().toISOString()
    const event: FocusActorEvent = {
      focusId: record.focusId,
      seq: record.seq,
      kind,
      at,
      data: { ...data },
    }
    record.events.push(event)
    record.lastActivityAt = at
    if (kind === "usage") accumulateUsage(record.usage, data)
    else if (kind === "subagent_update") applySubagents(record, data)
    for (const listener of [...record.listeners]) listener(event)
  }
}

function createRecord(spec: FocusActorSpec): FakeActorRecord {
  return {
    focusId: spec.focusId,
    spec,
    status: "idle",
    usage: emptyFocusActorUsage(),
    seq: 0,
    events: [],
    messages: [],
    listeners: new Set(),
    activeSubagents: 0,
    lastActivityAt: new Date().toISOString(),
    version: 0,
    queue: [],
    handle: undefined,
  }
}

function accumulateUsage(usage: FocusActorUsage, data: Record<string, unknown>): void {
  const nested = data.usage
  const source =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : data
  addTokenCount(usage, "promptTokens", source.promptTokens)
  addTokenCount(usage, "completionTokens", source.completionTokens)
  addTokenCount(usage, "cachedTokens", source.cachedTokens)
}

function addTokenCount(
  usage: FocusActorUsage,
  key: "promptTokens" | "completionTokens" | "cachedTokens",
  value: unknown,
): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return
  usage[key] += value
}

function applySubagents(record: FakeActorRecord, data: Record<string, unknown>): void {
  if (typeof data.activeSubagents === "number" && Number.isFinite(data.activeSubagents)) {
    record.activeSubagents = Math.max(0, Math.trunc(data.activeSubagents))
    return
  }
  if (typeof data.delta === "number" && Number.isFinite(data.delta)) {
    record.activeSubagents = Math.max(0, record.activeSubagents + Math.trunc(data.delta))
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
