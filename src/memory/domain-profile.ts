import { charLength, clipChars } from "./events.ts"

export const PROFILE_SECTIONS = ["用户偏好", "长期约定", "系统现状", "进行中主线"] as const

export type ProfileSectionName = (typeof PROFILE_SECTIONS)[number]

export const PROFILE_DEFAULT_SECTION: ProfileSectionName = "系统现状"

export const PROFILE_SECTION_HEADING = /^##\s+(.+?)\s*$/

export const PROFILE_PATCH_MODES = ["append", "replace"] as const

export type ProfilePatchMode = (typeof PROFILE_PATCH_MODES)[number]

export const PROFILE_PATCH_MAX_CHARS = 4_000

export const PROFILE_MAX_BYTES = 8_192

export const PROFILE_SHRINK_GUARD_CHARS = 200

export const PROFILE_SHRINK_GUARD_RATIO = 0.5

export const PROFILE_SHRINK_GUARD_MIN_BYTES = 256

export const PROFILE_SHRINK_GUARD_MIN_RATIO = 0.01

export interface ProfileSection {
  title: string
  body: string
}

export interface ParsedProfile {
  preamble: string
  sections: ProfileSection[]
}

export interface ProfilePatch {
  section: string
  mode?: ProfilePatchMode
  text: string
}

export interface ProfilePatchResult {
  text: string
  applied: number
  rejected: string[]
}

export interface ProfileDiff {
  added: string[]
  removed: string[]
}

export interface ProfileShrinkInput {
  current: string
  next: string
  sectionBefore?: string
  sectionAfter?: string
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8")
}

export function isProfileSectionName(value: unknown): value is ProfileSectionName {
  return typeof value === "string" && (PROFILE_SECTIONS as readonly string[]).includes(value)
}

function trimProfileBlock(text: string): string {
  return text.replace(/^\s*\n/, "").replace(/\s+$/, "")
}

export function parseProfileSections(text: string): ParsedProfile {
  const preamble: string[] = []
  const raw: Array<{ title: string; lines: string[] }> = []
  let current: { title: string; lines: string[] } | undefined
  for (const line of text.split("\n")) {
    const heading = PROFILE_SECTION_HEADING.exec(line)
    if (heading !== null) {
      current = { title: (heading[1] ?? "").trim(), lines: [] }
      raw.push(current)
      continue
    }
    if (current === undefined) preamble.push(line)
    else current.lines.push(line)
  }
  return {
    preamble: trimProfileBlock(preamble.join("\n")),
    sections: raw.map((section) => ({ title: section.title, body: trimProfileBlock(section.lines.join("\n")) })),
  }
}

export function renderProfileSections(parsed: ParsedProfile): string {
  const blocks: string[] = []
  const preamble = trimProfileBlock(parsed.preamble)
  if (preamble !== "") blocks.push(preamble)
  for (const section of parsed.sections) {
    const body = trimProfileBlock(section.body)
    blocks.push(body === "" ? `## ${section.title}` : `## ${section.title}\n${body}`)
  }
  return blocks.join("\n\n")
}

export function profileContentText(text: string): string {
  const parsed = parseProfileSections(text)
  const sections = parsed.sections.filter((section) => trimProfileBlock(section.body) !== "")
  return renderProfileSections({ preamble: parsed.preamble, sections })
}

export function migrateProfileSections(parsed: ParsedProfile): ParsedProfile {
  if (parsed.sections.length > 0) return parsed
  if (parsed.preamble.trim() === "") return parsed
  return { preamble: "", sections: [{ title: PROFILE_DEFAULT_SECTION, body: parsed.preamble }] }
}

export function orderProfileSections(sections: ProfileSection[]): ProfileSection[] {
  const known: ProfileSection[] = []
  for (const title of PROFILE_SECTIONS) {
    const matching = sections.filter((section) => section.title === title)
    if (matching.length === 0) continue
    const body = matching
      .map((section) => trimProfileBlock(section.body))
      .filter((chunk) => chunk !== "")
      .join("\n")
    known.push({ title, body })
  }
  const rest = sections.filter((section) => !isProfileSectionName(section.title))
  return [...known, ...rest]
}

export function profileOnDiskBytes(text: string): number {
  return utf8Bytes(`${text.trim()}\n`)
}

