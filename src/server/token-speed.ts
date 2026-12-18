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

  private readonly remoteStaleMs: number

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

  addTokens(tokens: number): void {
    if (typeof tokens !== "number" || !Number.isFinite(tokens)) return
    this.local.add(tokens, this.now())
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
      const wrapped: LlmDelta = (text, info) => {
        if (info?.reset === true) meter.reset()
        else if (typeof text === "string" && text !== "") meter.delta(text.length)
        onDelta(text, info)
      }
      return stream.call(base, req, wrapped).then((response) => finish(meter, response))
    },
  }
}
