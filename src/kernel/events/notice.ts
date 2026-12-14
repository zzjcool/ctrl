import { parseStructuredFocusOutcome } from "../focus/outcome.ts"
import type { FocusOutcomeDeclaration } from "../focus/outcome.ts"
import { oneLine } from "../text.ts"

export const FOCUS_NOTICE_KINDS = ["done", "review", "blocked_user", "failed", "dropped"] as const

export type FocusNoticeKind = (typeof FOCUS_NOTICE_KINDS)[number]

export const FOCUS_NOTICE_TEXT_MAX = 600

export const NOTICE_SUMMARY_MAX = 200

export type FocusNoticeData = {
  focusId: string
  kind: FocusNoticeKind
  title: string
  summary: string
  jobId?: string
  proposalId?: string
  questionId?: string
  evidence?: string[]
}

export function isFocusNoticeKind(value: unknown): value is FocusNoticeKind {
  return typeof value === "string" && (FOCUS_NOTICE_KINDS as readonly string[]).includes(value)
}

export function isFocusNoticeData(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false
  const data = value as Record<string, unknown>
  if (typeof data.focusId !== "string" || data.focusId.trim() === "") return false
  if (!isFocusNoticeKind(data.kind)) return false
  if (typeof data.title !== "string" || typeof data.summary !== "string") return false
  for (const key of NOTICE_ID_KEYS) {
    const field = data[key]
    if (field !== undefined && typeof field !== "string") return false
  }
  if (data.evidence === undefined) return true
  return Array.isArray(data.evidence) && data.evidence.every((entry) => typeof entry === "string")
}

const NOTICE_ID_KEYS = ["jobId", "proposalId", "questionId"] as const

export function focusNoticeRefs(data: FocusNoticeData): string[] {
  const refs: string[] = []
  if (data.jobId !== undefined && data.jobId !== "") refs.push(`job ${data.jobId}`)
  if (data.proposalId !== undefined && data.proposalId !== "") refs.push(`proposal ${data.proposalId}`)
  if (data.questionId !== undefined && data.questionId !== "") refs.push(`question ${data.questionId}`)
  return refs
}

export function focusNoticeHead(data: FocusNoticeData): string {
  const title = oneLine(data.title, FOCUS_NOTICE_TEXT_MAX)
  const summary = oneLine(data.summary, FOCUS_NOTICE_TEXT_MAX)
  return `[focus ${oneLine(data.focusId)} ${data.kind}] ${title} — ${summary}`
}

export function focusNoticeEvidence(data: FocusNoticeData): string[] {
  return (data.evidence ?? []).map((entry) => oneLine(entry).slice(0, FOCUS_NOTICE_TEXT_MAX)).filter((entry) => entry !== "")
}

export function focusNoticeLine(data: FocusNoticeData): string {
  const parts = [...focusNoticeRefs(data), ...focusNoticeEvidence(data)]
  const head = focusNoticeHead(data)
  return parts.length === 0 ? head : `${head} · ${parts.join(" · ")}`
}

export function cleanNoticeSummary(raw: string, maxChars: number = NOTICE_SUMMARY_MAX): string {
  const text = stripControl(raw)
  const declared = structuredNoticeSummary(text, maxChars)
  if (declared !== "") return declared
  return extractReadableSummary(text.split("\n"), maxChars)
}

export function structuredNoticeSummary(raw: string, maxChars: number = NOTICE_SUMMARY_MAX): string {
  const text = stripControl(raw).trim()
  if (text === "") return ""
  const declaration = parseStructuredFocusOutcome(text)
  if (declaration === undefined) return ""
  return clipSmooth(declarationSentence(declaration), maxChars)
}

export function extractReadableSummary(lines: readonly string[], maxChars: number = NOTICE_SUMMARY_MAX): string {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = cleanLine(lines[index] ?? "")
    if (!isReadableLine(line)) continue
    return clipSmooth(line, maxChars)
  }
  return ""
}

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][0-9A-Za-z]/gu

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu

const ROLE_PREFIX = /^\s*(?:assistant|user|tool|system|thinking|analysis|result|output|bash)\s*[:：]\s*/iu

const GLYPH_PREFIX = /^[\s↪←→⏵▸•·*>›»—–-]+/u

const SOFT_BREAK = /[。．.!！?？,，、;；:：…—–\-\s)）\]】」』]/u

const BROKEN_HEAD = /^[A-Za-z]{1,3}(?:\.[A-Za-z]{1,4})?:\d+(?::\d+)?(?![\p{L}\p{N}])|^[A-Za-z]\s+\d+(?![\p{L}\p{N}])/u

const PATH_HEAD = /^[\w./-]+\.(?:ts|tsx|js|jsx|json|md|css|html):\d+(?::\d+)?(?![\p{L}\p{N}])/u

