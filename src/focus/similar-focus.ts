import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"

export const SIMILAR_FOCUS_WINDOW_MS = 24 * 60 * 60 * 1000

export interface SimilarFocusQuery {
  title: string
  repo?: string
  nowMs?: number
  windowMs?: number
}

export interface SimilarFocusMatch {
  focus: ActorFocusRecord
  score: number
  reason: "same-title" | "title-contains" | "title-tokens"
}

const STOP_WORDS = new Set([
  "fix",
  "fixes",
  "fixed",
  "bug",
  "bugs",
  "add",
  "update",
  "updates",
  "change",
  "changes",
  "the",
  "a",
  "an",
  "for",
  "and",
  "to",
  "of",
  "in",
  "on",
  "with",
  "issue",
  "task",
  "修复",
  "修改",
  "新增",
  "更新",
  "优化",
  "问题",
  "任务",
  "功能",
])

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

function tokensOf(normalized: string): Set<string> {
  const tokens = new Set<string>()
  for (const word of normalized.match(/[a-z0-9]+/g) ?? []) {
    if (!STOP_WORDS.has(word)) tokens.add(word)
  }
  for (const run of normalized.match(/[㐀-鿿豈-﫿]+/g) ?? []) {
    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) tokens.add(run)
      continue
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (!STOP_WORDS.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}

function matchTitles(leftTitle: string, rightTitle: string): Pick<SimilarFocusMatch, "reason" | "score"> | undefined {
  if (leftTitle === rightTitle) return { reason: "same-title", score: 1 }
  const short = leftTitle.length <= rightTitle.length ? leftTitle : rightTitle
  const long = leftTitle.length <= rightTitle.length ? rightTitle : leftTitle
  if (short.length >= 2 && long.includes(short)) {
    const ratio = short.length / long.length
    if (ratio >= 0.4) return { reason: "title-contains", score: 0.7 + 0.25 * ratio }
  }
  const leftTokens = tokensOf(leftTitle)
  const rightTokens = tokensOf(rightTitle)
  let shared = 0
  let hasLongShared = false
  for (const token of leftTokens) {
    if (!rightTokens.has(token)) continue
    shared += 1
    if (token.length >= 4) hasLongShared = true
  }
  if (shared === 0) return undefined
  const dice = (2 * shared) / (leftTokens.size + rightTokens.size)
  if (dice < 0.5) return undefined
  if (shared < 2 && !hasLongShared) return undefined
  return { reason: "title-tokens", score: dice }
}

export function findSimilarSettledFocuses(
  query: SimilarFocusQuery,
  candidates: readonly ActorFocusRecord[],
): SimilarFocusMatch[] {
  const nowMs = query.nowMs ?? Date.now()
  const windowMs = query.windowMs ?? SIMILAR_FOCUS_WINDOW_MS
  const queryTitle = normalizeTitle(query.title)
  const queryRepo = query.repo === undefined ? undefined : query.repo.trim().toLowerCase()
  const matches: SimilarFocusMatch[] = []
  for (const focus of candidates) {
    if (focus.actorState !== "done" && focus.actorState !== "dropped") continue
    const updatedAtMs = Date.parse(focus.updatedAt)
    if (!Number.isFinite(updatedAtMs)) continue
    const age = nowMs - updatedAtMs
    if (age < 0 || age > windowMs) continue
    const matched = matchTitles(queryTitle, normalizeTitle(focus.title))
    if (matched === undefined) continue
    let score = matched.score
    if (
      queryRepo !== undefined &&
      focus.repo !== undefined &&
      focus.repo.trim().toLowerCase() === queryRepo
    ) {
      score = score + 0.1
    }
    matches.push({ focus, score, reason: matched.reason })
  }
  matches.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    const timeDiff = Date.parse(right.focus.updatedAt) - Date.parse(left.focus.updatedAt)
    if (timeDiff !== 0) return timeDiff
    if (left.focus.id === right.focus.id) return 0
    return left.focus.id < right.focus.id ? -1 : 1
  })
  return matches.slice(0, 3)
}

export function formatSimilarFocusHint(matches: readonly SimilarFocusMatch[]): string | undefined {
  if (matches.length === 0) return undefined
  const lines = [
    "Hint: found similar recent settled focus(es); if this is a small change or follow-up on the same deliverable, reuse it with focus_message(reopen=true) instead of opening a new focus (this focus was still created):",
  ]
  for (const match of matches) {
    const focus = match.focus
    const repoSuffix = focus.repo === undefined || focus.repo === "" ? "" : ` [${focus.repo}]`
    lines.push(
      `- ${focus.id} (${focus.actorState}${repoSuffix}): ${focus.title} — focus_message(focus_id="${focus.id}", reopen=true)`,
    )
  }
  return lines.join("\n")
}
