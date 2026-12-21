import type { MemoryDb } from "../memory/store-sqlite.ts"
import { appendFocusMessage } from "../memory/focus-actor-ledger.ts"
import { isTransientPromptError } from "../shared/focus-prompt-error.ts"
import {
  focusErrorDiagnosticFromEvent,
  focusErrorEvidence,
  focusErrorNoticeSummary,
  recordFocusActorError,
} from "./service-helpers.ts"
import type { FocusNoticeKind } from "./service-helpers.ts"

export interface FocusErrorNoticeSink {
  (kind: FocusNoticeKind, focusId: string, text: string, questionId?: string, evidence?: string[]): void
}

export function handleFocusActorErrorEvent(input: {
  db: MemoryDb
  focusId: string
  data: Record<string, unknown>
  now: string
  notice: FocusErrorNoticeSink
}): void {
  const { db, focusId, data, now, notice } = input
  const diagnostic = focusErrorDiagnosticFromEvent(data)
  if (diagnostic.retryable === true || isTransientPromptError(diagnostic.message)) {
    process.stderr.write(`ctrl: focus ${focusId} transient delivery conflict ignored: ${diagnostic.message}\n`)
    appendFocusMessage(db, {
      focusId,
      sender: "system",
      mode: "normal",
      text: `投递瞬时冲突（已排队处理，不计为失败）：${diagnostic.message}`,
      meta: { deliveryConflict: diagnostic },
      now,
    })
    return
  }
  const recorded = recordFocusActorError(db, focusId, data, now)
  notice("error", focusId, focusErrorNoticeSummary(focusId, recorded), undefined, focusErrorEvidence(recorded))
}
