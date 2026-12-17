import { createHash } from "node:crypto"
import { normalizeMemoryText, parseTags } from "../kernel/text.ts"

export { normalizeMemoryText, parseTags }

export function memoryHash(text: string): string {
  const normalized = normalizeMemoryText(text)
  if (normalized === "") return ""
  return createHash("sha256").update(normalized).digest("hex")
}

export function memoryBody(text: string, tags: string[]): string {
  return `${text} ${tags.join(" ")}`.trim()
}
