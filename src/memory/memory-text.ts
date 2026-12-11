import { createHash } from "node:crypto"
import { normalizeMemoryText } from "../kernel/text.ts"

export { normalizeMemoryText } from "../kernel/text.ts"

export function memoryHash(text: string): string {
  const normalized = normalizeMemoryText(text)
  if (normalized === "") return ""
  return createHash("sha256").update(normalized).digest("hex")
}

export function memoryBody(text: string, tags: string[]): string {
  return `${text} ${tags.join(" ")}`.trim()
}

export function parseTags(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : []
  } catch {
    return []
  }
}
