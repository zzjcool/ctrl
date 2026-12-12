import type { DatabaseSync } from "node:sqlite"
import {
  listPendingFocusRevisions,
  markFocusRevisionsConsumed,
  requeueSteeredRevisionsForJob,
} from "../memory/focus.ts"
import type { FocusRevision } from "../memory/focus.ts"
import { failingTests, updateProposal } from "../memory/proposals.ts"
import type { Proposal, ProposalTests } from "../memory/proposals.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"
import type { ReviewBlocker } from "./reviewer.ts"

export type RevisionReworker = (input: {
  proposal: Proposal
  blockers: ReviewBlocker[]
  round: number
}) => Promise<{ ok: boolean; reason?: string }>

export interface RevisionGuardWiring {
  db: () => DatabaseSync | undefined
  focusOf: (jobId: string) => string | undefined
  green: (tests: ProposalTests | undefined) => boolean
  verify: (branch: string) => Promise<{ ok: true; tests: ProposalTests; head?: string } | { ok: false; reason: string }>
  rework?: RevisionReworker
  maxRounds: number
  now: () => Date
  warn: (line: string) => void
}

export interface RevisionReworkInput {
  proposal: Proposal
  jobId: string
  branch: string
  tests: ProposalTests
}

export interface RevisionReworkResult {
  proposal: Proposal
  tests: ProposalTests
}

export function pendingRevisions(wiring: RevisionGuardWiring, jobId: string): FocusRevision[] {
  const db = wiring.db()
  if (db === undefined) return []
  const focusId = wiring.focusOf(jobId)
  if (focusId === undefined) return []
  try {
    return listPendingFocusRevisions(db, focusId)
  } catch (error) {
    wiring.warn(`could not read the focus revisions of job ${jobId}: ${errorMessage(error)}`)
    return []
  }
}

export function hasPendingRevisions(wiring: RevisionGuardWiring, jobId: string): boolean {
  return pendingRevisions(wiring, jobId).length > 0
}

export function requeueRevisions(wiring: RevisionGuardWiring, jobId: string): void {
  const db = wiring.db()
  if (db === undefined) return
  const focusId = wiring.focusOf(jobId)
  if (focusId === undefined) return
  try {
    const requeued = requeueSteeredRevisionsForJob(db, focusId, jobId)
    if (requeued > 0) {
      wiring.warn(`job ${jobId} did not finish ${requeued} steered revision(s) of ${focusId}: back to pending`)
    }
  } catch (error) {
    wiring.warn(`could not requeue the focus revisions of job ${jobId}: ${errorMessage(error)}`)
  }
}

export function consumeRevisions(
  wiring: RevisionGuardWiring,
  focusId: string,
  jobId: string,
  revisions: readonly FocusRevision[],
): void {
  const db = wiring.db()
  if (db === undefined) return
  try {
    markFocusRevisionsConsumed(
      db,
      focusId,
      revisions.map((revision) => revision.id),
      jobId,
      wiring.now(),
    )
  } catch (error) {
    wiring.warn(`could not mark the focus revisions of ${focusId} consumed: ${errorMessage(error)}`)
  }
}

export async function reworkRevisions(
  wiring: RevisionGuardWiring,
  input: RevisionReworkInput,
): Promise<RevisionReworkResult | undefined> {
  const db = wiring.db()
  if (db === undefined) return { proposal: input.proposal, tests: input.tests }
  const focusId = wiring.focusOf(input.jobId)
  if (focusId === undefined) return { proposal: input.proposal, tests: input.tests }
  let revisions = pendingRevisions(wiring, input.jobId)
  if (revisions.length === 0) return { proposal: input.proposal, tests: input.tests }
  const rework = wiring.rework
  if (rework === undefined) {
    wiring.warn(
      `proposal ${input.proposal.id} keeps ${revisions.length} unconsumed focus revision(s) and no rework is wired — it stays open`,
    )
    return undefined
  }
  const rounds = wiring.maxRounds > 0 ? wiring.maxRounds : 1
  let proposal = input.proposal
  let tests = input.tests
  for (let round = 1; round <= rounds; round += 1) {
    const blockers: ReviewBlocker[] = revisions.map((revision) => ({
      file: `focus ${focusId}`,
      severity: "P1",
      reason: oneLine(revision.text),
    }))
    wiring.warn(
      `self-edit ${proposal.id}: ${revisions.length} unconsumed revision(s) of ${focusId} — revision rework round ${round}/${rounds}`,
    )
    const reworked = await runRework(wiring, rework, { proposal, blockers, round })
    if (!reworked.ok) return undefined
    const recheck = await wiring.verify(input.branch)
    if (!recheck.ok) {
      wiring.warn(`revision rework round ${round} of ${proposal.id} could not be verified: ${recheck.reason}`)
      return undefined
    }
    if (!wiring.green(recheck.tests)) {
      wiring.warn(
        `revision rework round ${round} of ${proposal.id} did not pass verification: ${failingTests(recheck.tests).join(", ") || "no verification results"}`,
      )
      updateProposal(db, proposal.id, {
        tests: recheck.tests,
        status: "failed",
        reason: "verification_failed",
        endedAt: wiring.now().toISOString(),
        verifiedHeadSha: null,
        error: `revision rework round ${round} did not pass verification`,
      })
      return undefined
    }
    tests = recheck.tests
    const refreshed = updateProposal(db, proposal.id, {
      tests: recheck.tests,
      ...(recheck.head === undefined ? {} : { verifiedHeadSha: recheck.head }),
    })
    if (refreshed !== undefined) proposal = refreshed
    consumeRevisions(wiring, focusId, input.jobId, revisions)
    revisions = pendingRevisions(wiring, input.jobId)
    if (revisions.length === 0) return { proposal, tests }
  }
  wiring.warn(
    `self-edit ${input.proposal.id}: revisions of ${focusId} kept arriving over ${rounds} rework round(s) — auto-apply stays off`,
  )
  return undefined
}

async function runRework(
  wiring: RevisionGuardWiring,
  rework: RevisionReworker,
  input: { proposal: Proposal; blockers: ReviewBlocker[]; round: number },
): Promise<{ ok: boolean }> {
  try {
    return await rework(input)
  } catch (error) {
    wiring.warn(`revision rework round ${input.round} of ${input.proposal.id} failed: ${errorMessage(error)}`)
    return { ok: false }
  }
}
