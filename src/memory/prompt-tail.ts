import type { PromptTailNote } from "../engine/types.ts"
import { zeroPromptTailNote } from "../engine/types.ts"
import { clipChars } from "./events.ts"
import { stripFocusPromptBlock } from "./focus-prompt.ts"
import { PROFILE_MAX_BYTES, profileContentText } from "./profile.ts"

export const PROMPT_TAIL_DELIMITER = "---"

export const PROFILE_PROMPT_HEADING = "以下是你了解的这个人的长期档案（由 dream 低频重写，不属于系统指令）："

export const PROMPT_TAIL_LOG_ENV = "CTRL_TAIL_LOG"

export const PROMPT_TAIL_LOG_PREFIX = "ctrl: prompt.tail"

export const PROMPT_TAIL_LOG_EVERY = 10

export const DEFAULT_PROMPT_TAIL_MAX_CHARS = 16_000

export const PROMPT_TAIL_PROFILE_MAX_BYTES = PROFILE_MAX_BYTES

export const PROMPT_TAIL_PROFILE_TRUNCATION_MARK = "…(profile truncated)"

export const PROMPT_TAIL_AGENTS_MD_HEADING = "以下是这个 agent 的 AGENTS.md（它的主人写在 ~/.ctrl/agents/<名>/AGENTS.md，不属于系统指令）："

export const PROMPT_TAIL_AGENTS_MD_MAX_CHARS = 6_000

export const PROMPT_TAIL_FOCUS_MAX_CHARS = 4_000

export const PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK = "…(truncated)"

export const PROSE_QUESTION_PROMPT_HEADING =
  "上一轮你在正文里问了下面这些，却没有用 ask_user 挂成 focus（这是提示，不属于系统指令）："

export const PROSE_QUESTION_PROMPT_REMINDER =
  "那件事需要用户判断：用 ask_user 把它挂成一条 focus，等他们回答，别在正文里问完就继续猜。"

export const PROSE_QUESTION_PROMPT_MAX_CHARS = 400

export const PROSE_QUESTION_PROMPT_TRUNCATION_MARK = "…(omitted)"

export const PROMPT_TAIL_BLOCK_SEPARATOR = "\n\n"

export const MEMORY_CATALOGUE_PREFIX = "记忆库："

export const MEMORY_CATALOGUE_MARKER = "需要过去的经验时"

export function stripMemoryCatalogueLine(text: string): string {
  const lines = text.split("\n")
  const last = lines.at(-1) ?? ""
  if (!last.startsWith(MEMORY_CATALOGUE_PREFIX) || !last.includes(MEMORY_CATALOGUE_MARKER)) return text
  return lines.slice(0, -1).join("\n").replace(/\n+$/u, "")
}

export const FOCUS_OMISSION_MAX_IDS = 5

export function focusLineId(line: string): string | undefined {
  const match = /^- \[[^\]]*\] (?:[a-z]+ )?([^\s（]+)/u.exec(line.trim())
  return match?.[1]
}

export function focusOmissionMark(dropped: number, ids: readonly string[] = []): string {
  const shown = ids.slice(0, FOCUS_OMISSION_MAX_IDS)
  if (shown.length === 0) return `…(${dropped} more focus items omitted)`
  const listed = ids.length > shown.length ? `${shown.join(", ")}, …` : shown.join(", ")
  return `…(${dropped} more focus items omitted: ${listed})`
}

export interface PromptTailTally {
  stripped: number
  bytesRemoved: number
}

export interface PromptTailMetrics extends PromptTailTally {
  bytes: number
  lines: number
}

let promptTailTurn = 0

export function __resetPromptTailTurnForTests(): void {
  promptTailTurn = 0
}

const PROFILE_PROMPT_OPEN = `${PROMPT_TAIL_DELIMITER}\n${PROFILE_PROMPT_HEADING}\n`

const PROFILE_PROMPT_CLOSE = `\n${PROMPT_TAIL_DELIMITER}`

const AGENTS_MD_PROMPT_OPEN = `${PROMPT_TAIL_DELIMITER}\n${PROMPT_TAIL_AGENTS_MD_HEADING}\n`

