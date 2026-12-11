import type { FocusEvidence } from "./types.ts"
import { cleanFocusField } from "./state.ts"

export const EVIDENCE_JOB_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/

export const EVIDENCE_PROPOSAL_ID = /^\d{8}-\d{6}$/

export const FOCUS_EVIDENCE_MAX_CHARS = 40

export function evidenceKey(entry: FocusEvidence): string {
  return typeof entry === "string" ? `text:${entry}` : `${entry.kind}:${entry.id}`
}

function readEvidenceEntry(value: unknown): FocusEvidence | undefined {
  if (typeof value === "string") return cleanFocusField(value)
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (row.kind !== "job" && row.kind !== "proposal") return undefined
  const id = cleanFocusField(row.id)
  return id === undefined ? undefined : { kind: row.kind, id }
}

export function normalizeEvidenceEntry(value: unknown): FocusEvidence | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed === "") return undefined
    if (EVIDENCE_JOB_ID.test(trimmed)) return { kind: "job", id: trimmed }
    if (EVIDENCE_PROPOSAL_ID.test(trimmed)) return { kind: "proposal", id: trimmed }
    return trimmed
  }
  return readEvidenceEntry(value)
}

export function normalizeEvidence(values: readonly unknown[]): FocusEvidence[] {
  const out: FocusEvidence[] = []
  for (const value of values) {
    const entry = normalizeEvidenceEntry(value)
    if (entry === undefined) continue
    if (out.some((seen) => evidenceKey(seen) === evidenceKey(entry))) continue
    out.push(entry)
  }
  return out
}

export function mergeEvidence(
  existing: FocusEvidence[] | undefined,
  incoming: FocusEvidence[],
): FocusEvidence[] {
  const out: FocusEvidence[] = []
  for (const entry of [...(existing ?? []), ...incoming]) {
    if (out.some((seen) => evidenceKey(seen) === evidenceKey(entry))) continue
    out.push(entry)
  }
  return out
}

export function parseEvidenceJson(raw: unknown): FocusEvidence[] {
  if (typeof raw !== "string") return []
  const trimmed = raw.trim()
  if (trimmed === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: FocusEvidence[] = []
  for (const value of parsed) {
    const entry = readEvidenceEntry(value)
    if (entry === undefined) continue
    if (out.some((seen) => evidenceKey(seen) === evidenceKey(entry))) continue
    out.push(entry)
  }
  return out
}
