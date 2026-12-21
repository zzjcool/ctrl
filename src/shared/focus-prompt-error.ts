export function isTransientPromptError(error: unknown): boolean {
  return errorTextChain(error).some((text) => /already processing|compaction (?:is )?in progress/iu.test(text))
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function nonEmptyDataText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}

function errorTextChain(error: unknown): string[] {
  const out: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (typeof current === "string") {
      const text = current.trim()
      if (text !== "") out.push(text)
      break
    }
    const record = errorRecord(current)
    if (record === undefined) {
      const text = String(current).trim()
      if (text !== "") out.push(text)
      break
    }
    const message = nonEmptyDataText(record.message)
    const code = nonEmptyDataText(record.code)
    if (message !== undefined) out.push(message)
    if (code !== undefined) out.push(code)
    current = record.cause
  }
  return out
}
