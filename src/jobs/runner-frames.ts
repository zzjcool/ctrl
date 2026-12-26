import type { SettledFrame, SettledOutcome } from "../ports/worker.ts"
import type { JobUsage } from "./store.ts"

export function settledPatch(
  frame: SettledFrame,
  usage: JobUsage | undefined,
): {
  settledAt: string
  settleOutcome: SettledOutcome
  code: number | null
  signal: string | null
  usage?: JobUsage
} {
  const settledAt = typeof frame.at === "string" && frame.at !== "" ? frame.at : new Date().toISOString()
  const exit = settledExit(frame)
  return {
    settledAt,
    settleOutcome: frame.outcome,
    code: exit.code,
    signal: exit.signal,
    ...(usage === undefined ? {} : { usage }),
  }
}

export function settledExit(frame: SettledFrame): { code: number | null; signal: string | null } {
  if (frame.outcome === "exited" || frame.outcome === "failed") return { code: frame.code, signal: null }
  return { code: frame.code, signal: frame.reason ?? "SIGTERM" }
}

export function failureFrame(jobId: string, reason: string): SettledFrame {
  return {
    v: 1,
    type: "settled",
    jobId,
    outcome: "failed",
    code: null,
    reason,
    at: new Date().toISOString(),
  }
}
