import { deriveState, hasJobOutput, readJobMeta, readJobOutcome } from "../jobs/store.ts"

export type JobRefOutcome = "running" | "queued" | "lost" | "succeeded" | "failed" | "killed" | "orphaned" | "missing"

export interface JobRefReading {
  outcome: JobRefOutcome
  detail: string
  code: number | null
}

const EXITED_WITHOUT_CODE_DETAIL = "exited（无 exit code，有产出）"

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
  return record !== undefined && record.state === "done"
}