export function profileShrinkFloor(bytes: number): number {
  return Math.max(PROFILE_SHRINK_GUARD_MIN_BYTES, Math.ceil(bytes * PROFILE_SHRINK_GUARD_MIN_RATIO))
}

export function profileShrinkProblem(input: ProfileShrinkInput): string | undefined {
  const beforeBytes = profileOnDiskBytes(input.current)
  const afterBytes = profileOnDiskBytes(input.next)
  const whole = profileWholeShrinkProblem(input, beforeBytes, afterBytes)
  if (whole !== undefined) return whole
  if (beforeBytes > PROFILE_MAX_BYTES) return undefined
  return profileSectionShrinkProblem(input.sectionBefore, input.sectionAfter)
}

function profileWholeShrinkProblem(
  input: ProfileShrinkInput,
  beforeBytes: number,
  afterBytes: number,
): string | undefined {
  if (beforeBytes > PROFILE_MAX_BYTES) {
    if (afterBytes >= beforeBytes) return undefined
    const shed = beforeBytes - afterBytes
    const floor = profileShrinkFloor(beforeBytes)
    if (shed >= floor) return undefined
    return (
      `this takes profile.md from ${beforeBytes} to ${afterBytes} bytes, ${shed} short of the ${floor} bytes a shrinking ` +
      `replace has to shed while the profile is over the ${PROFILE_MAX_BYTES} byte budget: shrinking this slowly never ` +
      `gets it under budget`
    )
  }
  const before = charLength(input.current.trim())
  const after = charLength(input.next.trim())
  if (before < PROFILE_SHRINK_GUARD_CHARS || after >= before * PROFILE_SHRINK_GUARD_RATIO) return undefined
  return `${before} characters would shrink to ${after}, more than half of a profile worth keeping`
}

function profileSectionShrinkProblem(before: string | undefined, after: string | undefined): string | undefined {
  if (before === undefined || after === undefined) return undefined
  const beforeChars = charLength(before)
  if (beforeChars < PROFILE_SHRINK_GUARD_CHARS) return undefined
  const afterChars = charLength(after)
  if (afterChars >= beforeChars * PROFILE_SHRINK_GUARD_RATIO) return undefined
  return `replacing a section of ${beforeChars} characters with ${afterChars} would cut it in half`
}

interface PatchOutcome {
  rejected?: string
  sections?: ProfileSection[]
  text?: string
}

export function applyProfilePatches(current: string, patches: unknown): ProfilePatchResult {
  const drafts = Array.isArray(patches) ? patches : []
  const migrated = migrateProfileSections(parseProfileSections(current))
  let sections = orderProfileSections(migrated.sections.map((section) => ({ title: section.title, body: section.body })))
  const rejected: string[] = []
  let applied = 0
  let text = current
  for (const draft of drafts) {
    const outcome = patchOne(draft, sections, migrated.preamble, text)
    if (outcome.rejected !== undefined) {
      rejected.push(outcome.rejected)
      continue
    }
    sections = outcome.sections ?? sections
    text = outcome.text ?? text
    applied += 1
  }
  if (applied === 0) return { text: current, applied: 0, rejected }
  return { text, applied, rejected }
}

