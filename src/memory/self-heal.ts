import { MAX_FOCUS_TEXT, getFocus, transitionFocus } from "./focus.ts"
import type { BlockedRef, FocusItem } from "./focus.ts"
import { POST_BOOT_REASONS } from "./post-boot-failed.ts"
import { failingTests, getProposal } from "./proposals.ts"
import type { Proposal, ProposalReason } from "./proposals.ts"
import {
  listFocusIdRowsByParentProposal,
  type MemoryDb,
} from "./store-focus.ts"

const SELF_HEAL_TITLE_CHARS = 40

export const MAX_SELF_HEAL_RETRIES = 3

export const SELF_HEAL_SOURCE = "self-heal"

export const SELF_HEAL_DISPATCH_KIND = "self-edit"

export const SELF_HEAL_RETRY_SYSTEM_REASON = "bounded self-heal retry"

export const SELF_HEAL_EXHAUSTED_SYSTEM_REASON = "self-heal retry budget exhausted"

export const SELF_HEAL_EXHAUSTED_NOTE = "needs-human: self-heal exhausted (3/3)"

export function selfHealTicketKey(proposalId: string): string {
  return `heal/${proposalId}`
}

export const SELF_HEAL_REASONS: readonly ProposalReason[] = ["verification_failed", ...POST_BOOT_REASONS]

export type SelfHealAction = "retry" | "parked"

export interface SelfHealOutcome {
  action: SelfHealAction
  proposalId: string
  focusId: string
  retry: number
}

export function isSelfHealableReason(reason: ProposalReason | null | undefined): boolean {
  if (reason === null || reason === undefined) return false
  return SELF_HEAL_REASONS.includes(reason)
}

export function proposalRetryDepth(db: MemoryDb, proposalId: string): number {
  const visited = new Set<string>()
  let depth = 0
  let current = proposalId.trim()
  while (current !== "") {
    if (visited.has(current)) break
    visited.add(current)
    const proposal = getProposal(db, current)
    const parent = proposal?.parentProposalId?.trim() ?? ""
    if (parent === "") break
    depth += 1
    current = parent
  }
  return depth
}

export function retryTicketFocus(db: MemoryDb, proposalId: string): FocusItem | undefined {
  const id = proposalId.trim()
  if (id === "") return undefined
  let rows: unknown[]
  try {
    rows = listFocusIdRowsByParentProposal(db, id)
  } catch {
    return undefined
  }
  for (const raw of rows) {
    const focusId = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).id : undefined
    if (typeof focusId !== "string" || focusId === "") continue
    const item = getFocus(db, focusId)
    if (item !== undefined) return item
  }
  return undefined
}

export function handleSelfHealOnFailure(
  db: MemoryDb,
  proposal: Proposal,
  detail?: string,
): SelfHealOutcome | undefined {
  if (!isSelfHealableReason(proposal.reason)) return undefined
  const owning = owningFocusOf(db, proposal)
  if (owning === undefined || owning.state === "dropped") return undefined
  const existing = retryTicketFocus(db, proposal.id)
  if (existing !== undefined) return undefined
  const retries = proposalRetryDepth(db, proposal.id)
  if (retries >= MAX_SELF_HEAL_RETRIES) {
    parkExhausted(db, owning)
    return { action: "parked", proposalId: proposal.id, focusId: owning.id, retry: retries }
  }
  const retry = retries + 1
  const ticket = transitionFocus(db, {
    text: retryText(proposal, retry, detail),
    title: retryTitle(proposal, retry),
    state: "open",
    parent: owning.id,
    key: selfHealTicketKey(proposal.id),
    parentProposalId: proposal.id,
    dispatchKind: SELF_HEAL_DISPATCH_KIND,
    source: SELF_HEAL_SOURCE,
    accept: `self-heal retry: ${retry}/${MAX_SELF_HEAL_RETRIES} 四道门禁全绿并产出提案`,
    evidence: [],
    system: true,
    systemKind: "proposal-sync",
    systemReason: SELF_HEAL_RETRY_SYSTEM_REASON,
  })
  return { action: "retry", proposalId: proposal.id, focusId: ticket.id, retry }
}

function owningFocusOf(db: MemoryDb, proposal: Proposal): FocusItem | undefined {
  const focusId = proposal.focusId?.trim() ?? ""
  if (focusId === "") return undefined
  return getFocus(db, focusId)
}

function parkExhausted(db: MemoryDb, owning: FocusItem): void {
  const refs: BlockedRef[] = [...(owning.blockedBy ?? []), { kind: "user", note: SELF_HEAL_EXHAUSTED_NOTE }]
  transitionFocus(db, {
    id: owning.id,
    state: "blocked",
    why: `needs-human: self-heal 重试预算已用尽 (retry: ${MAX_SELF_HEAL_RETRIES}/${MAX_SELF_HEAL_RETRIES})`,
    blockedBy: refs,
    system: true,
    systemKind: "internal-migration",
    systemReason: SELF_HEAL_EXHAUSTED_SYSTEM_REASON,
  })
}

function retryTitle(proposal: Proposal, retry: number): string {
  const task = oneLine(proposal.task, SELF_HEAL_TITLE_CHARS)
  return task === "" ? `重试: ${proposal.id}` : `重试 ${retry}: ${task}`
}

function retryText(proposal: Proposal, retry: number, detail: string | undefined): string {
  const parts = [`retry: ${retry}/${MAX_SELF_HEAL_RETRIES} self-heal`, `原任务: ${oneLine(proposal.task, 160)}`]
  const failing = failingTests(proposal.tests)
  if (failing.length > 0) parts.push(`失败槽: ${failing.slice(0, 4).join(",")}`)
  const reason =
    failingDetail(proposal) || oneLine(proposal.error ?? "", 100) || oneLine(detail ?? "", 100)
  if (reason !== "") parts.push(`错误: ${reason}`)
  const diffstat = oneLine(proposal.diffstat ?? "", 80)
  if (diffstat !== "") parts.push(`diff: ${diffstat}`)
  return clipText(parts.join(" | "), MAX_FOCUS_TEXT)
}

function failingDetail(proposal: Proposal): string {
  const tests = proposal.tests
  if (tests === undefined) return ""
  const parts: string[] = []
  for (const [slot, result] of Object.entries(tests)) {
    if (result.ok === true) continue
    const first = oneLine(result.firstError ?? result.output ?? "", 60)
    parts.push(first === "" ? slot : `${slot}: ${first}`)
    if (parts.length >= 2) break
  }
  return parts.join(" | ")
}

function oneLine(text: string, max: number): string {
  const flat = typeof text === "string" ? text.replace(/\s+/gu, " ").trim() : ""
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function clipText(text: string, max: number): string {
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("")
}
