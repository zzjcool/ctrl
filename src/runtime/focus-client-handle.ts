import type {
  FocusActorEvent,
  FocusActorHandle,
  FocusActorMessage,
  FocusActorStatus,
  FocusActorUsage,
  FocusSendAck,
} from "../ports/focus-actor.ts"
import type { FocusActorSnapshot } from "./focus-protocol.ts"

interface RemoteFocusHandleRuntime {
  sendFocus(focusId: string, message: FocusActorMessage): Promise<FocusSendAck>
  abortFocus(focusId: string, reason?: string): Promise<void>
  hibernateFocus(focusId: string): Promise<void>
}

export class RemoteFocusHandle implements FocusActorHandle {
  readonly focusId: string
  private readonly runtime: RemoteFocusHandleRuntime
  private statusValue: FocusActorStatus
  private usageValue: FocusActorUsage
  private activeSubagentsValue: number
  private stepCredited = false
  private lastSeqValue: number
  private readonly listeners = new Set<(event: FocusActorEvent) => void>()
  private backlog: FocusActorEvent[] = []

  constructor(runtime: RemoteFocusHandleRuntime, snapshot: FocusActorSnapshot, events: FocusActorEvent[]) {
    this.runtime = runtime
    this.focusId = snapshot.focusId
    this.statusValue = snapshot.status
    this.usageValue = { ...snapshot.usage }
    this.activeSubagentsValue = snapshot.activeSubagents
    this.lastSeqValue = snapshot.seq
    this.backlog = sortEvents(events)
  }

  get lastSeq(): number {
    return this.lastSeqValue
  }

  async send(message: FocusActorMessage): Promise<FocusSendAck> {
    const beforeSeq = this.lastSeqValue
    const ack = await this.runtime.sendFocus(this.focusId, message)
    if (ack.ok && this.lastSeqValue === beforeSeq) this.statusValue = "running"
    return ack
  }

  async abort(reason?: string): Promise<void> {
    await this.runtime.abortFocus(this.focusId, reason)
  }

  async hibernate(): Promise<void> {
    await this.runtime.hibernateFocus(this.focusId)
  }

  onEvent(listener: (event: FocusActorEvent) => void): () => void {
    const replay = this.backlog
    this.backlog = []
    for (const event of replay) invokeListener(listener, event)
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  status(): FocusActorStatus {
    return this.statusValue
  }

  usage(): FocusActorUsage {
    return { ...this.usageValue }
  }

  applySnapshot(snapshot: FocusActorSnapshot, events: FocusActorEvent[]): void {
    this.statusValue = snapshot.status
    this.usageValue = { ...snapshot.usage }
    this.activeSubagentsValue = snapshot.activeSubagents
    this.lastSeqValue = snapshot.seq
    this.backlog = sortEvents(events)
  }

  resetForNewDaemon(snapshot: FocusActorSnapshot, events: FocusActorEvent[]): void {
    this.applySnapshot(snapshot, events)
  }

  applyEvent(event: FocusActorEvent): void {
    if (event.focusId !== this.focusId) return
    if (event.seq <= this.lastSeqValue) return
    this.lastSeqValue = event.seq
    this.observe(event)
    if (this.listeners.size === 0) {
      this.backlog.push(event)
      return
    }
    for (const listener of [...this.listeners]) invokeListener(listener, event)
  }

  private observe(event: FocusActorEvent): void {
    if (event.kind === "turn_start") {
      this.statusValue = "running"
      this.usageValue.calls += 1
      this.usageValue.steps += 1
      this.stepCredited = true
      return
    }
    if (event.kind === "progress" && event.data.phase === "step_start") {
      if (this.stepCredited) this.stepCredited = false
      else this.usageValue.steps += 1
      return
    }
    if (event.kind === "turn_end") {
      if (event.data.willRetry !== true) this.statusValue = "idle"
      return
    }
    if (event.kind === "hibernated") {
      this.statusValue = "hibernated"
      return
    }
    if (event.kind === "woken" && this.statusValue === "hibernated") {
      this.statusValue = "idle"
      return
    }
    if (event.kind === "subagent_update") {
      applySubagents(this, event.data)
      return
    }
    if (event.kind === "usage") accumulateUsage(this.usageValue, event.data)
  }

  applySubagentCount(value: number): void {
    this.activeSubagentsValue = value
  }

  activeSubagentCount(): number {
    return this.activeSubagentsValue
  }
}

function applySubagents(handle: RemoteFocusHandle, data: Record<string, unknown>): void {
  if (typeof data.activeSubagents === "number" && Number.isFinite(data.activeSubagents)) {
    handle.applySubagentCount(Math.max(0, Math.trunc(data.activeSubagents)))
    return
  }
  if (typeof data.delta === "number" && Number.isFinite(data.delta)) {
    handle.applySubagentCount(Math.max(0, handle.activeSubagentCount() + Math.trunc(data.delta)))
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

export function mergeEvents(first: FocusActorEvent[], second: FocusActorEvent[]): FocusActorEvent[] {
  const bySeq = new Map<number, FocusActorEvent>()
  for (const event of [...first, ...second]) bySeq.set(event.seq, event)
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq)
}

function sortEvents(events: FocusActorEvent[]): FocusActorEvent[] {
  return [...events].sort((left, right) => left.seq - right.seq)
}

function invokeListener(listener: (event: FocusActorEvent) => void, event: FocusActorEvent): void {
  try {
    listener(event)
  } catch {}
}
