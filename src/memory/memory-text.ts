import { createHash } from "node:crypto"

export function normalizeMemoryText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.。!！,，;；:：、]+$/u, "")
    .trim()
}

export function memoryHash(text: string): string {
  const normalized = normalizeMemoryText(text)
  if (normalized === "") return ""
  return createHash("sha256").update(normalized).digest("hex")
}
