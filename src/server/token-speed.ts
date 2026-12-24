import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmResponse } from "../engine/durable.ts"
import { SPEED_CHARS_PER_TOKEN, SPEED_TICK_MS, SPEED_WINDOW_MS, TokenSpeedWindow, createSpeedMeter } from "../shared/token-speed.ts"
import type { SpeedMeter } from "../shared/token-speed.ts"
import type { EventBus } from "./event-bus.ts"

interface GlobalTokenSpeedOptions {
  bus?: EventBus
  now?: () => number
  windowMs?: number
  tickMs?: number
  remoteStaleMs?: number
}

export class GlobalTokenSpeed {
  private readonly bus: EventBus | undefined

  private readonly now: () => number

  private readonly local: TokenSpeedWindow

  private readonly tickMs: number

  readonly remoteStaleMs: number

  private remoteTps = 0

  private remoteAt = Number.NEGATIVE_INFINITY

  private timer: NodeJS.Timeout | undefined

  private lastTps = 0

  constructor(opts: GlobalTokenSpeedOptions = {}) {
    this.bus = opts.bus
    this.now = opts.now ?? (() => Date.now())
    this.local = new TokenSpeedWindow(opts.windowMs ?? SPEED_WINDOW_MS)
    this.tickMs =
      typeof opts.tickMs === "number" && Number.isFinite(opts.tickMs) && opts.tickMs > 0
        ? Math.floor(opts.tickMs)
        : SPEED_TICK_MS
    this.remoteStaleMs =
      typeof opts.remoteStaleMs === "number" && Number.isFinite(opts.remoteStaleMs) && opts.remoteStaleMs >= 0
        ? opts.remoteStaleMs
        : Math.max(1500, this.tickMs * 3)
  }

  createMeter(): SpeedMeter {
    return createSpeedMeter((tokens) => {
      this.local.add(tokens, this.now())
    }, SPEED_CHARS_PER_TOKEN)
  }

  nowMs(): number {
    return this.now()
  }

  addTokens(tokens: number): void {
    this.addTokensAt(tokens, this.nowMs())
  }

  addTokensAt(tokens: number, at: number): void {
    if (typeof tokens !== "number" || !Number.isFinite(tokens)) return
    this.local.add(tokens, at)
  }

  setRemoteTps(tps: number): void {
    if (typeof tps !== "number" || !Number.isFinite(tps)) return
    this.remoteTps = Math.max(0, tps)
    this.remoteAt = this.now()
  }

  totalRate(at: number = this.now()): number {
    const now = typeof at === "number" && Number.isFinite(at) ? at : this.now()
    const remote = now - this.remoteAt <= this.remoteStaleMs ? this.remoteTps : 0
    return this.local.rate(now) + remote
  }

  currentTps(): number {
    return Math.max(0, Math.round(this.totalRate()))
  }

  tick(): void {
    const tps = this.currentTps()
    if (tps > 0 || this.lastTps > 0) this.bus?.publish("speed.update", { tps })
    this.lastTps = tps
  }

  start(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => this.tick(), this.tickMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }
}

export class FocusSpeedTracker {
  private readonly speed: GlobalTokenSpeed

  private readonly meters = new Map<string, SpeedMeter>()

  private readonly windows = new Map<string, TokenSpeedWindow>()

  private readonly remote = new Map<string, { tps: number; at: number }>()

  constructor(speed: GlobalTokenSpeed) {
    this.speed = speed
  }

  event(event: { focusId?: unknown; kind?: unknown; data?: unknown }): void {
    if (typeof event.focusId !== "string" || event.focusId === "" || typeof event.kind !== "string") return
    if (event.kind === "hibernated") {
      this.meters.delete(event.focusId)
      this.windows.delete(event.focusId)
      this.remote.delete(event.focusId)
      return
    }
    if (event.kind === "turn_start" || event.kind === "turn_end") {
      if (event.kind === "turn_end") this.meters.delete(event.focusId)
      else this.meters.get(event.focusId)?.reset()
      return
    }
    const data =
      typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : {}
    if (event.kind === "text" || event.kind === "thinking" || event.kind === "tool_delta") {
      const delta = data.delta
      if (typeof delta === "string" && delta.length > 0) this.meterFor(event.focusId).delta(delta.length)
      return
    }
    if (event.kind === "usage") {
      if (data.source === "compaction") return
      const completion = data.completionTokens
      if (typeof completion === "number" && Number.isFinite(completion)) this.meterFor(event.focusId).finish(completion)
    }
  }

