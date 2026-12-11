export const COMPACTION_RESERVE_TOKENS = 600_000

export const SDK_MAX_TOKENS = 8_192

export const REPLAY_TOOL_CHARS = 2_000

export const DEFAULT_DREAM_REASONING_EFFORT = "off"

export const DREAM_IDLE_MS = 10 * 60_000

export const DREAM_TICK_MS = 60_000

export const DEFAULT_HEARTBEAT_IDLE_MINUTES = 60

export const DEFAULT_HEARTBEAT_TOKEN_BUDGET = 2_500_000

export const DEFAULT_HEARTBEAT_MAX_PER_DAY = 4

export const DEFAULT_HEARTBEAT_TICK_MS = 60_000

export const DEFAULT_HEARTBEAT_SAFETY_MS = 5 * 60_000

export const DEFAULT_SCHEDULER_DEBOUNCE_MS = 2_000

export const DEFAULT_SCHEDULER_COOLDOWN_MS = 60_000

export const DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY = 3

export const DEFAULT_SCHEDULER_TICK_MS = 300_000

export const DEFAULT_SCHEDULER_TOKEN_BUDGET = 1_000_000

export const DEFAULT_FOCUS_RESUME_MINUTES = 30

export const DEFAULT_DURABLE_RESUME_TIMEOUT_MS = 120_000

export const MAX_SEARCH_QUERIES = 4

export const MAX_SEARCH_CHARS = 2_000

export const MAX_PENDING_ATTEMPTS = 3

export const PENDING_RETRY_MS = 30_000

export const WAKE_TAIL_LINES = 15

export const ENGINES = ["sdk", "durable"] as const

export type EngineKind = (typeof ENGINES)[number]

export const DEFAULT_ENGINE: EngineKind = "durable"

export function isEngine(value: unknown): value is EngineKind {
  return typeof value === "string" && (ENGINES as readonly string[]).includes(value)
}
