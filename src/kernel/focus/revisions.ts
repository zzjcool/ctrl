export const FOCUS_REVISION_KINDS = ["append", "redirect"] as const

export type FocusRevisionKind = (typeof FOCUS_REVISION_KINDS)[number]

export const FOCUS_REVISION_STATUSES = ["pending", "steered", "consumed", "superseded"] as const

export type FocusRevisionStatus = (typeof FOCUS_REVISION_STATUSES)[number]

export interface FocusRevision {
  id: string
  focusId: string
  seq?: number
  kind: FocusRevisionKind
  text: string
  status: FocusRevisionStatus
  deliveredJobId?: string
  createdAt: string
  consumedAt?: string
}

export const OPEN_FOCUS_REVISION_STATUSES: readonly FocusRevisionStatus[] = ["pending", "steered"]

export const MAX_FOCUS_REVISION_TEXT = 2000

export function isFocusRevisionKind(value: unknown): value is FocusRevisionKind {
  return typeof value === "string" && (FOCUS_REVISION_KINDS as readonly string[]).includes(value)
}

export function isFocusRevisionStatus(value: unknown): value is FocusRevisionStatus {
  return typeof value === "string" && (FOCUS_REVISION_STATUSES as readonly string[]).includes(value)
}

export function revisionText(raw: string): string {
  const flat = raw.trim()
  return flat.length > MAX_FOCUS_REVISION_TEXT ? flat.slice(0, MAX_FOCUS_REVISION_TEXT) : flat
}

export function opensFocusRevision(revision: FocusRevision): boolean {
  return revision.status === "pending" || revision.status === "steered"
}

export function steerFocusRevision(revision: FocusRevision, jobId: string): FocusRevision | undefined {
  if (revision.status !== "pending") return undefined
  return { ...revision, status: "steered", deliveredJobId: jobId, consumedAt: undefined }
}

export function consumeFocusRevision(
  revision: FocusRevision,
  jobId: string,
  now: Date,
): FocusRevision | undefined {
  if (revision.status !== "pending" && revision.status !== "steered") return undefined
  if (revision.status === "steered" && revision.deliveredJobId !== undefined && revision.deliveredJobId !== jobId) {
    return undefined
  }
  return { ...revision, status: "consumed", deliveredJobId: jobId, consumedAt: now.toISOString() }
}

export function requeueFocusRevision(revision: FocusRevision, jobId: string): FocusRevision | undefined {
  if (revision.status !== "steered") return undefined
  if (revision.deliveredJobId !== jobId) return undefined
  return { ...revision, status: "pending", deliveredJobId: undefined, consumedAt: undefined }
}

export function pendingFocusRevisionCount(revisions: readonly FocusRevision[]): number {
  return revisions.filter((revision) => revision.status === "pending").length
}
