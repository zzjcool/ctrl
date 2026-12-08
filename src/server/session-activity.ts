import { openSession } from "../engine/log.ts"
import { LOG_ID } from "./agents.ts"

export function lastActivityMs(agentHome: string): number | undefined {
  try {
    const meta = openSession(LOG_ID, { home: agentHome }).meta()
    if (meta.eventCount === 0) return undefined
    const at = Date.parse(meta.updatedAt)
    return Number.isFinite(at) ? at : undefined
  } catch {
    return undefined
  }
}
