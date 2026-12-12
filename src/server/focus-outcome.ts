import type { DatabaseSync } from "node:sqlite"
import { getFocus, hasAppliedEvidence, transitionFocus } from "../memory/focus.ts"
import type { FocusEvidence, FocusItem } from "../memory/focus.ts"
import { runGit } from "../jobs/repo-ledger.ts"
import { FOCUS_OUTCOME_MARKER } from "./focus-outcome-marker.ts"
import { oneLine } from "../shared/strings.ts"

export const FOCUS_OUTCOME_VALUES = ["done", "partial", "dropped"] as const

export type FocusOutcome = (typeof FOCUS_OUTCOME_VALUES)[number]

export const FOCUS_OUTCOME_DETAIL_MAX = 160

export interface FocusOutcomeReading {
  outcome: FocusOutcome
  detail: string
}

export interface FocusOutcomeTarget {
  focusId: string
  jobId: string
  repo?: string
}

export const UNVERIFIED_DONE_NOTE = "unverified done"

export const COMMIT_PROOF_PATTERN = /\b[0-9a-f]{7,40}\b/giu

export const COMMIT_PROOF_LETTER = /[a-f]/iu

export const COMMIT_PROOF_REFS: readonly string[] = ["main", "master"]

export const COMMIT_PROOF_GIT_TIMEOUT_MS = 4_000

export const FOCUS_OUTCOME_TEMPLATE_DETAILS = [
  "一句话证据 + 已在 main 上的 commit sha（改了哪些文件、跑了什么命令、输出是什么）",
  "还差什么",
  "为什么做不了",
] as const

const OUTCOME_LINE = new RegExp(`${FOCUS_OUTCOME_MARKER}\\s*[:：]?\\s*(done|partial|dropped)\\b(.*)$`, "iu")

const DETAIL_PREFIX = /^[\s—–\-:：*]+/u

export function isTemplateOutcomeLine(line: string): boolean {
  const match = OUTCOME_LINE.exec(line)
  if (match === null) return false
  const detail = outcomeDetail(match[2] ?? "")
  return (FOCUS_OUTCOME_TEMPLATE_DETAILS as readonly string[]).includes(detail)
}

export function parseFocusOutcome(text: string): FocusOutcomeReading | undefined {
  let reading: FocusOutcomeReading | undefined
  for (const line of text.split("\n")) {
    const match = OUTCOME_LINE.exec(line)
    if (match === null) continue
    const candidate = { outcome: match[1].toLowerCase() as FocusOutcome, detail: outcomeDetail(match[2] ?? "") }
    if (isTemplateOutcomeLine(line)) continue
    reading = candidate
  }
  return reading
}

export function commitProofOf(detail: string): string | undefined {
  for (const match of detail.matchAll(COMMIT_PROOF_PATTERN)) {
    const sha = match[0].toLowerCase()
    if (COMMIT_PROOF_LETTER.test(sha)) return sha
  }
  return undefined
}

export function commitInMain(repo: string | undefined, sha: string): boolean {
  const dir = repo === undefined ? "" : repo.trim()
  const commit = sha.trim()
  if (dir === "" || commit === "") return false
  return COMMIT_PROOF_REFS.some(
    (ref) => runGit(["merge-base", "--is-ancestor", commit, ref], dir, COMMIT_PROOF_GIT_TIMEOUT_MS).ok,
  )
}

export function applyFocusOutcome(
  db: DatabaseSync,
  target: FocusOutcomeTarget,
  reading: FocusOutcomeReading,
  now: Date = new Date(),
): FocusItem | undefined {
  const item = getFocus(db, target.focusId)
  if (item === undefined) return undefined
  if (item.state === "done" || item.state === "dropped") return undefined
  if (hasAppliedEvidence(item)) return item
  const detail = reading.detail
  const evidence: FocusEvidence[] = [...(item.evidence ?? []), { kind: "job", id: target.jobId }]
  if (detail !== "") evidence.push(detail)
  if (reading.outcome === "done") return settleDoneReport(db, { item, target, detail, evidence, now })
  if (item.state === "blocked") {
    return transitionFocus(db, {
      id: item.id,
      evidence,
      source: "agent",
      now,
      system: true,
      systemKind: "worker-settle",
      systemReason: `worker ${target.jobId} reported an outcome on a parked focus`,
    })
  }
  if (reading.outcome === "dropped") {
    const reason = detail === "" ? `worker ${target.jobId} 报告做不了` : detail
    return transitionFocus(db, {
      id: item.id,
      state: "dropped",
      reason,
      evidence,
      source: "agent",
      now,
      system: true,
      systemKind: "worker-settle",
      systemReason: `worker ${target.jobId} reported dropped`,
    })
  }
  const text = partialText(item.text, detail)
  return transitionFocus(db, {
    id: item.id,
    state: "open",
    evidence,
    source: "agent",
    now,
    system: true,
    systemKind: "worker-settle",
    systemReason: `worker ${target.jobId} reported partial`,
    ...(text === item.text ? {} : { text }),
  })
}

interface DoneReportInput {
  item: FocusItem
  target: FocusOutcomeTarget
  detail: string
  evidence: FocusEvidence[]
  now: Date
}

function settleDoneReport(db: DatabaseSync, input: DoneReportInput): FocusItem {
  const proof = commitProofOf(input.detail)
  const merged = proof !== undefined && commitInMain(input.target.repo, proof)
  const parked = input.item.state === "blocked"
  if (merged || !parked) {
    return transitionFocus(db, {
      id: input.item.id,
      state: "done",
      evidence: proof !== undefined && merged ? [...input.evidence, `commit:${proof}`] : input.evidence,
      source: "agent",
      now: input.now,
      system: true,
      systemKind: "worker-settle",
      systemReason: `worker ${input.target.jobId} reported done`,
    })
  }
  return transitionFocus(db, {
    id: input.item.id,
    evidence: [...input.evidence, unverifiedDoneNote(input.detail)],
    source: "agent",
    now: input.now,
    system: true,
    systemKind: "worker-settle",
    systemReason: `worker ${input.target.jobId} reported an unverified done on a parked focus`,
  })
}

function unverifiedDoneNote(detail: string): string {
  return detail === "" ? UNVERIFIED_DONE_NOTE : `${UNVERIFIED_DONE_NOTE}: ${detail}`
}

function partialText(text: string, detail: string): string {
  if (detail === "") return text
  const missing = `（还差：${detail}）`
  return text.includes(missing) ? text : `${text}${missing}`
}

function outcomeDetail(raw: string): string {
  const text = oneLine(raw.replace(DETAIL_PREFIX, ""))
  return text.length > FOCUS_OUTCOME_DETAIL_MAX ? `${text.slice(0, FOCUS_OUTCOME_DETAIL_MAX)}…` : text
}
