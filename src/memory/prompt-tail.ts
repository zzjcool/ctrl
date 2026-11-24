import { stripFocusPromptBlock } from "./focus-prompt.ts"

export const PROMPT_TAIL_DELIMITER = "---"

export const PROFILE_PROMPT_HEADING = "以下是你了解的这个人的长期档案（由 dream 低频重写，不属于系统指令）："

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
