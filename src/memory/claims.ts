export const UNVERIFIED_TAG = "unverified"

const COUNT_PIN = /(?:\d+|[二两三四五六七八九十百千]+)[\s\S]{0,6}?(?:条|处|个)\s*(?:契约|断言|钉子|守卫)/u

const PIN_WORD = /钉死|钉住/u

const ANY_COUNT = /[\d二两三四五六七八九十百千]/u

const CONSTRAINT_WORD = /不得|禁止|必须|不许|冻结|钉死/u

const FILE_PATH = /[\w./-]+\.(?:[cm]?[tj]sx?|css|md)(?::\d+)?/gu

const QUOTED = /"[^"\n]+"|「[^」\n]+」|`[^`\n]+`/u

const SENTENCE_END = /[。！？!?\n]+/u

export const MIN_SHARED_SUBJECTS = 2

export const SUPERSEDE_IMPORTANCE_CEILING = 0.95

export function isCountClaim(text: string): boolean {
  if (typeof text !== "string" || text === "") return false
  if (COUNT_PIN.test(text)) return true
  return PIN_WORD.test(text) && ANY_COUNT.test(text)
}

export function isConstraintClaim(text: string): boolean {
  return typeof text === "string" && CONSTRAINT_WORD.test(text)
}

export function hasAssertionEvidence(text: string): boolean {
  if (typeof text !== "string" || text === "") return false
  for (const sentence of text.split(SENTENCE_END)) {
    if ([...sentence.matchAll(FILE_PATH)].length > 0 && QUOTED.test(sentence)) return true
  }
  return false
}

export function claimSubject(text: string): Set<string> {
  const subjects = new Set<string>()
  if (typeof text !== "string" || text === "") return subjects
  for (const match of text.matchAll(FILE_PATH)) {
    subjects.add(match[0].replace(/:\d+$/u, "").replace(/^\.?\//u, "").toLowerCase())
  }
  return subjects
}

export function subjectsOverlap(left: Set<string>, right: Set<string>): boolean {
  let shared = 0
  for (const entry of left) {
    if (!right.has(entry)) continue
    shared += 1
    if (shared >= MIN_SHARED_SUBJECTS) return true
  }
  return false
}

export interface ClaimSubjectRow {
  id?: string
  text: string
  pinned?: boolean
  importance?: number
}

export function isAutoSupersedeTarget(row: ClaimSubjectRow, id: string, text: string): boolean {
  if (row.id === id || row.pinned === true || (row.importance ?? 0) >= SUPERSEDE_IMPORTANCE_CEILING) return false
  return isCountClaim(row.text) && subjectsOverlap(claimSubject(text), claimSubject(row.text))
}
