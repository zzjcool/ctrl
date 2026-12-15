import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import type { FocusActorStatus } from "../ports/focus-actor.ts"

export interface StallWatchFocus {
  id: string
  actorState: ActorFocusState
  actorStatus: FocusActorStatus
  lastEventAt?: string | number
  updatedAt?: string
}

export interface SweepStalledInput<F extends StallWatchFocus = StallWatchFocus> {
  focuses: readonly F[]
  stallMs: number
  now: number
  lastEventAt?: (focusId: string) => string | number | undefined
  alreadyNotified: (focusId: string) => boolean
  markNotified: (focusId: string) => void
  clearNotified: (focusId: string) => void
  onStalled: (focus: F, silentMs: number) => void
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
    const last = timestampOf(input.lastEventAt?.(id) ?? focus.lastEventAt ?? focus.updatedAt)
    if (last === undefined) continue
    const silentMs = input.now - last
    if (silentMs > input.stallMs) {
      if (input.alreadyNotified(id)) continue
      input.markNotified(id)
      input.onStalled(focus, silentMs)
      continue
    }
    if (input.alreadyNotified(id)) input.clearNotified(id)
  }
}

export function stalledNoticeText(focusId: string, silentMs: number, stallMs: number): string {
  const minutes = Math.max(1, Math.round(silentMs / 60_000))
  const threshold = Math.max(1, Math.round(stallMs / 60_000))
  return `focus ${focusId} 已静默 ${minutes} 分钟（超过 stall 阈值 ${threshold} 分钟），可能卡住，请介入排查`
}

export class FocusStallTracker {
  private readonly lastEventAt = new Map<string, number>()
  private readonly notified = new Set<string>()

  touch(focusId: string, at: number): void {
    this.lastEventAt.set(focusId, at)
    this.notified.delete(focusId)
  }

  forget(focusId: string): void {
    this.lastEventAt.delete(focusId)
    this.notified.delete(focusId)
  }

  last(focusId: string): number | undefined {
    return this.lastEventAt.get(focusId)
  }

  sweep(input: {
    focuses: readonly StallWatchFocus[]
    stallMs: number
    now: number
    onStalled: (focus: StallWatchFocus, silentMs: number) => void
  }): void {
    sweepStalledFocusActors({
      focuses: input.focuses,
      stallMs: input.stallMs,
      now: input.now,
      lastEventAt: (id) => this.lastEventAt.get(id),
      alreadyNotified: (id) => this.notified.has(id),
      markNotified: (id) => {
        this.notified.add(id)
      },
      clearNotified: (id) => {
        this.notified.delete(id)
      },
      onStalled: input.onStalled,
    })
  }
}