function patchOne(draft: unknown, sections: ProfileSection[], preamble: string, current: string): PatchOutcome {
  if (typeof draft !== "object" || draft === null || Array.isArray(draft)) return { rejected: "patch is not an object" }
  const body = draft as Record<string, unknown>
  const rawText = typeof body.text === "string" ? body.text.trim() : ""
  const rawSection =
    typeof body.section === "string" ? body.section.trim() : typeof body.title === "string" ? body.title.trim() : ""
  const mode = typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "append"
  if (rawText === "") return { rejected: `empty text for ${rawSection === "" ? "?" : rawSection}` }
  if (!isProfileSectionName(rawSection)) return { rejected: `unknown section ${rawSection === "" ? "?" : rawSection}` }
  if (!(PROFILE_PATCH_MODES as readonly string[]).includes(mode)) return { rejected: `unknown mode ${mode}` }
  if (/^##\s+/mu.test(rawText)) return { rejected: `embedded heading in ${rawSection}` }
  const text = clipChars(rawText, PROFILE_PATCH_MAX_CHARS)
  const index = sections.findIndex((section) => section.title === rawSection)
  const before = index < 0 ? "" : (sections[index]?.body ?? "")
  const nextBody = mode === "replace" ? text : before === "" ? text : `${before}\n${text}`
  const draftSections =
    index < 0
      ? [...sections, { title: rawSection, body: nextBody }]
      : sections.map((section, at) => (at === index ? { title: section.title, body: nextBody } : section))
  const ordered = orderProfileSections(draftSections)
  const next = renderProfileSections({ preamble, sections: ordered })
  if (next.trim() === "") return { rejected: "every section would be emptied" }
  const problem = profileShrinkProblem({ current, next, sectionBefore: before, sectionAfter: nextBody })
  if (problem !== undefined) return { rejected: problem }
  return { sections: ordered, text: next }
}

export function profileBudgetText(bytes: number, tailBytes: number): string {
  const head = `profile.md is ${bytes} of ${PROFILE_MAX_BYTES} bytes and the prompt tail injects at most ${tailBytes} bytes of it`
  if (bytes <= PROFILE_MAX_BYTES) return head
  return `${head} — ${bytes - PROFILE_MAX_BYTES} over budget: merge sections down with mode replace before appending`
}

export function profileMergeHint(current: string): string {
  const bytes = profileOnDiskBytes(current)
  if (bytes <= PROFILE_MAX_BYTES) return ""
  return (
    `; profile.md is ${bytes} bytes, ${bytes - PROFILE_MAX_BYTES} over the ${PROFILE_MAX_BYTES} byte budget: while it is ` +
    `over budget a replace may shrink it as far as it likes, but only if it sheds at least ` +
    `${profileShrinkFloor(bytes)} bytes in one go, and one promote carries at most ${PROFILE_PATCH_MAX_CHARS} characters`
  )
}

export function profileGrowthReason(beforeBytes: number, afterBytes: number): string {
  return (
    `profile would be ${afterBytes} bytes, over the ${PROFILE_MAX_BYTES} byte budget (it is ${beforeBytes} bytes now): ` +
    `merge sections down with mode replace first, then append — a shrinking replace has to shed at least ` +
    `${profileShrinkFloor(beforeBytes)} bytes to count`
  )
}

export function profileSectionName(section: string | undefined): ProfileSectionName {
  if (section === undefined || section === "") return PROFILE_DEFAULT_SECTION
  return isProfileSectionName(section) ? section : PROFILE_DEFAULT_SECTION
}

function diffLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

function pooled(lines: readonly string[]): Map<string, number> {
  const pool = new Map<string, number>()
  for (const line of lines) pool.set(line, (pool.get(line) ?? 0) + 1)
  return pool
}

function onlyIn(source: readonly string[], pool: Map<string, number>): string[] {
  const out: string[] = []
  for (const line of source) {
    const left = pool.get(line) ?? 0
    if (left > 0) {
      pool.set(line, left - 1)
      continue
    }
    out.push(line)
  }
  return out
}

export function profileDiff(before: string, after: string): ProfileDiff {
  const beforeLines = diffLines(before)
  const afterLines = diffLines(after)
  return {
    added: onlyIn(afterLines, pooled(beforeLines)),
    removed: onlyIn(beforeLines, pooled(afterLines)),
  }
}

function clipToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (utf8Bytes(text) <= maxBytes) return text
  let out = ""
  let used = 0
  for (const point of text) {
    const size = utf8Bytes(point)
    if (used + size > maxBytes) break
    out += point
    used += size
  }
  return out
}

export function clipProfileLines(body: string, roomChars: number, roomBytes: number): string {
  if (roomChars <= 0 || roomBytes <= 0) return ""
  const kept: string[] = []
  let chars = 0
  let bytes = 0
  for (const line of body.split("\n")) {
    const gap = kept.length === 0 ? 0 : 1
    const lineBytes = utf8Bytes(line)
    if (chars + gap + line.length <= roomChars && bytes + gap + lineBytes <= roomBytes) {
      kept.push(line)
      chars += gap + line.length
      bytes += gap + lineBytes
      continue
    }
    const tail = clipChars(line, roomChars - chars - gap)
    const fitted = clipToBytes(tail, roomBytes - bytes - gap).trimEnd()
    if (fitted !== "") kept.push(fitted)
    break
  }
  return kept.join("\n").replace(/\n+$/u, "")
}
