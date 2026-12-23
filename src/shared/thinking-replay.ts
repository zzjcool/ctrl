const OFF_VALUES = new Set(["0", "off", "false", "no", "disabled", "disable"])

export const THINKING_REPLAY_ENV = "CTRL_REPLAY_THINKING"

export function thinkingReplayEnabled(value?: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[THINKING_REPLAY_ENV]?.trim().toLowerCase()
  if (raw !== undefined && raw !== "") return !OFF_VALUES.has(raw)
  if (value === false) return false
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase()
    if (OFF_VALUES.has(normalized)) return false
  }
  return true
}

export function hasThinkingText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

export function stripThinkingBlocks<M extends { role?: unknown; content?: unknown }>(messages: readonly M[]): M[] {
  let changed = false
  const stripped = messages.map((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return message
    const content = message.content.filter((block) => {
      return typeof block !== "object" || block === null || (block as { type?: unknown }).type !== "thinking"
    })
    if (content.length === message.content.length) return message
    changed = true
    return { ...message, content }
  })
  return changed ? stripped : [...messages]
}

export interface ThinkingReplayGate {
  allowed(): boolean
  reject(): void
}

export function createThinkingReplayGate(
  setting: boolean | (() => boolean) | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ThinkingReplayGate {
  let rejected = false
  return {
    allowed() {
      if (rejected) return false
      if (typeof setting === "function") return setting()
      if (typeof setting === "boolean") return setting
      return thinkingReplayEnabled(undefined, env)
    },
    reject() {
      rejected = true
    },
  }
}
