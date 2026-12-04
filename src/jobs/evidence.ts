export const WAKE_EVIDENCE_CHARS = 1_500

const EVIDENCE_TRUNCATION_MARK = "…(evidence truncated)"

export const EVIDENCE_TASK_LINE =
  "报告末尾用「## [证据]」开头逐条列出你实际读到的断言（file:line \"断言原文\"）；没读到就写「未核实」，不要只写条数。"

const EVIDENCE_START = /^##?\s*\[证据\]|^\[断言\]/u

const MARKDOWN_HEADING = /^##? /u

export function evidenceFromLog(raw: string): string {
  const body = lastAssistantText(raw)
  return evidenceBlock(body === "" ? raw : body)
}

export function evidenceBlock(text: string): string {
  const lines = text.split("\n")
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (EVIDENCE_START.test(lines[index] ?? "")) start = index
  }
  if (start < 0) return ""
  const block: string[] = []
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (index > start && MARKDOWN_HEADING.test(line)) break
    block.push(line)
  }
  const body = block.join("\n").trim()
  if (body.length <= WAKE_EVIDENCE_CHARS) return body
  const room = Math.max(1, WAKE_EVIDENCE_CHARS - EVIDENCE_TRUNCATION_MARK.length)
  return `${body.slice(0, room)}${EVIDENCE_TRUNCATION_MARK}`
}

function lastAssistantText(raw: string): string {
  let found = ""
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue
    const text = assistantText(line)
    if (text !== undefined) found = text
  }
  return found
}

function assistantText(line: string): string | undefined {
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(event)) return undefined
  if (event.type !== "message_end" && event.type !== "message_update") return undefined
  const message = event.message
  if (!isRecord(message) || message.role !== "assistant") return undefined
  const text = contentParts(message.content).join("\n")
  return text === "" ? undefined : text
}

function contentParts(content: unknown): string[] {
  if (typeof content === "string") return content === "" ? [] : [content]
  if (!Array.isArray(content)) return []
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue
    if (part.text !== "") parts.push(part.text)
  }
  return parts
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
