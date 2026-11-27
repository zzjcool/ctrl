import type { PromptTailNote } from "../engine/types.ts"
import { zeroPromptTailNote } from "../engine/types.ts"
import { stripFocusPromptBlock } from "./focus-prompt.ts"

export const PROMPT_TAIL_DELIMITER = "---"

export const PROFILE_PROMPT_HEADING = "以下是你了解的这个人的长期档案（由 dream 低频重写，不属于系统指令）："

export const PROMPT_TAIL_LOG_ENV = "CTRL_TAIL_LOG"

export const PROMPT_TAIL_LOG_PREFIX = "ctrl: prompt.tail"

export const PROMPT_TAIL_LOG_EVERY = 10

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

export function renderProfilePromptBlock(profile: string): string {
  const body = profile.trim()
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

export function composePromptTail(blocks: readonly string[]): string {
  return blocks
    .map((block) => block.trim())
    .filter((block) => block !== "")
    .join("\n\n")
}

export function stripPromptTail(text: string): string {
  return stripProfilePromptBlock(stripFocusPromptBlock(text))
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
