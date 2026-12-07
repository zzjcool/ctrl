import type { CompactionScope } from "./compaction-guards.ts"

export const COMPACTION_FEEDBACK_LIMIT = 10

export interface RejectedCompactionOp {
  op: string
  ids: string[]
  reason: string
}

export interface CompactionRunState {
  runId: string
  batch: string[]
  recallIds: Set<string>
  createdIds: string[]
  opsAccepted: number
  opsRejected: number
  hallucinated: number
  digested: number
  rejected: RejectedCompactionOp[]
  rejectedOmitted: number
}

export function createCompactionRunState(runId: string, batch: string[]): CompactionRunState {
  return {
    runId,
    batch: [...batch],
    recallIds: new Set<string>(),
    createdIds: [],
    opsAccepted: 0,
    opsRejected: 0,
    hallucinated: 0,
    digested: 0,
    rejected: [],
    rejectedOmitted: 0,
  }
}

export function startCompactionRound(state: CompactionRunState): void {
  state.recallIds.clear()
  state.rejected = []
  state.rejectedOmitted = 0
}

export function noteCompactionAccept(state: CompactionRunState, createdId?: string): void {
  state.opsAccepted += 1
  if (createdId !== undefined && createdId !== "" && !state.createdIds.includes(createdId)) {
    state.createdIds.push(createdId)
  }
}

export function noteCompactionReject(
  state: CompactionRunState,
  op: string,
  ids: readonly string[],
  reason: string,
  hallucinated: number = 0,
): void {
  state.opsRejected += 1
  state.hallucinated += Math.max(0, hallucinated)
  if (state.rejected.length >= COMPACTION_FEEDBACK_LIMIT) {
    state.rejectedOmitted += 1
    return
  }
  state.rejected.push({ op, ids: [...ids], reason })
}

export function compactionScopeOf(state: CompactionRunState): CompactionScope {
  return { batch: state.batch, recall: state.recallIds, created: state.createdIds }
}
