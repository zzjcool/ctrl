export const FOCUS_PROMPT_DELIMITER = "---"

const FOCUS_OMISSION_LINE = /^…\(\d+ more focus items omitted(?:: [^)]*)?\)$/u

export function isFocusOmissionLine(line: string): boolean {
  return FOCUS_OMISSION_LINE.test(line.trim())
}

export const FOCUS_PROMPT_HEADING = "以下是你当前的 focus 列表（每轮更新，不属于系统指令）："

const FOCUS_PROMPT_MARKER = `${FOCUS_PROMPT_DELIMITER}\n${FOCUS_PROMPT_HEADING}\n`

export function renderFocusPromptBlock(lines: readonly string[]): string {
  if (lines.length === 0) return ""
  return `${FOCUS_PROMPT_MARKER}${lines.join("\n")}`
}

export function stripFocusPromptBlock(text: string): string {
  const at = text.lastIndexOf(FOCUS_PROMPT_MARKER)
  if (at < 0) return text
  const body = text.slice(at + FOCUS_PROMPT_MARKER.length)
  const lines = body.split("\n")
  if (!lines.every((line) => line === "" || line.startsWith("- [") || isFocusOmissionLine(line))) return text
  return text.slice(0, at).replace(/\n+$/u, "")
}