  setRemoteRate(focusId: string, tps: number): void {
    if (typeof focusId !== "string" || focusId === "") return
    if (typeof tps !== "number" || !Number.isFinite(tps)) return
    const value = Math.max(0, tps)
    if (value === 0) {
      this.remote.delete(focusId)
      return
    }
    this.remote.set(focusId, { tps: value, at: this.speed.nowMs() })
    this.trim()
  }

  clearRemoteRates(): void {
    this.remote.clear()
  }

  rateFor(focusId: string): number {
    const now = this.speed.nowMs()
    let rate = 0
    const window = this.windows.get(focusId)
    if (window !== undefined) rate += Math.max(0, window.rate(now))
    const remote = this.remote.get(focusId)
    if (remote !== undefined) {
      if (now - remote.at <= this.speed.remoteStaleMs) rate += Math.max(0, remote.tps)
      else this.remote.delete(focusId)
    }
    return Math.max(0, rate)
  }

  private meterFor(focusId: string): SpeedMeter {
    const existing = this.meters.get(focusId)
    if (existing !== undefined) return existing
    this.windowFor(focusId)
    const meter = createSpeedMeter((tokens) => this.recordTokens(focusId, tokens), SPEED_CHARS_PER_TOKEN)
    this.meters.set(focusId, meter)
    this.trim()
    return meter
  }

  private windowFor(focusId: string): TokenSpeedWindow {
    const existing = this.windows.get(focusId)
    if (existing !== undefined) return existing
    const window = new TokenSpeedWindow(SPEED_WINDOW_MS)
    this.windows.set(focusId, window)
    this.trim()
    return window
  }

  private recordTokens(focusId: string, tokens: number): void {
    const at = this.speed.nowMs()
    this.speed.addTokensAt(tokens, at)
    const window = this.windows.get(focusId)
    if (window === undefined) return
    window.rate(at)
    window.add(tokens, at)
  }

  private trim(): void {
    while (this.windows.size > 128) {
      const oldest = this.windows.keys().next().value
      if (oldest === undefined) break
      this.windows.delete(oldest)
      this.meters.delete(oldest)
      this.remote.delete(oldest)
    }
    while (this.meters.size > 128) {
      const oldest = this.meters.keys().next().value
      if (oldest === undefined) break
      this.meters.delete(oldest)
      this.windows.delete(oldest)
      this.remote.delete(oldest)
    }
    while (this.remote.size > 128) {
      const oldest = this.remote.keys().next().value
      if (oldest === undefined) break
      this.remote.delete(oldest)
    }
  }
}

export function createSpeedObservedLlm(base: LlmClient, speed: GlobalTokenSpeed): LlmClient {
  const stream = base.completeStream
  if (stream === undefined) return base
  const finish = (meter: SpeedMeter, response: LlmResponse): LlmResponse => {
    const completion = response.usage?.completionTokens
    if (typeof completion === "number" && Number.isFinite(completion)) meter.finish(completion)
    return response
  }
  return {
    model: base.model,
    complete(req: LlmCompleteRequest): Promise<LlmResponse> {
      return base.complete(req)
    },
    completeStream(req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse> {
      const meter = speed.createMeter()
      const toolChars = new Map<number, number>()
      const wrapped: LlmDelta = (text, info) => {
        if (info?.reset === true) {
          toolChars.clear()
          meter.reset()
        } else {
          if (typeof text === "string" && text !== "") meter.delta(text.length)
          if (info?.kind === "tool" && info.tool !== undefined) {
            const index = info.tool.index
            const total = info.tool.chars
            const previous = toolChars.get(index) ?? 0
            if (Number.isFinite(total) && total > previous) {
              toolChars.set(index, total)
              meter.delta(total - previous)
            }
          }
        }
        onDelta(text, info)
      }
      return stream.call(base, req, wrapped).then((response) => finish(meter, response))
    }
  }
}
