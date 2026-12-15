import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import type { FocusActorEventKind, FocusActorStatus } from "../ports/focus-actor.ts"

export interface StallWatchFocus {
  id: string
  actorState: ActorFocusState
  actorStatus: FocusActorStatus
  steps?: number
  activeSubagents?: number
  activeTools?: number
  lastEventAt?: string | number
}

export interface SweepStalledInput<F extends StallWatchFocus = StallWatchFocus> {
  focuses: readonly F[]
  stallMs: number
  now: number
  lastActivityAt?: (focusId: string) => string | number | undefined
  alreadyNotified: (focusId: string) => boolean
  markNotified: (focusId: string) => void
  clearNotified: (focusId: string) => void
  onStalled: (focus: F, silentMs: number, steps: number | undefined) => void
}

export function stallWatchFocusOf(view: {
  id: string
  actorState: ActorFocusState
  actorStatus: FocusActorStatus
  usage?: { steps?: number }
  activeSubagents?: readonly string[]
}): StallWatchFocus {
  return {
    id: view.id,
    actorState: view.actorState,
    actorStatus: view.actorStatus,
    steps: view.usage?.steps,
    activeSubagents: view.activeSubagents?.length ?? 0,
  }
}

function timestampOf(value: string | number | undefined): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export function sweepStalledFocusActors<F extends StallWatchFocus>(input: SweepStalledInput<F>): void {
  const enabled = input.stallMs > 0
  for (const focus of input.focuses) {
    const id = focus.id
    const running = focus.actorState === "active" && focus.actorStatus === "running"
    if (!enabled || !running) {
      if (input.alreadyNotified(id)) input.clearNotified(id)
      continue
    }
    if ((focus.activeSubagents ?? 0) > 0) continue
    if ((focus.activeTools ?? 0) > 0) continue
    const last = timestampOf(input.lastActivityAt?.(id) ?? focus.lastEventAt)
    if (last === undefined) continue
    const silentMs = input.now - last
    if (silentMs > input.stallMs) {
      if (input.alreadyNotified(id)) continue
      input.markNotified(id)
      input.onStalled(focus, silentMs, focus.steps)
      continue
    }
    if (input.alreadyNotified(id)) input.clearNotified(id)
  }
}

export function stalledNoticeText(focusId: string, silentMs: number, stallMs: number, steps?: number): string {
  const minutes = Math.max(1, Math.round(silentMs / 60_000))
  const threshold = Math.max(1, Math.round(stallMs / 60_000))
  const progress = steps === undefined ? "无任何新进展" : `无任何新进展（step 停在 ${steps}）`
  return `focus ${focusId} 已 ${minutes} 分钟${progress}：没有新消息、没有新步骤、没有在跑的工具或子任务（stall 阈值 ${threshold} 分钟），可能卡住，请介入排查`
}

interface StallWatchState {
  lastActivityAt?: number
  lastSteps?: number
  pendingTools: number
  notified: boolean
}

export class FocusStallTracker {
  private readonly states = new Map<string, StallWatchState>()

  private state(focusId: string): StallWatchState {
    let state = this.states.get(focusId)
    if (state === undefined) {
      state = { pendingTools: 0, notified: false }
      this.states.set(focusId, state)
    }
    return state
  }

  touch(focusId: string, at: number): void {
    const state = this.state(focusId)
    state.lastActivityAt = at
    state.notified = false
  }

  rebind(focusId: string, at: number): void {
    const state = this.state(focusId)
    state.pendingTools = 0
    state.lastActivityAt = at
    state.notified = false
  }

  observeEvent(focusId: string, kind: FocusActorEventKind, at: number): void {
    if (kind === "tool_call") {
      this.toolStart(focusId, at)
      return
    }
    if (kind === "tool_result") {
      this.toolEnd(focusId, at)
      return
    }
    if (kind === "turn_end" || kind === "error") this.clearTools(focusId)
    this.touch(focusId, at)
  }

  toolStart(focusId: string, at: number): void {
    const state = this.state(focusId)
    state.pendingTools += 1
    state.lastActivityAt = at
    state.notified = false
  }

  toolEnd(focusId: string, at: number): void {
    const state = this.state(focusId)
    state.pendingTools = Math.max(0, state.pendingTools - 1)
    state.lastActivityAt = at
    state.notified = false
  }

  clearTools(focusId: string): void {
    const state = this.states.get(focusId)
    if (state !== undefined) state.pendingTools = 0
  }

  pendingTools(focusId: string): number {
    return this.states.get(focusId)?.pendingTools ?? 0
  }

  forget(focusId: string): void {
    this.states.delete(focusId)
  }

  last(focusId: string): number | undefined {
    return this.states.get(focusId)?.lastActivityAt
  }

  observeSteps(focusId: string, steps: number, now: number): void {
    const state = this.state(focusId)
    const previous = state.lastSteps
    state.lastSteps = steps
    if (previous === undefined) return
    if (steps > previous) this.touch(focusId, now)
  }

  sweep(input: {
    focuses: readonly StallWatchFocus[]
    stallMs: number
    now: number
    onStalled: (focus: StallWatchFocus, silentMs: number, steps: number | undefined) => void
  }): void {
    for (const focus of input.focuses) {
      if (focus.steps !== undefined) this.observeSteps(focus.id, focus.steps, input.now)
    }
    sweepStalledFocusActors({
      focuses: input.focuses.map((focus) => ({
        ...focus,
        activeTools: focus.activeTools ?? this.pendingTools(focus.id),
      })),
      stallMs: input.stallMs,
      now: input.now,
      lastActivityAt: (id) => this.last(id),
      alreadyNotified: (id) => this.states.get(id)?.notified === true,
      markNotified: (id) => {
        this.state(id).notified = true
      },
      clearNotified: (id) => {
        const state = this.states.get(id)
        if (state !== undefined) state.notified = false
      },
      onStalled: input.onStalled,
    })
  }
}
