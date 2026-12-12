import { EXITED_WITHOUT_CODE_DETAIL } from "../kernel/focus/ticket.ts"
import type { JobRefReading } from "../kernel/focus/ticket.ts"
import { parseStructuredFocusOutcome } from "../kernel/focus/outcome.ts"
import { deriveState, hasJobOutput, readJobLog, readJobMeta, readJobOutcome } from "../jobs/store.ts"

export function readJobRef(agentHome: string, id: string): JobRefReading {
  const meta = readJobMeta(agentHome, id)
  if (meta === undefined) return { outcome: "missing", detail: "missing", code: null }
  const state = deriveState(meta)
  const exited = typeof meta.exitedAt === "string" && meta.exitedAt !== ""
  if (!exited) {
    if (state === "running") return { outcome: "running", detail: "running", code: null }
    if (state === "queued") return { outcome: "queued", detail: "queued", code: null }
    return { outcome: "lost", detail: state, code: null }
  }
  const code = typeof meta.code === "number" ? meta.code : null
  const signal = typeof meta.signal === "string" && meta.signal !== "" ? meta.signal : undefined
  if (meta.orphaned === true) return { outcome: "orphaned", detail: "orphaned", code }
  if (signal !== undefined) return { outcome: "killed", detail: `signal=${signal}`, code }
  if (code === 0) return { outcome: "succeeded", detail: "exit=0", code }
  if (code !== null) return { outcome: "failed", detail: `exit=${code}`, code }
  if (state === "exited" && hasJobOutput(agentHome, id)) {
    return { outcome: "succeeded", detail: EXITED_WITHOUT_CODE_DETAIL, code }
  }
  return { outcome: "failed", detail: "exit=?", code }
}

export function jobDeclaredDone(agentHome: string, id: string): boolean {
  const record = readJobOutcome(agentHome, id)
  if (record !== undefined) return record.state === "done"
  const declaration = parseStructuredFocusOutcome(readJobLog(agentHome, id, { full: true }).text)
  if (declaration === undefined) return false
  if (declaration.kind === "legacy") return declaration.reading.outcome === "done"
  return declaration.outcome.outcome === "done"
}
