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
import { hasHumanReviewEvidence } from "../focus/checks.ts"

export function schedulableState(state: FocusItem["state"]): boolean {
  return isSchedulableFocusState(state)
}

export function agentOwnedState(state: FocusItem["state"]): boolean {
  return isAgentOwnedFocusState(state)
}

export function pumpableState(state: FocusItem["state"]): boolean {
  return isPumpableFocusState(state)
}

export function awaitsCheckVerification(
  item: Pick<FocusItem, "state" | "checks" | "leaseJobId"> & { evidence?: FocusItem["evidence"] },
): boolean {
  if (item.state !== "review") return false
  if ((item.checks?.length ?? 0) === 0) return false
  if (item.leaseJobId !== undefined) return false
  return !hasHumanReviewEvidence(item.evidence)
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

export function earliestSignalDue(items: FocusItem[], now: number): number | null {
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

export interface ReadyQueueContext {
  unlocks?: (id: string) => number
  pendingRevisions?: (item: FocusItem) => number
}

export interface ReadyQueueOptions extends ReadyQueueContext {
  open?: (state: FocusItem["state"]) => boolean
  blocked?: (id: string) => boolean
}

export const READY_STATE_ORDER: Record<FocusItem["state"], number> = {
  doing: 0,
  open: 1,
  review: 1,
  blocked: 2,
  done: 3,
  dropped: 4,
}

function pendingRevisionsOf(item: FocusItem, ctx: ReadyQueueContext): number {
  const counted = ctx.pendingRevisions?.(item)
  if (counted !== undefined) return counted
  return item.pendingRevisions ?? 0
}

export function compareReadyFocus(a: FocusItem, b: FocusItem, ctx: ReadyQueueContext = {}): number {
  const waiting = Number(pendingRevisionsOf(b, ctx) > 0) - Number(pendingRevisionsOf(a, ctx) > 0)
  if (waiting !== 0) return waiting
  const unlocks = (ctx.unlocks?.(b.id) ?? 0) - (ctx.unlocks?.(a.id) ?? 0)
  if (unlocks !== 0) return unlocks
  const state = READY_STATE_ORDER[a.state] - READY_STATE_ORDER[b.state]
  if (state !== 0) return state
  return a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)
}

export function readyQueue(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  opts: ReadyQueueOptions = {},
): FocusItem[] {
  const open = opts.open ?? schedulableState
  const ready = candidateItems(items, resolve, open)
  const unlocks = new Map<string, number>()
  for (const item of ready) unlocks.set(item.id, unlockedBy(items, item.id).length)
  const ctx: ReadyQueueContext = {
    unlocks: (id) => unlocks.get(id) ?? 0,
    ...(opts.pendingRevisions === undefined ? {} : { pendingRevisions: opts.pendingRevisions }),
  }
  return ready.filter((item) => opts.blocked?.(item.id) !== true).sort((a, b) => compareReadyFocus(a, b, ctx))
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
  const candidates = readyQueue(items, resolve, { ...(blocked === undefined ? {} : { blocked }) }).filter(
    (item) => attemptsOf(item.id) < maxAttempts,
  )
  return candidates[0]
}

export function rankCandidates(
  ready: FocusItem[],
  items: FocusItem[],
  attemptsOf: (id: string) => number,
  ctx: ReadyQueueContext = {},
): Array<{ item: FocusItem; unlocks: number; attempts: number }> {
  const unlocks = new Map<string, number>()
  for (const item of ready) unlocks.set(item.id, unlockedBy(items, item.id).length)
  const queue: ReadyQueueContext = { unlocks: (id) => unlocks.get(id) ?? 0, ...ctx }
  return [...ready]
    .sort((a, b) => compareReadyFocus(a, b, queue))
    .map((item) => ({ item, unlocks: unlocks.get(item.id) ?? 0, attempts: attemptsOf(item.id) }))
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
