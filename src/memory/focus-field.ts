import type { FocusCheck } from "../kernel/focus/checks.ts"
import { normalizeFocusChecks } from "../kernel/focus/checks.ts"
import { normalizeEvidence } from "../kernel/focus/evidence.ts"
import { FOCUS_REQUIREMENTS } from "../kernel/focus/state.ts"
import type { FocusRequiredField } from "../kernel/focus/state.ts"
import { cleanFocusField, isFocusDispatchKind, isFocusKind } from "../kernel/focus/state.ts"
import type { FocusEvidence, FocusItem } from "../kernel/focus/types.ts"

const REQUIRED_ACCEPT = "accept"
export interface FocusFieldInput {
  evidence?: FocusEvidence[]
  accept?: string
  checks?: FocusCheck[]
  why?: string
  reason?: string
  dispatchKind?: string
  kind?: string
  schedule?: string
  clearSchedule?: boolean
}

export function mergeFocusChecks(
  incoming: FocusCheck[] | undefined,
  existing: FocusCheck[] | undefined,
): FocusCheck[] | undefined {
  if (incoming === undefined) return existing
  return incoming.length === 0 ? undefined : incoming
}

export function hasFocusField(input: FocusFieldInput, existing: FocusItem | undefined, field: FocusRequiredField): boolean {
  if (field === "evidence") {
    if (input.evidence !== undefined) return normalizeEvidence(input.evidence).length > 0
    return (existing?.evidence?.length ?? 0) > 0
  }
  if (field === REQUIRED_ACCEPT) {
    if ((normalizeFocusChecks(input.checks)?.length ?? 0) > 0) return true
    if ((existing?.checks?.length ?? 0) > 0) return true
  }
  if (cleanFocusField(input[field]) !== undefined) return true
  return cleanFocusField(existing?.[field]) !== undefined
}

export function inputDispatchKind(input: FocusFieldInput): string | null {
  return isFocusDispatchKind(input.dispatchKind) ? input.dispatchKind : null
}

export function inputKind(input: FocusFieldInput): string | null {
  return isFocusKind(input.kind) ? input.kind : null
}

export function scheduleValue(input: FocusFieldInput): string | null {
  if (input.clearSchedule === true) return ""
  return cleanFocusField(input.schedule) ?? null
}

export function scheduleText(value: unknown, clear: boolean): string | null {
  if (clear) return null
  return cleanFocusField(value) ?? null
}
