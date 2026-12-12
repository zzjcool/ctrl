import type { FocusRevision } from "../memory/focus.ts"

export interface RevisionDeps {
  listRevisions?: (focusId: string) => FocusRevision[]
  bindRevisions?: (focusId: string, jobId: string, revisionIds: readonly string[]) => void
}

export function pendingRevisionIds(revisions: readonly FocusRevision[]): string[] {
  return revisions.filter((revision) => revision.status === "pending").map((revision) => revision.id)
}

export function revisionsFor(
  deps: RevisionDeps,
  focusId: string,
  log: (line: string) => void,
): FocusRevision[] {
  const read = deps.listRevisions
  if (read === undefined) return []
  try {
    return read(focusId)
  } catch (error) {
    log(`scheduler could not read the revisions of ${focusId}: ${message(error)}`)
    return []
  }
}

export function bindRevisions(
  deps: RevisionDeps,
  focusId: string,
  jobId: string,
  revisionIds: readonly string[],
  log: (line: string) => void,
): void {
  const bind = deps.bindRevisions
  if (bind === undefined || revisionIds.length === 0) return
  try {
    bind(focusId, jobId, revisionIds)
  } catch (error) {
    log(`scheduler could not bind the revisions of ${focusId} to ${jobId}: ${message(error)}`)
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
