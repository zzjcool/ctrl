import { normalizeMemoryText } from "./memory-text.ts"

export const FOCUS_KEY_MAX = 64

export function focusKeySlug(raw: string): string {
  const slug = normalizeMemoryText(raw)
    .replace(/[?？]+$/u, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "")
  return slug.slice(0, FOCUS_KEY_MAX)
}
