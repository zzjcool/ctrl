import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { charLength, clipChars } from "./events.ts"

export const PROFILE_FILENAME = "profile.md"

export const MAX_PROFILE_HISTORY = 30

export const PROFILE_HISTORY_SUFFIX = ".md"

export const PROFILE_HISTORY_DIR = "profile.history"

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

export interface WriteProfileResult {
  path: string
  history?: string
  unchanged?: boolean
}

export function profilePath(agentHome: string): string {
  return join(agentHome, PROFILE_FILENAME)
}

export function readProfile(agentHome: string): string | undefined {
  try {
    return readFileSync(profilePath(agentHome), "utf8")
  } catch {
    return undefined
  }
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

export function migrateProfileSections(parsed: ParsedProfile): ParsedProfile {
  if (parsed.sections.length > 0) return parsed
  if (parsed.preamble.trim() === "") return parsed
  return { preamble: "", sections: [{ title: PROFILE_DEFAULT_SECTION, body: parsed.preamble }] }
}

function orderProfileSections(sections: ProfileSection[]): ProfileSection[] {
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

export function applyProfilePatches(current: string, patches: unknown): ProfilePatchResult {
  const drafts = Array.isArray(patches) ? patches : []
  const parsed = parseProfileSections(current)
  const migratedFromLegacy = parsed.sections.length === 0 && parsed.preamble.trim() !== ""
  const migrated = migrateProfileSections(parsed)
  const sections = orderProfileSections(migrated.sections.map((section) => ({ title: section.title, body: section.body })))
  const rejected: string[] = []
  let applied = 0
  for (const draft of drafts) {
    const outcome = patchOne(draft, sections, migratedFromLegacy)
    if (outcome.rejected !== undefined) {
      rejected.push(outcome.rejected)
      continue
    }
    applied += 1
  }
  if (applied === 0) return { text: current, applied: 0, rejected }
  const next = renderProfileSections({ preamble: migrated.preamble, sections: orderProfileSections(sections) })
  if (next.trim() === "") {
    rejected.push("refused: every section would be emptied")
    return { text: current, applied: 0, rejected }
  }
  const before = charLength(current.trim())
  const after = charLength(next)
  if (before >= PROFILE_SHRINK_GUARD_CHARS && after < before * PROFILE_SHRINK_GUARD_RATIO) {
    rejected.push(`refused: ${before} characters would shrink to ${after}`)
    return { text: current, applied: 0, rejected }
  }
  return { text: next, applied, rejected }
}

function patchOne(
  draft: unknown,
  sections: ProfileSection[],
  migratedFromLegacy: boolean,
): { rejected?: string } {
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
  let target = sections.find((section) => section.title === rawSection)
  if (target === undefined) {
    target = { title: rawSection, body: "" }
    sections.push(target)
  }
  if (
    mode === "replace" &&
    migratedFromLegacy &&
    rawSection === PROFILE_DEFAULT_SECTION &&
    charLength(target.body) >= PROFILE_SHRINK_GUARD_CHARS &&
    charLength(text) < charLength(target.body) * PROFILE_SHRINK_GUARD_RATIO
  ) {
    return { rejected: `refused: replacing migrated ${rawSection} would shrink ${charLength(target.body)} to ${charLength(text)}` }
  }
  target.body = mode === "replace" ? text : target.body === "" ? text : `${target.body}\n${text}`
  return {}
}

export function writeProfile(
  agentHome: string,
  text: string,
  now: Date = new Date(),
  opts: { allowShrink?: boolean } = {},
): WriteProfileResult {
  const body = text.trim()
  if (body === "") throw new Error("profile text must be a non-empty string")
  const file = profilePath(agentHome)
  const current = readProfile(agentHome)
  if (current !== undefined && current.trim() === body) return { path: file, unchanged: true }
  if (current !== undefined && opts.allowShrink !== true) {
    const before = Array.from(current.trim()).length
    const after = Array.from(body).length
    if (before >= PROFILE_SHRINK_GUARD_CHARS && after < before * PROFILE_SHRINK_GUARD_RATIO) {
      throw new Error(
        `profile rewrite refused: ${before} characters would shrink to ${after}, ` +
          `more than half of a profile worth keeping`,
      )
    }
  }
  const history = stashProfileHistory(agentHome, current, now)
  mkdirSync(agentHome, { recursive: true })
  const staged = join(agentHome, `.${PROFILE_FILENAME}.${process.pid}.${Math.floor(Math.random() * 1_000_000)}.tmp`)
  try {
    writeFileSync(staged, `${body}\n`)
    renameSync(staged, file)
  } catch (error) {
    discard(staged)
    if (history !== undefined) discard(history)
    throw error
  }
  trimProfileHistory(agentHome, MAX_PROFILE_HISTORY)
  return history === undefined ? { path: file } : { path: file, history }
}

function discard(target: string): void {
  try {
    rmSync(target, { force: true, recursive: true })
  } catch {

  }
}

function stashProfileHistory(agentHome: string, current: string | undefined, now: Date): string | undefined {
  if (current === undefined) return undefined
  const dir = join(agentHome, PROFILE_HISTORY_DIR)
  try {
    mkdirSync(dir, { recursive: true })
    const history = nextProfileHistoryPath(dir, now)
    writeFileSync(history, current)
    return history
  } catch {
    return undefined
  }
}

function nextProfileHistoryPath(dir: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "")
  let candidate = join(dir, `${stamp}${PROFILE_HISTORY_SUFFIX}`)
  for (let attempt = 1; existsSync(candidate) && attempt <= 1_000; attempt += 1) {
    candidate = join(dir, `${stamp}_${String(attempt).padStart(4, "0")}${PROFILE_HISTORY_SUFFIX}`)
  }
  return candidate
}

export function trimProfileHistory(agentHome: string, keep: number = MAX_PROFILE_HISTORY): string[] {
  const dir = join(agentHome, PROFILE_HISTORY_DIR)
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(PROFILE_HISTORY_SUFFIX))
      .sort()
  } catch {
    return []
  }
  const limit = Math.max(1, Math.floor(keep))
  if (names.length <= limit) return []
  const newest = names[names.length - 1]
  const removed: string[] = []
  for (const name of names.slice(0, names.length - limit)) {
    if (name === newest) continue
    try {
      rmSync(join(dir, name), { force: true })
      removed.push(name)
    } catch {

    }
  }
  return removed
}
