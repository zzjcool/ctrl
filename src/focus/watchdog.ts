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

interface SweepStalledInput<F extends StallWatchFocus = StallWatchFocus> {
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

export interface StallLastToolInfo {
  toolName: string
  summary: string
  durationMs: number
  running: boolean
}

interface ToolRecord {
  toolName: string
  summary: string
  startedAt: number
  endedAt?: number
}

const TOOL_SUMMARY_LIMIT = 160

function argsRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function rawToolArgs(args: unknown): string {
  if (typeof args === "string") return args
  const record = argsRecord(args)
  if (record === undefined) return args === undefined || args === null ? "" : String(args)
  for (const key of ["command", "cmd", "query", "path", "filePath", "file_path", "pattern", "url", "text", "prompt"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") return value
  }
  try {
    return JSON.stringify(record) ?? ""
  } catch {
    return ""
  }
}

function scrubSensitive(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
    .replace(
      /(\b[A-Za-z0-9_]*(?:authorization|password|passwd|token|secret|api[_-]?key|access[_-]?key)\b)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`&;]+)/gi,
      (_match: string, key: string, sep: string) => `${key}${sep}***`,
    )
}

function toolArgsSummary(args: unknown): string {
  const scrubbed = scrubSensitive(rawToolArgs(args)).replace(/\s+/g, " ").trim()
  if (scrubbed.length <= TOOL_SUMMARY_LIMIT) return scrubbed
  return `${scrubbed.slice(0, TOOL_SUMMARY_LIMIT)}…（截断）`
}

function toolNameOf(data: Record<string, unknown> | undefined, fallback?: string): string | undefined {
  const value = data?.toolName
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback
}

export function stalledNoticeText(
  focusId: string,
  silentMs: number,
  stallMs: number,
  steps?: number,
  lastTool?: StallLastToolInfo,
): string {
  const minutes = Math.max(1, Math.round(silentMs / 60_000))
  const threshold = Math.max(1, Math.round(stallMs / 60_000))
  const progress = steps === undefined ? "无任何新进展" : `无任何新进展（step 停在 ${steps}）`
  const base = `focus ${focusId} 已 ${minutes} 分钟${progress}：没有新消息、没有新步骤、没有在跑的工具或子任务（stall 阈值 ${threshold} 分钟），可能卡住，请介入排查`
  const tool = lastTool === undefined
    ? ""
    : `；最后工具：${lastTool.toolName}（运行 ${Math.max(1, Math.round(lastTool.durationMs / 60_000))} 分钟）${lastTool.summary === "" ? "" : `：${lastTool.summary}`}`
  return `${base}${tool}；催办/steer 在工具返回前不会被消费；可用 focus_message(mode=redirect) 中断或 focus_drop 停止`
}

interface StallWatchState {
  lastActivityAt?: number
  lastSteps?: number
  pendingTools: number
  lastTool?: ToolRecord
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
    delete state.lastTool
    state.lastActivityAt = at
    state.notified = false
  }

  observeEvent(focusId: string, kind: FocusActorEventKind, at: number, data?: Record<string, unknown>): void {
    if (kind === "tool_call") {
      this.recordTool(focusId, at, toolNameOf(data, "tool") ?? "tool", data?.args)
      return
    }
    if (kind === "tool_result") {
      this.toolEnd(focusId, at, toolNameOf(data))
      return
    }
    if (kind === "turn_end" || kind === "error") this.clearTools(focusId, at)
    this.touch(focusId, at)
  }

  recordTool(focusId: string, at: number, toolName: string, args?: unknown): void {
    const state = this.state(focusId)
    state.pendingTools += 1
    state.lastTool = {
      toolName,
      summary: toolArgsSummary(args),
      startedAt: at,
    }
    state.lastActivityAt = at
    state.notified = false
  }

  toolStart(focusId: string, at: number, toolName?: string, args?: unknown): void {
    if (toolName !== undefined) {
      this.recordTool(focusId, at, toolName, args)
      return
    }
    const state = this.state(focusId)
    state.pendingTools += 1
    state.lastActivityAt = at
    state.notified = false
  }

  toolEnd(focusId: string, at: number, toolName?: string): void {
    const state = this.state(focusId)
    state.pendingTools = Math.max(0, state.pendingTools - 1)
    if (state.lastTool !== undefined) {
      state.lastTool = {
        ...state.lastTool,
        ...(toolName === undefined ? {} : { toolName }),
        endedAt: at,
      }
    }
    state.lastActivityAt = at
    state.notified = false
  }

  clearTools(focusId: string, at?: number): void {
    const state = this.states.get(focusId)
    if (state === undefined) return
    state.pendingTools = 0
    if (state.lastTool !== undefined && state.lastTool.endedAt === undefined && at !== undefined) {
      state.lastTool = { ...state.lastTool, endedAt: at }
    }
  }

  pendingTools(focusId: string): number {
    return this.states.get(focusId)?.pendingTools ?? 0
  }

  lastTool(focusId: string, now?: number): StallLastToolInfo | undefined {
    const tool = this.states.get(focusId)?.lastTool
    if (tool === undefined) return undefined
    const end = tool.endedAt ?? now ?? tool.startedAt
    return {
      toolName: tool.toolName,
      summary: tool.summary,
      durationMs: Math.max(0, end - tool.startedAt),
      running: tool.endedAt === undefined,
    }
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
