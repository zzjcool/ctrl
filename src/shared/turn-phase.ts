export const TURN_PHASES = [
  "waiting",
  "thinking",
  "writing",
  "tool",
  "compacting",
  "retrying",
  "done",
] as const

export type TurnPhase = (typeof TURN_PHASES)[number]

export function isTurnPhase(value: unknown): value is TurnPhase {
  return typeof value === "string" && (TURN_PHASES as readonly string[]).includes(value)
}
