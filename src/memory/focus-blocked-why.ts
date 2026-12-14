import { mergeFocusField } from "../kernel/focus/state.ts"
import type { BlockedRef, FocusState } from "../kernel/focus/types.ts"
import { readJobRef } from "./focus-job-ref.ts"
import { refSource, type RefContext, type RefSource } from "./focus-read.ts"
import { resolveRef } from "./focus-resolve.ts"
import type { MemoryDb } from "./store-focus.ts"

const BLOCKED_WHY_TAIL = "等你确认"

const BLOCKED_WHY_NO_DEPS = "blocked 但没记依赖，等你确认"

const BLOCKED_REF_UNKNOWN = "状态未知"

const BLOCKED_REF_MISSING = "丢失"

function blockedRefLabel(ref: BlockedRef): string {
  if (ref.kind === "user") return `等你回答：${ref.note}`
  if (ref.kind === "signal") return `signal ${ref.name}`
  if (ref.kind === "condition") return `condition ${ref.check} ${ref.target}`
  return `${ref.kind} ${ref.id}`
}

export function blockedWhyNote(source: RefSource, refs: BlockedRef[], now: number = Date.now()): string {
  if (refs.length === 0) return BLOCKED_WHY_NO_DEPS
  const { db, agentHome } = refSource(source)
  const parts = refs.map((ref) => `${blockedRefLabel(ref)} ${blockedRefReading(db, agentHome, ref, now)}`)
  return `依赖 ${parts.join("、")}，${BLOCKED_WHY_TAIL}`
}

export function blockedRefReading(
  db: MemoryDb,
  agentHome: string | undefined,
  ref: BlockedRef,
  now: number,
): string {
  if (ref.kind === "job") {
    if (agentHome === undefined) return BLOCKED_REF_UNKNOWN
    const reading = readJobRef(agentHome, ref.id)
    return reading.outcome === "missing" ? BLOCKED_REF_MISSING : reading.detail
  }
  const detail = resolveRef(db, ref, now).detail
  return detail === "missing" ? BLOCKED_REF_MISSING : detail
}

export function blockedTicketWhy(input: {
  db: MemoryDb
  agentHome: string | undefined
  state: FocusState
  refs: BlockedRef[]
  why: string | undefined
  existingWhy: string | undefined
  now: Date
}): string | null {
  const merged = mergeFocusField(input.why, input.existingWhy)
  if (input.state !== "blocked" || merged !== null) return merged
  const source: RefContext =
    input.agentHome === undefined ? { db: input.db } : { db: input.db, agentHome: input.agentHome }
  return blockedWhyNote(source, input.refs, input.now.getTime())
}

