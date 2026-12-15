export const MAX_FIELD_CHARS = 120

type JsonRecord = Record<string, unknown>

export function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : undefined
}

export function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

export function logBlock(value: string): string {
  const body = value.replace(/\r\n?/g, "\n").trim()
  return body
    .split("\n")
    .map((line, index) => (index === 0 ? line : `  ${line}`))
    .join("\n")
}

function clip(value: string, max: number = MAX_FIELD_CHARS): string {
  const flat = collapse(value)
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function argsSummary(args: unknown): string {
  const record = asRecord(args)
  if (record === undefined) return ""
  const command = record.command
  if (typeof command === "string") return clip(command)
  return clip(JSON.stringify(record))
}

export function contentText(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const part of value) {
      const record = asRecord(part)
      if (record !== undefined && typeof record.text === "string") parts.push(record.text)
      else if (typeof part === "string") parts.push(part)
    }
    return parts.join("\n")
  }
  const record = asRecord(value)
  if (record !== undefined && typeof record.text === "string") return record.text
  return ""
}

export function resultSummary(result: unknown): string {
  const record = asRecord(result)
  if (record === undefined) return clip(contentText(result))
  if ("content" in record) return clip(contentText(record.content))
  if (typeof record.output === "string") return clip(record.output)
  return clip(JSON.stringify(record))
}
