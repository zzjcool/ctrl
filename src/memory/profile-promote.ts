import { errorMessage } from "./events.ts"
import {
  PROFILE_DEFAULT_SECTION,
  PROFILE_MAX_BYTES,
  PROFILE_PATCH_MAX_CHARS,
  applyProfilePatches,
  isProfileSectionName,
  profileOnDiskBytes,
  profilePath,
  profileShrinkFloor,
  readProfile,
  writeProfile,
  type ProfilePatchMode,
  type ProfileSectionName,
} from "./profile.ts"
import { PROMPT_TAIL_PROFILE_MAX_BYTES } from "./prompt-tail.ts"
import { rmSync } from "node:fs"

interface ProfileDiff {
  added: string[]
  removed: string[]
}

export interface ProfileOpSnapshot {
  snapshot: "profile"
  path: string
  bytes: number
  section: ProfileSectionName | null
  mode: ProfilePatchMode | null
  text: string
  created?: boolean
  diff?: { added: string[]; removed: string[] }
}

interface ProfilePromotionInput {
  agentHome: string
  section?: string
  mode?: ProfilePatchMode
  text: string
  now: Date
  stagingId?: () => string
  read?: (agentHome: string) => string | undefined
}

interface ProfilePromotionFields {
  path: string
  bytes: number
  overBudget: boolean
}

type ProfilePromotion =
  | ({ ok: true; unchanged: true } & ProfilePromotionFields)
  | ({
      ok: true
      unchanged: false
      diff: ProfileDiff
      before: ProfileOpSnapshot
      after: ProfileOpSnapshot
    } & ProfilePromotionFields)
  | { ok: false; reason: string }

export function profileBudgetLine(agentHome: string): string {
  const bytes = profileOnDiskBytes(readProfile(agentHome) ?? "")
  const head =
    `profile.md is ${bytes} of ${PROFILE_MAX_BYTES} bytes and the prompt tail injects at most ` +
    `${PROMPT_TAIL_PROFILE_MAX_BYTES} bytes of it`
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

function profileDiff(before: string, after: string): ProfileDiff {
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
  return entry.snapshot === "profile" && typeof entry.path === "string" && typeof entry.text === "string"
}

function mergeHint(current: string): string {
  const bytes = profileOnDiskBytes(current)
  if (bytes <= PROFILE_MAX_BYTES) return ""
  return (
    `; profile.md is ${bytes} bytes, ${bytes - PROFILE_MAX_BYTES} over the ${PROFILE_MAX_BYTES} byte budget: while it is ` +
    `over budget a replace may shrink it as far as it likes, but only if it sheds at least ` +
    `${profileShrinkFloor(bytes)} bytes in one go, and one promote carries at most ${PROFILE_PATCH_MAX_CHARS} characters`
  )
}

function growthReason(beforeBytes: number, afterBytes: number): string {
  return (
    `profile would be ${afterBytes} bytes, over the ${PROFILE_MAX_BYTES} byte budget (it is ${beforeBytes} bytes now): ` +
    `merge sections down with mode replace first, then append — a shrinking replace has to shed at least ` +
    `${profileShrinkFloor(beforeBytes)} bytes to count`
  )
}

function sectionOf(section: string | undefined): ProfileSectionName {
  if (section === undefined || section === "") return PROFILE_DEFAULT_SECTION
  return isProfileSectionName(section) ? section : PROFILE_DEFAULT_SECTION
}

export function restoreProfileSnapshot(agentHome: string, snapshot: ProfileOpSnapshot, now: Date): void {
  if (snapshot.created === true || snapshot.text.trim() === "") {
    rmSync(profilePath(agentHome), { force: true })
    return
  }
  writeProfile(agentHome, snapshot.text, now, { allowShrink: true })
}

export function promoteToProfile(input: ProfilePromotionInput): ProfilePromotion {
  const section = sectionOf(input.section)
  const mode = input.mode ?? "append"
  const read = input.read ?? readProfile
  const beforeText = (read(input.agentHome) ?? "").trim()
  const patched = applyProfilePatches(beforeText, [{ section, mode, text: input.text }])
  if (patched.applied === 0) {
    const why = patched.rejected.length === 0 ? "the patch changed nothing" : patched.rejected.join("; ")
    return { ok: false, reason: `profile patch refused: ${why}${mergeHint(beforeText)}` }
  }
  const next = patched.text.trim()
  const beforeBytes = profileOnDiskBytes(beforeText)
  const afterBytes = profileOnDiskBytes(next)
  if (afterBytes > PROFILE_MAX_BYTES && afterBytes >= beforeBytes) {
    return { ok: false, reason: growthReason(beforeBytes, afterBytes) }
  }
  const path = profilePath(input.agentHome)
  const settled = (read(input.agentHome) ?? "").trim()
  if (settled !== beforeText) {
    return {
      ok: false,
      reason:
        `profile.md changed underneath this promotion: this step was computed on ${beforeBytes} bytes and the file holds ` +
        `${profileOnDiskBytes(settled)} bytes now, so writing it would drop that text: read the profile again and retry`,
    }
  }
  const diff = profileDiff(beforeText, next)
  if (diff.added.length === 0 && diff.removed.length === 0) {
    return { ok: true, unchanged: true, path, bytes: beforeBytes, overBudget: beforeBytes > PROFILE_MAX_BYTES }
  }
  try {
    const written = writeProfile(
      input.agentHome,
      next,
      input.now,
      input.stagingId === undefined ? {} : { stagingId: input.stagingId },
    )
    if (written.unchanged === true) {
      return { ok: true, unchanged: true, path, bytes: beforeBytes, overBudget: beforeBytes > PROFILE_MAX_BYTES }
    }
  } catch (error) {
    return { ok: false, reason: `profile write failed: ${errorMessage(error)}` }
  }
  return {
    ok: true,
    unchanged: false,
    path,
    bytes: afterBytes,
    overBudget: afterBytes > PROFILE_MAX_BYTES,
    diff,
    before: {
      snapshot: "profile",
      path,
      bytes: beforeBytes,
      section,
      mode,
      text: beforeText,
      ...(beforeText === "" ? { created: true } : {}),
    },
    after: { snapshot: "profile", path, bytes: afterBytes, section, mode, text: next, diff },
  }
}
