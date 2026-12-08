import type { DatabaseSync } from "node:sqlite"
import { REJECT_EVIDENCE, REJECT_INVENTED, REJECT_VISIBILITY, problem, type CodedProblem } from "./compaction-reject.ts"
import { isRecord } from "./events.ts"
import { PROTECTED_IMPORTANCE, isActiveState, type MemoryRow, type MemoryState } from "./memories.ts"
import { asString, parseStringList } from "./values.ts"

export const ANCHOR_COMMAND_WORDS = [
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "node",
  "tsc",
  "vitest",
  "git",
  "gh",
  "curl",
  "wget",
  "docker",
  "cargo",
  "make",
  "sqlite3",
  "pip",
  "python",
] as const

export const ANCHOR_PATH_EXTENSIONS = [
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonl",
  "md",
  "css",
  "sql",
  "sh",
  "yml",
  "yaml",
  "toml",
  "py",
  "go",
  "rs",
  "db",
] as const

const NUMBER_PATTERN = /(?<!\w)\d+(?:\.\d+)?(?!\w)/g

const ISO_DATE_PATTERN = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g

const ANCHOR_LEAD = "[\\s\"'`(\\[=:,;，。、（]"

const PATH_SEGMENT = "[\\w.@+-]+"

const PATH_EXTENSION = `\\.(?:${ANCHOR_PATH_EXTENSIONS.join("|")})`

const PATH_PATTERN = new RegExp(
  `(?:^|${ANCHOR_LEAD})((?:~|\\.{1,2})?\\/?(?:${PATH_SEGMENT}\\/)*${PATH_SEGMENT}${PATH_EXTENSION}(?![\\w])` +
    `|(?:~|\\.{1,2})?\\/(?:${PATH_SEGMENT})(?:\\/${PATH_SEGMENT})*)`,
  "g",
)

const COMMAND_LEAD = new RegExp(`(?:^|${ANCHOR_LEAD})(${ANCHOR_COMMAND_WORDS.join("|")})(?![\\w-])`, "g")

const FLAG_TOKEN = /^-{1,2}[A-Za-z0-9][\w.=:@+-]*$/

const EXTENSION_TOKEN = new RegExp(`\\.(?:${ANCHOR_PATH_EXTENSIONS.join("|")})$`)

const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/

const ANCHOR_REPORT_LIMIT = 6

export interface AnchorTokens {
  numbers: string[]
  paths: string[]
  commands: string[]
  dates: string[]
}

export interface CompactionScope {
  batch: readonly string[]
  recall: ReadonlySet<string>
  created: readonly string[]
}

export interface AnchorSource {
  id: string
  text: string
}

export function anchorTokens(text: string): AnchorTokens {
  const dates = new Set<string>()
  const rest = text.replace(ISO_DATE_PATTERN, (match) => {
    dates.add(match.toLowerCase())
    return " ".repeat(match.length)
  })
  const numbers = new Set<string>()
  for (const match of rest.matchAll(NUMBER_PATTERN)) numbers.add(match[0])
  const paths = new Set<string>()
  for (const match of rest.matchAll(PATH_PATTERN)) paths.add(oneLine(match[1] ?? "").toLowerCase())
  return { numbers: [...numbers], paths: [...paths], commands: commandAnchors(rest), dates: [...dates] }
}

function commandAnchors(text: string): string[] {
  const commands = new Set<string>()
  for (const match of text.matchAll(COMMAND_LEAD)) {
    const token = oneLine((text.slice((match.index ?? 0) + match[0].length).match(/^[ \t]+(\S+)/) ?? [])[1] ?? "")
    const taken = isEvidenceToken(token) ? ` ${token.replace(TRAILING_PUNCTUATION, "")}` : ""
    commands.add(`${match[1] ?? ""}${taken}`.toLowerCase())
  }
  return [...commands]
}

function isEvidenceToken(token: string): boolean {
  const bare = token.replace(TRAILING_PUNCTUATION, "")
  if (bare === "") return false
  if (FLAG_TOKEN.test(bare)) return true
  return /^(?:~|\.{1,2})?\//.test(bare) || EXTENSION_TOKEN.test(bare)
}

