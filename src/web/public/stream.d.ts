export const STREAM_URL: string

export const STREAM_RETRY_BASE_MS: number

export const STREAM_RETRY_MAX_MS: number

export const STREAM_TOPICS: string[]

interface StreamFrame {
  topic: string
  data: unknown
  at: number
}

interface StreamTimers {
  setTimeout: (run: () => void, ms: number) => number
  clearTimeout: (id: number) => void
}

interface StreamClientOptions {
  url?: string
  create?: (url: string) => EventSource
  onFrame?: (frame: StreamFrame) => void
  onState?: (live: boolean) => void
  timers?: StreamTimers
  topics?: string[]
}

export function retryDelay(attempt: number, base?: number, max?: number): number

export function parseFrameData(raw: string): unknown

export function streamLive(): boolean

export function startStream(): StreamClient | null

export function stopStream(): void

export function wireStream(deps: Record<string, unknown>): void

export class StreamClient {
  constructor(options?: StreamClientOptions)

  live(): boolean

  open(): this

  close(): void

  suspend(): void

  resume(): void
}
