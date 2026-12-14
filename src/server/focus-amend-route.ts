import type { DatabaseSync } from "node:sqlite"
import { listJobRecords } from "../jobs/records.ts"
import { amendFocus } from "../memory/focus-amend.ts"
import type { FocusAmendOutcome } from "../memory/focus-amend.ts"
import type { FocusRevision } from "../memory/focus-ledger.ts"
import { HttpError } from "./http.ts"
import type { AppContext } from "./route-shared.ts"
import { notifyFocusMutation } from "./scheduler-hook.ts"

export interface FocusAmendBody {
  text: unknown
  mode: unknown
}

export function focusRevisionView(revision: FocusRevision): Record<string, unknown> {
  return {
    id: revision.id,
    seq: revision.seq ?? null,
    kind: revision.kind,
    text: revision.text,
    status: revision.status,
    deliveredJobId: revision.deliveredJobId ?? null,
    createdAt: revision.createdAt,
    consumedAt: revision.consumedAt ?? null,
  }
}

export async function handleFocusAmend(
  db: DatabaseSync,
  ctx: AppContext,
  focusId: string,
  body: FocusAmendBody,
): Promise<Record<string, unknown>> {
  const text = typeof body.text === "string" ? body.text.trim() : ""
  if (text === "") throw new HttpError(400, "text must be a non-empty string")
  const outcome = await amendFocus(amendOptions(db, ctx, focusId), {
    focusId,
    text,
    mode: body.mode,
  })
  assertAmended(outcome)
  notifyFocusMutation(ctx, outcome.focusId)
  ctx.eventBus?.publish("focus.update", {
    id: outcome.focusId,
    state: outcome.state ?? null,
    revision: outcome.revision?.id ?? null,
  })
  return {
    ok: true,
    focusId: outcome.focusId,
    revision: outcome.revision === undefined ? null : focusRevisionView(outcome.revision),
    steered: outcome.steered === true,
    jobId: outcome.jobId ?? null,
    state: outcome.state ?? null,
    voidedQuestions: outcome.voidedQuestions ?? [],
  }
}

function assertAmended(outcome: FocusAmendOutcome): void {
  if (outcome.failure === undefined) return
  if (outcome.failure === "not-found") throw new HttpError(404, outcome.message)
  if (outcome.failure === "settled") throw new HttpError(409, outcome.message)
  if (outcome.failure === "unavailable") throw new HttpError(503, outcome.message)
  throw new HttpError(400, outcome.message)
}

function amendOptions(db: DatabaseSync, ctx: AppContext, focusId: string): Parameters<typeof amendFocus>[0] {
  return {
    db,
    worker: ctx.jobs,
    runningJobIds: (focusId) =>
      listJobRecords(db, { state: "running", focusId }).map((record) => record.id),
    onFocusChange: () => notifyFocusMutation(ctx, focusId),
  }
}
