import {
  evaluateBlocked,
  hasAppliedEvidence,
  isAgentOwnedFocusState,
  isPumpableFocusState,
  isSchedulableFocusState,
  isSettledFocusState,
  isTerminalFocusState,
} from "../focus/rules.ts"
import type { BlockedRef, FocusItem, ResolvedRef, SchedulerReadiness } from "../focus/types.ts"

export function schedulableState(state: FocusItem["state"]): boolean {
  return isSchedulableFocusState(state)
}

export function agentOwnedState(state: FocusItem["state"]): boolean {
  return isAgentOwnedFocusState(state)
}

export function pumpableState(state: FocusItem["state"]): boolean {
  return isPumpableFocusState(state)
}

export function unlockedBy(items: FocusItem[], id: string): FocusItem[] {
  return items.filter(
    (item) =>
      item.id !== id &&
      !isTerminal(item.state) &&
      (item.blockedBy ?? []).some((ref) => ref.kind === "focus" && ref.id === id),
  )
}

export function candidateItems(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  open: (state: FocusItem["state"]) => boolean,
): FocusItem[] {
  const held = goalsHeldByChildren(items)
  return items.filter(
    (item) => open(item.state) && item.kind !== "decision" && !held.has(item.id) && isReady(item, resolve) && !hasAppliedEvidence(item),
  )
}

export function goalsHeldByChildren(items: FocusItem[]): Set<string> {
  const children = new Map<string, FocusItem[]>()
  for (const item of items) {
    const parent = item.parent
    if (parent === undefined) continue
    const bucket = children.get(parent)
    if (bucket === undefined) children.set(parent, [item])
    else bucket.push(item)
  }
  const held = new Set<string>()
  for (const item of items) {
    if (item.kind !== "goal") continue
    const kids = children.get(item.id)
    if (kids === undefined || kids.length === 0) continue
    if (kids.some((kid) => !isSettledFocusState(kid.state))) held.add(item.id)
  }
  return held
}

export function parentOf(items: FocusItem[], item: FocusItem): FocusItem | undefined {
  const parent = item.parent
  if (parent === undefined) return undefined
  return items.find((entry) => entry.id === parent)
}

export function earliestSignalDue(items: FocusItem[], now: number = Date.now()): number | null {
  let due: number | null = null
  for (const item of items) {
    if (isTerminalFocusState(item.state)) continue
    for (const ref of item.blockedBy ?? []) {
      if (ref.kind !== "signal") continue
      const at = Date.parse(ref.until)
      if (!Number.isFinite(at) || at <= now) continue
      if (due === null || at < due) due = at
    }
  }
  return due
}

export function schedulerReadiness(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
): SchedulerReadiness {
  const ready = candidateItems(items, resolve, schedulableState)
  const readyIds = new Set(ready.map((item) => item.id))
  const waiting = items.filter((item) => !isTerminal(item.state) && !readyIds.has(item.id))
  return { ready, waiting }
}

export function pickNext(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  attemptsOf: (id: string) => number,
  maxAttempts: number,
  blocked?: (id: string) => boolean,
): FocusItem | undefined {
  const candidates = rankReady(items, resolve, attemptsOf).filter(
    (candidate) => candidate.attempts < maxAttempts && blocked?.(candidate.item.id) !== true,
  )
  return candidates[0]?.item
}

function rankReady(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  attemptsOf: (id: string) => number,
): Array<{ item: FocusItem; unlocks: number; attempts: number }> {
  return rankCandidates(candidateItems(items, resolve, schedulableState), items, attemptsOf)
}

export function rankCandidates(
  ready: FocusItem[],
  items: FocusItem[],
  attemptsOf: (id: string) => number,
): Array<{ item: FocusItem; unlocks: number; attempts: number }> {
  const candidates = ready.map((item) => ({
    item,
    unlocks: unlockedBy(items, item.id).length,
    attempts: attemptsOf(item.id),
  }))
  candidates.sort((a, b) => {
    if (a.unlocks !== b.unlocks) return b.unlocks - a.unlocks
    const doing = Number(b.item.state === "doing") - Number(a.item.state === "doing")
    if (doing !== 0) return doing
    const updated = a.item.updatedAt.localeCompare(b.item.updatedAt)
    if (updated !== 0) return updated
    return a.item.id.localeCompare(b.item.id)
  })
  return candidates
}

export function schedulerReasons(refs: ResolvedRef[]): string[] {
  if (refs.length === 0) return ["没有依赖"]
  if (refs.some((ref) => !ref.met)) return []
  return [`依赖刚满足：${refs.map(refPhrase).join("，")}`]
}

export function dispatchableToday(
  ready: FocusItem[],
  attemptsOf: (id: string) => number,
  maxAttemptsPerDay: number,
  blocked?: (id: string) => boolean,
): number {
  return ready.filter((item) => attemptsOf(item.id) < maxAttemptsPerDay && blocked?.(item.id) !== true).length
}

function refPhrase(ref: ResolvedRef): string {
  if (ref.kind === "job") return `job ${ref.id} exited`
  if (ref.kind === "proposal") return `proposal ${ref.id} applied`
  if (ref.kind === "focus") return `focus ${ref.id} done`
  if (ref.kind === "signal") return `signal ${ref.id} due`
  return `user ${ref.id}`
}

function isTerminal(state: FocusItem["state"]): boolean {
  return isTerminalFocusState(state)
}

function isReady(item: FocusItem, resolve: (ref: BlockedRef) => ResolvedRef): boolean {
  const refs = (item.blockedBy ?? []).map((ref) => resolve(ref))
  return evaluateBlocked(item, refs).ready
}
