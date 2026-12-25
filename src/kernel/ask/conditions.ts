import { isConditionCheck } from "../focus/types.ts"
import type { ConditionCheck } from "../focus/types.ts"

export { CONDITION_CHECKS } from "../focus/types.ts"
export type { ConditionCheck } from "../focus/types.ts"

export interface ConditionRef {
  kind: "condition"
  check: ConditionCheck
  target: string
  expect?: string
}

export const FOCUS_CONDITIONS_TABLE = "focus_conditions"

export const FOCUS_CONDITIONS_DDL = `
CREATE TABLE IF NOT EXISTS focus_conditions (
  condition_key TEXT PRIMARY KEY,
  check_kind TEXT NOT NULL,
  target TEXT NOT NULL,
  expect TEXT,
  met INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  checked_at TEXT
);
`

export const CONDITION_UNCHECKED = "unchecked"

export const CONDITION_MAX_TARGET_CHARS = 500

export interface ConditionState {
  key: string
  check: ConditionCheck
  target: string
  expect?: string
  met: boolean
  detail: string
  checkedAt: string
}

export interface ConditionOutcome {
  met: boolean
  detail: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export { isConditionCheck }

export function conditionKey(input: { check: ConditionCheck; target: string; expect?: string }): string {
  return `${input.check}|${input.target}|${input.expect ?? ""}`
}

export function isConditionRef(value: unknown): value is ConditionRef {
  if (!isRecord(value)) return false
  if (value.kind !== "condition") return false
  return isConditionCheck(value.check) && typeof value.target === "string" && value.target.trim() !== ""
}

export function conditionFromRow(raw: unknown): ConditionState {
  const row = isRecord(raw) ? raw : {}
  const check = isConditionCheck(row.check_kind) ? row.check_kind : "signal"
  const expect = typeof row.expect === "string" && row.expect !== "" ? row.expect : undefined
  return {
    key: typeof row.condition_key === "string" ? row.condition_key : "",
    check,
    target: typeof row.target === "string" ? row.target : "",
    ...(expect === undefined ? {} : { expect }),
    met: Number(row.met ?? 0) === 1,
    detail: typeof row.detail === "string" ? row.detail : CONDITION_UNCHECKED,
    checkedAt: typeof row.checked_at === "string" ? row.checked_at : "",
  }
}

function parseConditionRefs(raw: unknown): ConditionRef[] {
  if (typeof raw !== "string") return []
  const text = raw.trim()
  if (text === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: ConditionRef[] = []
  for (const entry of parsed) {
    if (!isConditionRef(entry)) continue
    const target = entry.target.trim()
    if (target === "" || target.length > CONDITION_MAX_TARGET_CHARS) continue
    const expect = typeof entry.expect === "string" ? entry.expect.trim() : ""
    out.push({ kind: "condition", check: entry.check, target, ...(expect === "" ? {} : { expect }) })
  }
  return out
}

export function conditionRefsIn(raws: readonly unknown[]): ConditionRef[] {
  const out: ConditionRef[] = []
  const seen = new Set<string>()
  for (const raw of raws) {
    const row = isRecord(raw) ? raw : {}
    for (const ref of parseConditionRefs(row.blocked_by)) {
      const key = conditionKey(ref)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(ref)
    }
  }
  return out.sort((left, right) => conditionKey(left).localeCompare(conditionKey(right)))
}

export function conditionState(ref: ConditionRef, outcome: ConditionOutcome, now: Date): ConditionState {
  return {
    key: conditionKey(ref),
    check: ref.check,
    target: ref.target,
    ...(ref.expect === undefined ? {} : { expect: ref.expect }),
    met: outcome.met,
    detail: outcome.detail,
    checkedAt: now.toISOString(),
  }
}
