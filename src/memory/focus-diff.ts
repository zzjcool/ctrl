import type { FocusItem } from "../kernel/focus/types.ts"
import { focusChecksJson } from "../kernel/focus/checks.ts"
import { blockedByJson, evidenceJson } from "./focus-row.ts"
import { focusProgressChanges } from "./focus-progress.ts"

export function focusFieldDiff(before: FocusItem, after: FocusItem): string[] {
  const changed: string[] = []
  if (before.text !== after.text) changed.push("text")
  if (before.title !== after.title) changed.push("title")
  if (before.state !== after.state) changed.push("state")
  if (before.accept !== after.accept) changed.push("accept")
  if (focusChecksJson(before.checks) !== focusChecksJson(after.checks)) changed.push("checks")
  if (before.why !== after.why) changed.push("why")
  if (before.reason !== after.reason) changed.push("reason")
  if (before.key !== after.key) changed.push("key")
  if (before.parent !== after.parent) changed.push("parent")
  if (before.kind !== after.kind) changed.push("kind")
  if (before.dispatchKind !== after.dispatchKind) changed.push("dispatch_kind")
  if (before.repo !== after.repo) changed.push("repo")
  if (before.schedule !== after.schedule) changed.push("schedule")
  if (evidenceJson(before.evidence ?? []) !== evidenceJson(after.evidence ?? [])) changed.push("evidence")
  if (blockedByJson(before.blockedBy ?? []) !== blockedByJson(after.blockedBy ?? [])) changed.push("blocked_by")
  changed.push(...focusProgressChanges(before, after))
  return changed
}