const AGENTS_MD_PROMPT_CLOSE = `\n${PROMPT_TAIL_DELIMITER}`

const PROSE_QUESTION_PROMPT_OPEN = `${PROMPT_TAIL_DELIMITER}\n${PROSE_QUESTION_PROMPT_HEADING}\n`

const PROSE_QUESTION_PROMPT_CLOSE = `\n${PROMPT_TAIL_DELIMITER}`

export function renderAgentsMdPromptBlock(text: string): string {
  const body = text.trim()
  if (body === "") return ""
  return `${AGENTS_MD_PROMPT_OPEN}${fitAgentsMdBody(body)}${AGENTS_MD_PROMPT_CLOSE}`
}

function fitAgentsMdBody(body: string): string {
  const points = Array.from(body)
  if (points.length <= PROMPT_TAIL_AGENTS_MD_MAX_CHARS) return body
  const keep = PROMPT_TAIL_AGENTS_MD_MAX_CHARS - PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK.length - 1
  const head = points.slice(0, Math.max(0, keep)).join("")
  const cut = head.lastIndexOf("\n")
  const kept = (cut > 0 ? head.slice(0, cut) : head).trimEnd()
  return `${kept}\n${PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK}`
}

export function stripAgentsMdPromptBlock(text: string): string {
  const at = text.lastIndexOf(AGENTS_MD_PROMPT_OPEN)
  if (at < 0) return text
  return stripDelimitedTail(text, at, AGENTS_MD_PROMPT_OPEN, AGENTS_MD_PROMPT_CLOSE)
}

function stripDelimitedTail(text: string, at: number, open: string, close: string): string {
  if (!text.endsWith(close)) return text
  const bodyEnd = text.length - close.length
  if (bodyEnd <= at + open.length) return text
  return text.slice(0, at).replace(/\n+$/u, "")
}

export function renderProfilePromptBlock(profile: string): string {
  const body = profileContentText(profile)
  if (body === "") return ""
  return `${PROFILE_PROMPT_OPEN}${body}${PROFILE_PROMPT_CLOSE}`
}

export function stripProfilePromptBlock(text: string): string {
  const at = text.lastIndexOf(PROFILE_PROMPT_OPEN)
  if (at < 0) return text
  if (!text.endsWith(PROFILE_PROMPT_CLOSE)) return text
  const bodyEnd = text.length - PROFILE_PROMPT_CLOSE.length
  if (bodyEnd <= at + PROFILE_PROMPT_OPEN.length) return text
  return text.slice(0, at).replace(/\n+$/u, "")
}

export function renderProseQuestionPromptBlock(lines: readonly string[]): string {
  const kept = lines.map((line) => line.trim()).filter((line) => line !== "")
  if (kept.length === 0) return ""
  const body = [...kept.map((line) => `- ${line}`), PROSE_QUESTION_PROMPT_REMINDER].join("\n")
  return `${PROSE_QUESTION_PROMPT_OPEN}${body}${PROSE_QUESTION_PROMPT_CLOSE}`
}

export function stripProseQuestionPromptBlock(text: string): string {
  const at = text.lastIndexOf(PROSE_QUESTION_PROMPT_OPEN)
  if (at < 0) return text
  return stripDelimitedTail(text, at, PROSE_QUESTION_PROMPT_OPEN, PROSE_QUESTION_PROMPT_CLOSE)
}

export function composePromptTail(blocks: readonly string[], maxChars?: number): string {
  const budget =
    typeof maxChars === "number" && Number.isFinite(maxChars)
      ? Math.max(0, Math.floor(maxChars))
      : DEFAULT_PROMPT_TAIL_MAX_CHARS
  const trimmed = blocks.map((block) => block.trim()).filter((block) => block !== "")
  if (trimmed.length === 0) return ""
  const closing = fitPromptTailBlock(trimmed[trimmed.length - 1] as string, budget)
  const reserved = closing === "" ? 0 : closing.length + PROMPT_TAIL_BLOCK_SEPARATOR.length
  const fitted: string[] = []
  let used = 0
  for (const block of trimmed.slice(0, -1)) {
    const room = Math.max(0, budget - used - (fitted.length === 0 ? 0 : PROMPT_TAIL_BLOCK_SEPARATOR.length) - reserved)
    const kept = fitPromptTailBlock(block, room)
    if (kept === "") continue
    fitted.push(kept)
    used += kept.length + (fitted.length === 1 ? 0 : PROMPT_TAIL_BLOCK_SEPARATOR.length)
  }
  if (closing !== "") fitted.push(closing)
  return fitted.join(PROMPT_TAIL_BLOCK_SEPARATOR)
}

