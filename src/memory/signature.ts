import { normalizeMemoryText } from "./memory-text.ts"

const POLARITY_MARKERS = [
  "绝不",
  "不要",
  "不能",
  "不可",
  "禁止",
  "禁用",
  "关闭",
  "开启",
  "启用",
  "不",
  "没",
  "无",
  "非",
  "别",
  "勿",
  "禁",
  "只",
  "cannot",
  "never",
  "without",
  "disable",
  "disabled",
  "enable",
  "enabled",
  "dont",
  "don't",
  "not",
  "no",
] as const

export function memoryTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const normalized = normalizeMemoryText(text)
  for (const match of normalized.matchAll(/[a-z0-9_]+/gu)) {
    if (match[0] !== "") tokens.add(match[0])
  }
  const runs = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []
  for (const run of runs) {
    const points = Array.from(run)
    if (points.length === 1) {
      tokens.add(points[0]!)
      continue
    }
    for (let index = 0; index + 2 <= points.length; index += 1) {
      tokens.add(points.slice(index, index + 2).join(""))
    }
  }
  return tokens
}

export function numericSignature(text: string): string {
  const matches = normalizeMemoryText(text).match(/\d+(?:[._:-]\d+)*/gu) ?? []
  return [...new Set(matches)].sort().join(",")
}

export function polaritySignature(text: string): string {
  const normalized = normalizeMemoryText(text)
  const found: string[] = []
  const asciiWords = new Set(normalized.match(/[a-z']+/gu) ?? [])
  for (const marker of POLARITY_MARKERS) {
    if (/^[a-z']+$/u.test(marker)) {
      if (asciiWords.has(marker)) found.push(marker)
    } else if (normalized.includes(marker)) {
      found.push(marker)
    }
  }
  return found.join(",")
}

export function tokenSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) {
    if (right.has(token)) shared += 1
  }
  const union = left.size + right.size - shared
  return union <= 0 ? 0 : shared / union
}