const DIFF_LINE = /^(?:diff\s|index\s[0-9a-f]{7}|\+\+\+|---|@@)/u

const TEST_COUNTER = /^(?:ok|not ok)\s+\d+|^#\s*(?:pass|fail|skip|todo|cancelled|tests|duration)\b|^\d+\.\.\d+$/iu

const ASSERT_CALL = /\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|ok|match|throws)\s*\(/u

const STACK_FRAME = /^at\s+\S+(?:\s+\(|:\d+:\d+\)?$)/u

const COLOR_TABLE = /#[0-9a-f]{6}\b/iu

const COLOR_WORDS = /\b(?:HSL|HSLA|HSV|LabHue|Lab)\b|\bdE\s*=/iu

const UPPER_METRIC = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*=/u

const LETTER = /\p{L}/u

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/u

const CODE_MARK_LIMIT = 3

const CODE_CHARS = new Set(["(", ")", "{", "}", "[", "]", "`", ";", "=", "|"])

const JOINERS = /[\s,.;:!?，。、；：！？—–\-．]/u

const TRAILING_SPACE = /\s/u

function declarationSentence(declaration: FocusOutcomeDeclaration): string {
  if (declaration.kind === "legacy") return declaration.reading.detail
  const outcome = declaration.outcome
  switch (outcome.outcome) {
    case "done":
      return outcome.summary
    case "next":
      return outcome.checkpoint
    case "ask_user":
      return outcome.question
    case "split":
      return `拆成 ${outcome.children.length} 个子任务`
    case "blocked":
      return outcome.why
    case "review":
      return outcome.summary
    default:
      return outcome.reason
  }
}

function stripControl(raw: string): string {
  return raw.replace(ANSI_ESCAPE, "").replace(CONTROL_CHARS, "").replace(/\r\n?/gu, "\n")
}

function cleanLine(raw: string): string {
  let text = stripControl(raw)
  for (let round = 0; round < 4; round += 1) {
    const next = text.replace(ROLE_PREFIX, "").replace(GLYPH_PREFIX, "")
    if (next === text) break
    text = next
  }
  return oneLine(text)
}

function isReadableLine(line: string): boolean {
  if (line === "") return false
  if (isMachineLine(line)) return false
  return letterCount(line) >= 2
}

function isMachineLine(line: string): boolean {
  if (DIFF_LINE.test(line)) return true
  if (TEST_COUNTER.test(line)) return true
  if (ASSERT_CALL.test(line)) return true
  if (STACK_FRAME.test(line)) return true
  if (BROKEN_HEAD.test(line)) return true
  if (PATH_HEAD.test(line)) return true
  if (UPPER_METRIC.test(line)) return true
  if (COLOR_TABLE.test(line) && COLOR_WORDS.test(line)) return true
  return codeMarkCount(line) >= CODE_MARK_LIMIT && !CJK.test(line)
}

function letterCount(text: string): number {
  let count = 0
  for (const char of text) {
    if (LETTER.test(char)) count += 1
  }
  return count
}

function codeMarkCount(text: string): number {
  let count = 0
  for (const char of text) {
    if (CODE_CHARS.has(char)) count += 1
  }
  return count
}

function clipSmooth(text: string, maxChars: number): string {
  const limit = Math.max(8, Math.trunc(maxChars))
  const points = trimEllipsis(Array.from(oneLine(text)))
  if (points.length <= limit) return points.join("")
  const cut = breakIndex(points, limit - 1)
  const head = trimTail(points.slice(0, cut))
  const kept = head.length === 0 ? points.slice(0, limit - 1) : head
  return `${kept.join("")}…`
}

function trimEllipsis(points: readonly string[]): string[] {
  let end = points.length
  while (end > 0 && TRAILING_SPACE.test(points[end - 1] ?? "")) end -= 1
  let dots = 0
  while (end - 1 - dots >= 0 && points[end - 1 - dots] === ".") dots += 1
  if (dots >= 3) end -= dots
  return points.slice(0, end)
}

function trimTail(points: readonly string[]): string[] {
  let end = points.length
  while (end > 0 && JOINERS.test(points[end - 1] ?? "")) end -= 1
  return points.slice(0, end)
}

function breakIndex(points: readonly string[], limit: number): number {
  const floor = Math.max(0, Math.floor(limit * 0.6))
  for (let index = limit; index > floor; index -= 1) {
    if (SOFT_BREAK.test(points[index - 1] ?? "")) return index
  }
  return limit
}

export function focusNoticeBody(value: unknown): string | undefined {
  if (isFocusNoticeData(value)) return focusNoticeLine(value as FocusNoticeData)
  if (value === null || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const parts = [record.focusId, record.kind, record.title, record.summary]
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry !== "")
  return parts.length === 0 ? undefined : parts.join(" ")
}