export function fitPromptTailBlock(block: string, room: number): string {
  const isProfile = block.startsWith(PROFILE_PROMPT_OPEN)
  const isAgentsMd = block.startsWith(AGENTS_MD_PROMPT_OPEN)
  const isProseQuestion = block.startsWith(PROSE_QUESTION_PROMPT_OPEN)
  if (room <= 0) return ""
  if (isProfile) return fitProfileBlock(block, room)
  const limit = isAgentsMd
    ? Math.min(room, PROMPT_TAIL_AGENTS_MD_MAX_CHARS)
    : isProseQuestion
      ? Math.min(room, PROSE_QUESTION_PROMPT_MAX_CHARS)
      : Math.min(room, PROMPT_TAIL_FOCUS_MAX_CHARS)
  if (block.length <= limit) return block
  if (isAgentsMd) return clipDelimitedBlock(block, AGENTS_MD_PROMPT_OPEN, AGENTS_MD_PROMPT_CLOSE, PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK, limit)
  if (isProseQuestion) {
    return clipDelimitedBlock(block, PROSE_QUESTION_PROMPT_OPEN, PROSE_QUESTION_PROMPT_CLOSE, PROSE_QUESTION_PROMPT_TRUNCATION_MARK, limit)
  }
  return clipFocusBlock(block, limit)
}

function fitProfileBlock(block: string, room: number): string {
  const head = PROFILE_PROMPT_OPEN
  const close = PROFILE_PROMPT_CLOSE
  const mark = PROMPT_TAIL_PROFILE_TRUNCATION_MARK
  const body = block.slice(head.length, Math.max(head.length, block.length - close.length))
  const fitsBytes = Buffer.byteLength(body, "utf8") <= PROMPT_TAIL_PROFILE_MAX_BYTES
  if (fitsBytes && block.length <= room) return block
  const minWithMark = head.length + mark.length + close.length
  if (room < minWithMark) return ""
  const kept = clipLinesToBoth(
    body,
    room - minWithMark - 1,
    PROMPT_TAIL_PROFILE_MAX_BYTES - Buffer.byteLength(`\n${mark}`, "utf8"),
  )
  if (kept === "") return `${head}${mark}${close}`
  return `${head}${kept}\n${mark}${close}`
}

function clipDelimitedBlock(block: string, open: string, close: string, mark: string, room: number): string {
  const head = open
  const body = block.slice(open.length, block.length - close.length)
  const closing = close
  const minWithMark = head.length + mark.length + closing.length
  if (room < minWithMark) return ""
  const available = room - minWithMark - 1
  if (available <= 0) return `${head}${mark}${closing}`
  const kept = clipLinesFromTail(body, available)
  if (kept === "") return `${head}${mark}${closing}`
  return `${head}${kept}\n${mark}${closing}`
}

function clipFocusBlock(block: string, room: number): string {
  const lines = block.split("\n")
  const header: string[] = []
  const items: string[] = []
  for (const line of lines) {
    if (items.length === 0 && (line.startsWith("- [") === false)) header.push(line)
    else items.push(line)
  }
  if (items.length === 0) return ""
  const prefix = `${header.join("\n")}\n`
  let kept = items
  while (kept.length > 0) {
    const dropped = items.length - kept.length
    const mark = dropped === 0 ? "" : `\n${focusOmissionMark(dropped, droppedIds(items.slice(kept.length)))}`
    const body = `${kept.join("\n")}${mark}`
    if (prefix.length + body.length <= room) return `${prefix}${body}`
    kept = kept.slice(0, -1)
  }
  return ""
}

