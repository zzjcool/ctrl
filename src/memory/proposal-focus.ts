import type { DatabaseSync } from "node:sqlite"
import { evidenceText, getFocus, upsertFocusStrict } from "../memory/focus.ts"
import type { BlockedRef, FocusEvidence, FocusItem } from "../memory/focus.ts"
import { getProposal } from "../memory/proposals.ts"

const PROPOSAL_TOKEN = /[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*/gu

const JSON_MEMBER = /"[\w.$-]+"\s*:/u

const ESCAPED_LOG = /\\[nrt"\\]/u

export const MERGED_COMMIT_CHARS = 12

export const FOCUS_EVIDENCE_SUMMARY_CHARS = 40

const DISCARDED_PARK_NOTE = "提案已丢弃"

export type ProposalFocusListener = (proposalId: string) => void

let proposalFocusListener: ProposalFocusListener | undefined

export function setProposalFocusListener(next: ProposalFocusListener | undefined): void {
  proposalFocusListener = next
}

export function syncFocusOnApplied(
  db: DatabaseSync | undefined,
  proposalId: string,
  mergedCommit?: string,
): void {
  if (db === undefined) return
  const items = focusItemsFor(db, proposalId)
  if (items.length === 0) return
  const note = appliedNote(proposalId, mergedCommit)
  const refused: unknown[] = []
  for (const item of items) {
    try {
      const released = item.state === "blocked" || item.state === "done"
      upsertFocusStrict(
        db,
        {
          id: item.id,
          state: "review",
          evidence: appendEvidence(item, note),
          ...(released ? { clearWhy: true, clearBlockedBy: true } : {}),
        },
        "applied",
      )
    } catch (error) {
      refused.push(error)
    }
  }
  announce(proposalId)
  if (refused.length > 0) throw refused[0]
}

export function recordProposalEvidence(db: DatabaseSync | undefined, proposalId: string, focusId: string): void {
  if (db === undefined) return
  const id = typeof proposalId === "string" ? proposalId.trim() : ""
  const target = typeof focusId === "string" ? focusId.trim() : ""
  if (id === "" || target === "") return
  const item = getFocus(db, target)
  if (item === undefined) return
  if ((item.evidence ?? []).some((entry) => namesProposal(entry, id))) return
  const evidence: FocusEvidence[] = [...(item.evidence ?? []), { kind: "proposal", id }]
  upsertFocusStrict(db, { id: item.id, evidence })
}

export function syncFocusOnClosed(
  db: DatabaseSync | undefined,
  proposalId: string,
  state: "failed" | "discarded",
  summary: string,
): void {
  if (db === undefined) return
  const items = focusItemsFor(db, proposalId)
  if (items.length === 0) return
  const reason = closedReason(state, summary)
  const note = closedNote(state, reason)
  const why = closedWhy(state, proposalId, reason)
  const refused: unknown[] = []
  for (const item of items) {
    if (keepsSettledFocus(state, item)) continue
    try {
      upsertFocusStrict(
        db,
        {
          id: item.id,
          state: "blocked",
          why,
          evidence: appendEvidence(item, note),
          blockedBy: closedRefs(item, state, proposalId),
        },
        "closed",
      )
    } catch (error) {
      refused.push(error)
    }
  }
  if (state === "failed") announce(proposalId)
  if (refused.length > 0) throw refused[0]
}

function keepsSettledFocus(state: "failed" | "discarded", item: FocusItem): boolean {
  return state === "discarded" && item.state === "done"
}

function closedRefs(item: FocusItem, state: "failed" | "discarded", proposalId: string): BlockedRef[] {
  const park: BlockedRef =
    state === "failed"
      ? { kind: "proposal", id: proposalId.trim() }
      : { kind: "user", note: DISCARDED_PARK_NOTE }
  return [...(item.blockedBy ?? []), park]
}

function announce(proposalId: string): void {
  const listener = proposalFocusListener
  if (listener === undefined) return
  try {
    listener(proposalId)
  } catch (error) {
    process.stderr.write(`ctrl: proposal focus listener failed: ${errorMessage(error)}\n`)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function appliedNote(proposalId: string, mergedCommit: string | undefined): string {
  const sha = typeof mergedCommit === "string" ? mergedCommit.trim() : ""
  if (sha === "") return `applied:${proposalId.trim()}`
  return `applied:${[...sha].slice(0, MERGED_COMMIT_CHARS).join("")}`
}

function closedWhy(state: "failed" | "discarded", proposalId: string, reason: string): string {
  const id = proposalId.trim()
  if (state === "discarded") return `提案已丢弃: ${id}`
  return `提案失败: ${reason === "" ? id : reason}`
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function closedReason(state: "failed" | "discarded", summary: string): string {
  if (state === "discarded") return ""
  const text = oneLine(typeof summary === "string" ? summary : "")
  return looksLikeLogTail(text) ? "" : text
}

function looksLikeLogTail(text: string): boolean {
  return JSON_MEMBER.test(text) || ESCAPED_LOG.test(text)
}

function closedNote(state: "failed" | "discarded", reason: string): string {
  if (state === "discarded") return state
  const text = clipSummary(reason)
  if (text === "") return state
  return `${state}:${text}`
}

function clipSummary(text: string): string {
  const chars = [...text.replace(/\s+/gu, " ").trim()]
  return chars.length > FOCUS_EVIDENCE_SUMMARY_CHARS
    ? chars.slice(0, FOCUS_EVIDENCE_SUMMARY_CHARS).join("")
    : chars.join("")
}

function appendEvidence(item: FocusItem, note: string): FocusEvidence[] {
  const next = [...(item.evidence ?? [])]
  if (!next.some((entry) => evidenceText(entry) === note)) next.push(note)
  return next
}

function focusItemsFor(db: DatabaseSync, proposalId: string): FocusItem[] {
  const id = typeof proposalId === "string" ? proposalId.trim() : ""
  if (id === "") return []
  const found = new Map<string, FocusItem>()
  for (const focusId of linkedFocusIds(db, id)) {
    const item = getFocus(db, focusId)
    if (item !== undefined && !found.has(item.id)) found.set(item.id, item)
  }
  for (const item of mentioningFocusItems(db, id)) {
    if (!found.has(item.id)) found.set(item.id, item)
  }
  return [...found.values()]
}

function linkedFocusIds(db: DatabaseSync, proposalId: string): string[] {
  let focusId: string | undefined
  try {
    focusId = getProposal(db, proposalId)?.focusId
  } catch {
    return []
  }
  if (focusId === undefined || focusId.trim() === "") return []
  return [focusId.trim()]
}

function mentioningFocusItems(db: DatabaseSync, proposalId: string): FocusItem[] {
  const rows = db.prepare("SELECT id FROM focus WHERE evidence LIKE ? ESCAPE '\\'").all(`%${escapeLike(proposalId)}%`)
  const items: FocusItem[] = []
  for (const row of rows) {
    const value = (row as Record<string, unknown> | undefined)?.id
    if (typeof value !== "string") continue
    const item = getFocus(db, value)
    if (item === undefined) continue
    if (!(item.evidence ?? []).some((entry) => namesProposal(entry, proposalId))) continue
    items.push(item)
  }
  return items
}

function namesProposal(entry: FocusEvidence, proposalId: string): boolean {
  if (typeof entry === "string") {
    for (const match of entry.matchAll(PROPOSAL_TOKEN)) {
      if (match[0] === proposalId) return true
    }
    return false
  }
  if (entry === null || typeof entry !== "object") return false
  if (entry.kind !== "proposal") return false
  return typeof entry.id === "string" && entry.id.trim() === proposalId
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (char) => `\\${char}`)
}
