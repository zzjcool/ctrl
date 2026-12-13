import {
  CONDITION_UNCHECKED,
  conditionKey,
  readConditionState,
} from "./conditions.ts"
import { getFocus, refSource } from "./focus-read.ts"
import { readJobRef } from "./focus-job-ref.ts"
import { isDependencyMetFocusState } from "../kernel/focus/rules.ts"
import { ANSWERED_DETAIL } from "../kernel/focus/ticket.ts"
import type { BlockedRef, ResolvedRef } from "../kernel/focus/types.ts"
import { getProposal } from "./proposals.ts"
import { questionAnswered } from "./questions.ts"
import { oneLine } from "../shared/strings.ts"
import type { RefSource } from "./focus-read.ts"

export function resolveRef(source: RefSource, ref: BlockedRef, now: number = Date.now()): ResolvedRef {
  const { db, agentHome } = refSource(source)
  if (ref.kind === "focus") {
    const target = getFocus(db, ref.id)
    if (target === undefined) return { kind: ref.kind, id: ref.id, met: false, detail: "missing" }
    return {
      kind: ref.kind,
      id: ref.id,
      met: isDependencyMetFocusState(target.state),
      detail: `state=${target.state}`,
    }
  }
  if (ref.kind === "job") {
    if (agentHome === undefined) return { kind: ref.kind, id: ref.id, met: false, detail: "missing" }
    const reading = readJobRef(agentHome, ref.id)
    return {
      kind: ref.kind,
      id: ref.id,
      met: reading.outcome === "succeeded",
      detail: reading.detail,
    }
  }
  if (ref.kind === "proposal") {
    const proposal = getProposal(db, ref.id)
    if (proposal === undefined) return { kind: ref.kind, id: ref.id, met: false, detail: "missing" }
    const met = proposal.status === "applied" || proposal.status === "discarded"
    return { kind: ref.kind, id: ref.id, met, detail: `status=${proposal.status}` }
  }
  if (ref.kind === "user") {
    if (ref.id === undefined) return { kind: ref.kind, id: ref.note, met: false, detail: ref.note }
    const answered = questionAnswered(db, ref.id)
    return { kind: ref.kind, id: ref.id, met: answered, detail: answered ? ANSWERED_DETAIL : ref.note }
  }
  if (ref.kind === "condition") {
    const cached = readConditionState(db, conditionKey(ref))
    return {
      kind: ref.kind,
      id: ref.target,
      met: cached?.met === true,
      detail: cached?.detail ?? CONDITION_UNCHECKED,
    }
  }
  const at = Date.parse(ref.until)
  if (!Number.isFinite(at)) return { kind: ref.kind, id: ref.name, met: false, detail: "invalid-until" }
  if (now >= at) return { kind: ref.kind, id: ref.name, met: true, detail: "due" }
  return { kind: ref.kind, id: ref.name, met: false, detail: `in ${at - now}ms` }
}

export function unmetRefsText(source: RefSource, refs: readonly BlockedRef[], now: number = Date.now()): string {
  return refs
    .map((ref) => resolveRef(source, ref, now))
    .filter((resolved) => !resolved.met)
    .map((resolved) => `${resolved.kind}:${resolved.id}（${oneLine(resolved.detail)}）`)
    .join("；")
}