export function anchorLosses(sources: readonly AnchorSource[], text: string): string[] {
  const target = anchorTokens(text)
  const numbers = new Set(target.numbers)
  const paths = new Set(target.paths)
  const dates = new Set(target.dates)
  const flat = oneLine(text).toLowerCase()
  const losses: string[] = []
  for (const source of sources) {
    const anchors = anchorTokens(source.text)
    for (const number of anchors.numbers) {
      if (!numbers.has(number)) losses.push(`number ${number} (${source.id})`)
    }
    for (const path of anchors.paths) {
      if (!paths.has(path)) losses.push(`path ${path} (${source.id})`)
    }
    for (const date of anchors.dates) {
      if (!dates.has(date)) losses.push(`date ${date} (${source.id})`)
    }
    for (const command of anchors.commands) {
      if (!containsCommand(flat, command)) losses.push(`command ${command} (${source.id})`)
    }
  }
  return losses
}

function containsCommand(flat: string, command: string): boolean {
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+")
  try {
    return new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`, "u").test(flat)
  } catch {
    return flat.includes(command)
  }
}

export function anchorReason(losses: readonly string[]): string | undefined {
  if (losses.length === 0) return undefined
  const shown = losses.slice(0, ANCHOR_REPORT_LIMIT)
  const more = losses.length - shown.length
  return `the new text drops ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`
}

function compactionScopeIds(scope: CompactionScope): Set<string> {
  const ids = new Set<string>(scope.batch)
  for (const id of scope.recall) ids.add(id)
  for (const id of scope.created) ids.add(id)
  return ids
}

function memoryState(db: DatabaseSync, id: string): MemoryState | undefined {
  const row = db.prepare("SELECT state FROM memories WHERE id = ?").get(id)
  if (row === undefined) return undefined
  return asString(isRecord(row) ? row.state : undefined) as MemoryState | undefined
}

export function missingMemoryIds(db: DatabaseSync, ids: readonly string[]): string[] {
  return ids.filter((id) => memoryState(db, id) === undefined)
}

export function visibilityIssues(db: DatabaseSync, scope: CompactionScope, ids: readonly string[]): CodedProblem[] {
  const visible = compactionScopeIds(scope)
  const problems: CodedProblem[] = []
  for (const id of ids) {
    if (!visible.has(id)) {
      problems.push(problem(REJECT_VISIBILITY, `${id} is neither in this batch nor recalled this round`))
      continue
    }
    const state = memoryState(db, id)
    if (state === undefined) problems.push(problem(REJECT_INVENTED, `${id} does not exist`))
    else if (!isActiveState(state)) problems.push(problem(REJECT_VISIBILITY, `${id} is ${state}, not raw or live`))
  }
  return problems
}

export function pendingProposalTargets(db: DatabaseSync): Set<string> {
  const ids = new Set<string>()
  const rows = db.prepare("SELECT targets FROM memory_proposals WHERE status = 'pending'").all() as unknown[]
  for (const row of rows) {
    for (const id of parseStringList(asString(isRecord(row) ? row.targets : undefined))) ids.add(id)
  }
  return ids
}

export function pendingBatchIds(db: DatabaseSync, batch: readonly string[]): string[] {
  const pending: string[] = []
  for (const id of batch) {
    if (memoryState(db, id) === "raw") pending.push(id)
  }
  return pending
}

export function protectionReason(db: DatabaseSync, row: MemoryRow): string | undefined {
  if (row.pinned) return "pinned"
  if (row.importance >= PROTECTED_IMPORTANCE) return `importance ${row.importance}`
  if (row.kind === "decision") return "kind decision"
  const keeper = db.prepare("SELECT id FROM memories WHERE into_id = ? ORDER BY created_at ASC LIMIT 1").get(row.id)
  const keeperId = asString(isRecord(keeper) ? keeper.id : undefined)
  if (keeperId === undefined || keeperId === "") return undefined
  return `keeper of ${keeperId}`
}

export function evidenceIssues(
  db: DatabaseSync,
  evidence: readonly string[],
  mustPointAt: readonly string[] | undefined,
): CodedProblem[] {
  if (evidence.length === 0) return [problem(REJECT_EVIDENCE, "evidence is required")]
  const problems: CodedProblem[] = []
  for (const id of evidence) {
    if (mustPointAt !== undefined && !mustPointAt.includes(id)) {
      problems.push(problem(REJECT_EVIDENCE, `evidence ${id} is not one of the targets (${mustPointAt.join(", ")})`))
      continue
    }
    if (memoryState(db, id) === undefined) problems.push(problem(REJECT_INVENTED, `evidence ${id} does not exist`))
  }
  return problems
}

export function evidenceProblems(
  db: DatabaseSync,
  evidence: readonly string[],
  mustPointAt: readonly string[] | undefined,
): string[] {
  return evidenceIssues(db, evidence, mustPointAt).map((entry) => entry.text)
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}
