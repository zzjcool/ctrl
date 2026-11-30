import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { markMergeReverted } from "./merge-audit.ts"
import { getProposal, updateProposal } from "./proposals.ts"
import { errorMessage } from "../selfedit/git.ts"

export const POST_BOOT_MARKER = "post-boot-failed"

export const REJECTED_MARKER = "post-boot-failed.rejected"

export const POST_BOOT_REASONS = ["post_boot_failed", "experience_failed", "post_boot_experience_failed"] as const

export type PostBootReason = (typeof POST_BOOT_REASONS)[number]

export const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/

export const POST_BOOT_MATCH_LIMIT = 2

export interface PostBootMarker {
  sha: string
  reason: PostBootReason
  note: string
}

export interface PostBootFailure extends PostBootMarker {
  path: string
  proposalId?: string
  revertedAt?: string
}

export interface PostBootFailureOptions {
  db?: DatabaseSync
  agentHome?: string
  root?: string
  warn?: (message: string) => void
  now?: () => Date
}

export function postBootMarkerPaths(opts: { agentHome?: string; root?: string }): string[] {
  const paths: string[] = []
  for (const dir of [opts.agentHome, opts.root]) {
    if (dir === undefined || dir.trim() === "") continue
    const path = join(dir, POST_BOOT_MARKER)
    if (!paths.includes(path)) paths.push(path)
  }
  return paths
}

export function rejectedMarkerPath(markerPath: string): string {
  return join(dirname(markerPath), REJECTED_MARKER)
}

export function parsePostBootMarker(text: string): PostBootMarker | undefined {
  const fields = text.trim().split(/\s+/).filter((field) => field !== "")
  const first = fields[0] ?? ""
  const prefix = POST_BOOT_REASONS.find((reason) => reason === first)
  const sha = (prefix === undefined ? first : fields[1] ?? "").toLowerCase()
  if (!COMMIT_SHA_PATTERN.test(sha)) return undefined
  const rest = prefix === undefined ? fields.slice(1) : fields.slice(2)
  return { sha, reason: prefix ?? "post_boot_failed", note: rest.join(" ") }
}

export function markerLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

interface Landed {
  id: string
  revertedAt: string
}

export function consumePostBootFailure(opts: PostBootFailureOptions): PostBootFailure[] {
  const warn = opts.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
  const now = (): string => (opts.now?.() ?? new Date()).toISOString()
  const consumed: PostBootFailure[] = []
  for (const path of postBootMarkerPaths(opts)) {
    if (!existsSync(path)) continue
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch (error) {
      warn(`could not read the post-boot failure marker ${path}: ${errorMessage(error)} — keeping it for the next boot`)
      continue
    }
    const lines = markerLines(text)
    if (lines.length === 0) {
      removeMarker(path, warn)
      continue
    }
    if (opts.db === undefined) {
      warn(`no memory database — keeping the post-boot failure marker ${path} for the next boot`)
      continue
    }
    const at = now()
    const rejected: string[] = []
    const unlanded: string[] = []
    for (const line of lines) {
      const marker = parsePostBootMarker(line)
      if (marker === undefined) {
        rejected.push(line)
        continue
      }
      const landed = markFailed(opts.db, marker, warn, at)
      if (landed === undefined) {
        unlanded.push(line)
        continue
      }
      consumed.push({ path, ...marker, proposalId: landed.id, revertedAt: landed.revertedAt })
    }
    if (rejected.length > 0 && !archiveRejected(path, rejected, warn)) {
      unlanded.push(...rejected)
    }
    if (unlanded.length === 0) removeMarker(path, warn)
    else keepMarker(path, unlanded, warn)
  }
  return consumed
}

function markFailed(
  db: DatabaseSync,
  marker: PostBootMarker,
  warn: (message: string) => void,
  at: string,
): Landed | undefined {
  let rows: Array<Record<string, unknown>>
  try {
    rows = db
      .prepare(
        "SELECT id, merged_commit FROM proposals WHERE status = 'applied' AND (" +
          "merged_commit = ? OR (length(merged_commit) >= 7 AND ? LIKE merged_commit || '%') OR merged_commit LIKE ? || '%'" +
          ") ORDER BY applied_at DESC, created_at DESC, id DESC LIMIT ?",
      )
      .all(marker.sha, marker.sha, marker.sha, POST_BOOT_MATCH_LIMIT) as Array<Record<string, unknown>>
  } catch (error) {
    warn(`could not look up the applied proposal for ${marker.sha}: ${errorMessage(error)} — keeping the marker`)
    return undefined
  }
  if (rows.length === 0) {
    warn(
      `the post-boot failure names ${marker.sha}, but no applied proposal has that merged commit (exact or prefix) — keeping the marker`,
    )
    return undefined
  }
  if (rows.length > 1) {
    warn(
      `the post-boot failure names ${marker.sha}, but ${rows.length} applied proposals match that merged commit — ambiguous, keeping the marker`,
    )
    return undefined
  }
  const row = rows[0] as Record<string, unknown>
  const id = typeof row.id === "string" && row.id !== "" ? row.id : undefined
  if (id === undefined) {
    warn(`the post-boot failure names ${marker.sha}, but the matched row has no id — keeping the marker`)
    return undefined
  }
  const mergedCommit = typeof row.merged_commit === "string" && row.merged_commit !== "" ? row.merged_commit : undefined
  const reverted = mergedCommit ?? marker.sha
  try {
    const current = getProposal(db, id)
    const error = [current?.error, `reverted ${reverted}`, marker.note]
      .filter((part): part is string => part !== undefined && part.trim() !== "")
      .join("; ")
    updateProposal(db, id, {
      status: "failed",
      reason: marker.reason,
      revertedAt: at,
      mergedCommit: null,
      appliedAt: null,
      ...(error !== "" ? { error } : {}),
    })
  } catch (caught) {
    warn(`could not mark proposal ${id} as failed after the post-boot check: ${errorMessage(caught)} — keeping the marker`)
    return undefined
  }
  try {
    markMergeReverted(db, reverted, at)
  } catch (caught) {
    warn(`could not record the revert of ${reverted} in the merge audit: ${errorMessage(caught)}`)
  }
  warn(`proposal ${id} failed the post-boot check (${marker.reason}) — marked failed, its merged commit was cleared`)
  return { id, revertedAt: at }
}

function archiveRejected(markerPath: string, lines: string[], warn: (message: string) => void): boolean {
  const target = rejectedMarkerPath(markerPath)
  try {
    writeFileSync(target, `${lines.join("\n")}\n`, { flag: "a" })
  } catch (error) {
    warn(`could not archive ${lines.length} unparseable post-boot marker line(s) to ${target}: ${errorMessage(error)}`)
    return false
  }
  for (const line of lines) {
    warn(`archiving the unparseable post-boot marker line "${oneLine(line, 120)}" to ${target}`)
  }
  return true
}

function keepMarker(path: string, lines: string[], warn: (message: string) => void): void {
  try {
    writeFileSync(path, `${lines.join("\n")}\n`)
  } catch (error) {
    warn(`could not rewrite the post-boot failure marker ${path}: ${errorMessage(error)}`)
  }
}

function removeMarker(path: string, warn: (message: string) => void): void {
  try {
    rmSync(path, { force: true })
  } catch (error) {
    warn(`could not remove the post-boot failure marker ${path}: ${errorMessage(error)}`)
  }
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max) : flat
}
