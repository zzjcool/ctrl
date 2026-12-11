import { CONDITION_CHECKS } from "./types.ts"
import type { BlockedRef, ConditionCheck, FocusItem } from "./types.ts"
import { cleanFocusField } from "./state.ts"

export const MAX_FOCUS_CYCLE_DEPTH = 64

export type FocusLookup = (id: string) => FocusItem | undefined

export function isConditionCheck(value: unknown): value is ConditionCheck {
  return typeof value === "string" && (CONDITION_CHECKS as readonly string[]).includes(value)
}

export function ticketRefKey(ref: BlockedRef): string {
  if (ref.kind === "user") return `user:${ref.id ?? ref.note}`
  if (ref.kind === "signal") return `signal:${ref.name}`
  if (ref.kind === "condition") return `condition:${ref.check}:${ref.target}:${ref.expect ?? ""}`
  return `${ref.kind}:${ref.id}`
}

export function blockedRefKey(ref: BlockedRef): string {
  if (ref.kind === "user") return `user:${ref.id ?? ref.note}`
  if (ref.kind === "signal") return `signal:${ref.name}:${ref.until}`
  if (ref.kind === "condition") return `condition:${ref.check}:${ref.target}:${ref.expect ?? ""}`
  return `${ref.kind}:${ref.id}`
}

export function mergeTicketRefs(existing: BlockedRef[] | undefined, incoming: BlockedRef[]): BlockedRef[] {
  const out: BlockedRef[] = []
  for (const ref of [...(existing ?? []), ...incoming]) {
    const key = ticketRefKey(ref)
    if (out.some((seen) => ticketRefKey(seen) === key)) continue
    out.push(ref)
  }
  return out
}

function toBlockedRef(value: unknown): BlockedRef | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (row.kind === "focus" || row.kind === "job" || row.kind === "proposal") {
    const id = cleanFocusField(row.id)
    return id === undefined ? undefined : { kind: row.kind, id }
  }
  if (row.kind === "user") {
    const note = cleanFocusField(row.note)
    const id = cleanFocusField(row.id)
    if (note === undefined && id === undefined) return undefined
    return { kind: "user", note: note ?? String(id), ...(id === undefined ? {} : { id }) }
  }
  if (row.kind === "signal") {
    const name = cleanFocusField(row.name)
    const until = cleanFocusField(row.until)
    return name === undefined || until === undefined ? undefined : { kind: "signal", name, until }
  }
  if (row.kind === "condition") {
    if (!isConditionCheck(row.check)) return undefined
    const target = cleanFocusField(row.target)
    if (target === undefined) return undefined
    const expect = cleanFocusField(row.expect)
    return { kind: "condition", id: target, check: row.check, target, ...(expect === undefined ? {} : { expect }) }
  }
  return undefined
}

export function normalizeBlockedRefs(value: unknown): BlockedRef[] {
  if (!Array.isArray(value)) return []
  const out: BlockedRef[] = []
  for (const entry of value) {
    const ref = toBlockedRef(entry)
    if (ref === undefined) continue
    if (out.some((seen) => blockedRefKey(seen) === blockedRefKey(ref))) continue
    out.push(ref)
  }
  return out
}

export function parseBlockedByJson(raw: unknown): BlockedRef[] {
  if (typeof raw !== "string") return []
  const trimmed = raw.trim()
  if (trimmed === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  return normalizeBlockedRefs(parsed)
}

export function focusCycleFrom(lookup: FocusLookup, id: string, refs: readonly BlockedRef[]): string | undefined {
  for (const ref of refs) {
    if (ref.kind !== "focus") continue
    const chain = cycleChain(lookup, id, ref.id, [id])
    if (chain !== undefined) return chain.join(" -> ")
  }
  return undefined
}

function cycleChain(
  lookup: FocusLookup,
  start: string,
  node: string,
  path: string[],
): string[] | undefined {
  if (node === start) return [...path, node]
  if (path.includes(node) || path.length > MAX_FOCUS_CYCLE_DEPTH) return undefined
  const target = lookup(node)
  if (target === undefined) return undefined
  for (const ref of target.blockedBy ?? []) {
    if (ref.kind !== "focus") continue
    const chain = cycleChain(lookup, start, ref.id, [...path, node])
    if (chain !== undefined) return chain
  }
  return undefined
}

export function parentChainFrom(
  lookup: FocusLookup,
  start: string,
  node: string,
  path: string[],
): string[] | undefined {
  if (node === start) return [...path, node]
  if (path.includes(node) || path.length > MAX_FOCUS_CYCLE_DEPTH) return undefined
  const target = lookup(node)
  if (target === undefined) return undefined
  const next = target.parent
  return next === undefined ? undefined : parentChainFrom(lookup, start, next, [...path, node])
}