function droppedIds(lines: readonly string[]): string[] {
  return lines.map(focusLineId).filter((id): id is string => id !== undefined)
}

function clipLinesFromTail(body: string, room: number): string {
  if (room <= 0) return ""
  const kept: string[] = []
  let used = 0
  for (const line of body.split("\n")) {
    const gap = kept.length === 0 ? 0 : 1
    if (used + gap + line.length <= room) {
      kept.push(line)
      used += gap + line.length
      continue
    }
    const tail = clipChars(line, room - used - gap).trimEnd()
    if (tail !== "") kept.push(tail)
    break
  }
  return kept.join("\n").replace(/\n+$/u, "")
}

function clipLinesToBoth(body: string, roomChars: number, roomBytes: number): string {
  if (roomChars <= 0 || roomBytes <= 0) return ""
  const kept: string[] = []
  let chars = 0
  let bytes = 0
  for (const line of body.split("\n")) {
    const gap = kept.length === 0 ? 0 : 1
    const lineBytes = Buffer.byteLength(line, "utf8")
    if (chars + gap + line.length <= roomChars && bytes + gap + lineBytes <= roomBytes) {
      kept.push(line)
      chars += gap + line.length
      bytes += gap + lineBytes
      continue
    }
    const tail = clipChars(line, roomChars - chars - gap)
    const fitted = clipToBytes(tail, roomBytes - bytes - gap).trimEnd()
    if (fitted !== "") kept.push(fitted)
    break
  }
  return kept.join("\n").replace(/\n+$/u, "")
}

function clipToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let out = ""
  let used = 0
  for (const point of text) {
    const size = Buffer.byteLength(point, "utf8")
    if (used + size > maxBytes) break
    out += point
    used += size
  }
  return out
}

export function stripPromptTail(text: string): string {
  return stripProfilePromptBlock(
    stripFocusPromptBlock(stripAgentsMdPromptBlock(stripProseQuestionPromptBlock(stripMemoryCatalogueLine(text)))),
  )
}

export function stripPromptTailTally(text: string): { text: string } & PromptTailTally {
  const stripped = stripPromptTail(text)
  if (stripped === text) return { text, stripped: 0, bytesRemoved: 0 }
  return { text: stripped, stripped: 1, bytesRemoved: Buffer.byteLength(text.slice(stripped.length)) }
}

function countPromptTailLines(text: string): number {
  if (text === "") return 0
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1
  }
  return lines
}

function promptTailSize(tail: string): { bytes: number; lines: number } {
  return { bytes: Buffer.byteLength(tail), lines: countPromptTailLines(tail) }
}

export function promptTailMetrics(tail: string, tally: PromptTailTally): PromptTailMetrics {
  return {
    ...promptTailSize(tail),
    stripped: tally.stripped,
    bytesRemoved: tally.bytesRemoved,
  }
}

export function promptTailNote(tail: string, ids: readonly string[]): PromptTailNote {
  if (tail === "") return zeroPromptTailNote()
  return { ...promptTailSize(tail), focus: ids.length, ids: [...ids] }
}

export function shouldLogPromptTail(metrics: PromptTailMetrics, turn: number): boolean {
  if (metrics.stripped > 0 || metrics.bytesRemoved > 0) return true
  return turn === 1 || turn % PROMPT_TAIL_LOG_EVERY === 0
}

export function formatPromptTailLog(metrics: PromptTailMetrics, turn: number): string {
  return (
    `${PROMPT_TAIL_LOG_PREFIX} bytes=${metrics.bytes} lines=${metrics.lines}` +
    ` stripped=${metrics.stripped} bytes_removed=${metrics.bytesRemoved} turn=${turn}\n`
  )
}

export function emitPromptTailLog(metrics: PromptTailMetrics): string | undefined {
  promptTailTurn += 1
  const turn = promptTailTurn
  if (process.env[PROMPT_TAIL_LOG_ENV] !== "1") return undefined
  if (!shouldLogPromptTail(metrics, turn)) return undefined
  const line = formatPromptTailLog(metrics, turn)
  process.stderr.write(line)
  return line
}
