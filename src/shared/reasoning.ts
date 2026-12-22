const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text", "thinking"] as const

export function reasoningTextOf(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ""
  const record = value as Record<string, unknown>
  for (const field of REASONING_FIELDS) {
    const text = record[field]
    if (typeof text === "string" && text !== "") return text
  }
  return ""
}
