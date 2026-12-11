import { errorMessage } from "./events.ts"
import {
  applyProfilePatches,
  profileBudgetText,
  profileDiff,
  profileGrowthReason,
  profileMergeHint,
  profileOnDiskBytes,
  profileSectionName,
  type ProfileDiff,
} from "./domain-profile.ts"
import {
  PROFILE_MAX_BYTES,
  profilePath,
  readProfile,
  writeProfile,
  type ProfilePatchMode,
  type ProfileSectionName,
} from "./profile.ts"
import { PROMPT_TAIL_PROFILE_MAX_BYTES } from "./prompt-tail.ts"
import { rmSync } from "node:fs"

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
  return profileBudgetText(profileOnDiskBytes(readProfile(agentHome) ?? ""), PROMPT_TAIL_PROFILE_MAX_BYTES)
}

export function isProfileOpSnapshot(value: unknown): value is ProfileOpSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return entry.snapshot === "profile" && typeof entry.path === "string" && typeof entry.text === "string"
}

export function restoreProfileSnapshot(agentHome: string, snapshot: ProfileOpSnapshot, now: Date): void {
  if (snapshot.created === true || snapshot.text.trim() === "") {
    rmSync(profilePath(agentHome), { force: true })
    return
  }
  writeProfile(agentHome, snapshot.text, now, { allowShrink: true })
}

export function promoteToProfile(input: ProfilePromotionInput): ProfilePromotion {
  const section = profileSectionName(input.section)
  const mode = input.mode ?? "append"
  const read = input.read ?? readProfile
  const beforeText = (read(input.agentHome) ?? "").trim()
  const patched = applyProfilePatches(beforeText, [{ section, mode, text: input.text }])
  if (patched.applied === 0) {
    const why = patched.rejected.length === 0 ? "the patch changed nothing" : patched.rejected.join("; ")
    return { ok: false, reason: `profile patch refused: ${why}${profileMergeHint(beforeText)}` }
  }
  const next = patched.text.trim()
  const beforeBytes = profileOnDiskBytes(beforeText)
  const afterBytes = profileOnDiskBytes(next)
  if (afterBytes > PROFILE_MAX_BYTES && afterBytes >= beforeBytes) {
    return { ok: false, reason: profileGrowthReason(beforeBytes, afterBytes) }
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
