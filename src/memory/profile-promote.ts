import { errorMessage } from "./events.ts"
import {
  PROFILE_DEFAULT_SECTION,
  PROFILE_MAX_BYTES,
  PROFILE_PATCH_MAX_CHARS,
  PROFILE_SHRINK_GUARD_RATIO,
  applyProfilePatches,
  parseProfileSections,
  profilePath,
  readProfile,
  writeProfile,
  type ProfilePatchMode,
} from "./profile.ts"

export interface ProfileDiff {
  added: string[]
  removed: string[]
}

export interface ProfileOpSnapshot {
  path: string
  bytes: number
  section: string | null
  mode: string | null
  text: string
  created?: boolean
  diff?: ProfileDiff
}

export interface ProfilePromotionInput {
  agentHome: string
  section?: string
  mode?: ProfilePatchMode
  text: string
  now: Date
}

export type ProfilePromotion =
  | {
      ok: true
      path: string
      bytes: number
      overBudget: boolean
      diff: ProfileDiff
      before: ProfileOpSnapshot
      after: ProfileOpSnapshot
    }
  | { ok: false; reason: string }

export function profileBytes(text: string): number {
  return Buffer.byteLength(text, "utf8")
}

export function profileBudgetLine(agentHome: string): string {
  const bytes = profileBytes((readProfile(agentHome) ?? "").trim())
  const head = `profile.md is ${bytes} of ${PROFILE_MAX_BYTES} bytes`
  if (bytes <= PROFILE_MAX_BYTES) return head
  return `${head} — ${bytes - PROFILE_MAX_BYTES} over budget: merge sections down with mode replace before appending`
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

export function isProfileOpSnapshot(value: unknown): value is ProfileOpSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return typeof entry.path === "string" && typeof entry.text === "string" && typeof entry.bytes === "number"
}

function mergeHint(current: string): string {
  const bytes = profileBytes(current)
  if (bytes <= PROFILE_MAX_BYTES) return ""
  const total = Array.from(current).length
  const largest = parseProfileSections(current)
    .sections.map((section) => Array.from(section.body).length)
    .reduce((left, right) => Math.max(left, right), 0)
  const minimum = Math.max(0, largest - Math.floor(total * PROFILE_SHRINK_GUARD_RATIO))
  if (minimum <= PROFILE_PATCH_MAX_CHARS) return ""
  return (
    `; profile.md is ${bytes} bytes, over the ${PROFILE_MAX_BYTES} byte budget, and its largest section holds ` +
    `${largest} of ${total} characters: shrinking it past the shrink guard takes a replacement of at least ` +
    `${minimum} characters, more than the ${PROFILE_PATCH_MAX_CHARS} one promote carries`
  )
}

export function promoteToProfile(input: ProfilePromotionInput): ProfilePromotion {
  const section = input.section === undefined || input.section === "" ? PROFILE_DEFAULT_SECTION : input.section
  const mode = input.mode ?? "append"
  const current = readProfile(input.agentHome) ?? ""
  const beforeText = current.trim()
  const patched = applyProfilePatches(current, [{ section, mode, text: input.text }])
  if (patched.applied === 0) {
    const why = patched.rejected.length === 0 ? "the patch changed nothing" : patched.rejected.join("; ")
    return { ok: false, reason: `profile patch refused: ${why}${mergeHint(beforeText)}` }
  }
  const next = patched.text.trim()
  const beforeBytes = profileBytes(beforeText)
  const afterBytes = profileBytes(next)
  if (afterBytes > PROFILE_MAX_BYTES && afterBytes >= beforeBytes) {
    return {
      ok: false,
      reason:
        `profile would be ${afterBytes} bytes, over the ${PROFILE_MAX_BYTES} byte budget (it is ${beforeBytes} bytes now): ` +
        `merge sections down with mode replace first, then append`,
    }
  }
  try {
    writeProfile(input.agentHome, next, input.now)
  } catch (error) {
    return { ok: false, reason: `profile write failed: ${errorMessage(error)}` }
  }
  const path = profilePath(input.agentHome)
  const diff = profileDiff(beforeText, next)
  return {
    ok: true,
    path,
    bytes: afterBytes,
    overBudget: afterBytes > PROFILE_MAX_BYTES,
    diff,
    before: {
      path,
      bytes: beforeBytes,
      section,
      mode,
      text: beforeText,
      ...(beforeText === "" ? { created: true } : {}),
    },
    after: { path, bytes: afterBytes, section, mode, text: next, diff },
  }
}
