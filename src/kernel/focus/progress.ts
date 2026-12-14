import { MAX_FOCUS_CHECKPOINT_LINE, MAX_FOCUS_STAGE_LABEL } from "./types.ts"
import type { FocusProgress, FocusStage } from "./types.ts"
import { oneLine } from "../text.ts"

export interface FocusStagePosition {
  index: number
  total: number
  title: string
}

export function focusStagePosition(item: FocusProgress): FocusStagePosition | undefined {
  const plan = item.plan ?? []
  const stage = item.stage
  if (stage === undefined || plan.length === 0) return undefined
  const at = plan.findIndex((entry) => entry.id === stage)
  if (at < 0) return undefined
  return { index: at + 1, total: plan.length, title: plan[at]?.title ?? stage }
}

export function focusProgressSuffix(item: FocusProgress): string {
  const at = focusStagePosition(item)
  const stage = at === undefined ? "" : ` stage=${at.index}/${at.total} ${clipLine(at.title, MAX_FOCUS_STAGE_LABEL)}`
  const checkpoint = item.checkpoint === undefined ? "" : ` next=${clipLine(item.checkpoint, MAX_FOCUS_CHECKPOINT_LINE)}`
  return `${stage}${checkpoint}`
}

export function focusPlanLines(item: FocusProgress): string[] {
  const plan = item.plan ?? []
  const at = focusStagePosition(item)
  const lines: string[] = []
  if (plan.length > 0) {
    lines.push(
      `计划：${plan.map((entry, index) => `${index + 1}. ${oneLine(entry.id)} ${oneLine(entry.title)}`).join(" → ")}`,
    )
  }
  if (at !== undefined) lines.push(`当前阶段：${at.index}/${at.total} ${oneLine(at.title)}`)
  const checkpoint = cleanText(item.checkpoint)
  if (checkpoint !== undefined) lines.push(`断点：${checkpoint}`)
  return lines
}

export function focusProgressChanges(before: FocusProgress, after: FocusProgress): string[] {
  const changed: string[] = []
  if (planText(before.plan) !== planText(after.plan)) changed.push("plan")
  if (before.stage !== after.stage) changed.push("stage")
  if (before.checkpoint !== after.checkpoint) changed.push("checkpoint")
  return changed
}

function planText(plan: FocusStage[] | undefined): string {
  return plan === undefined ? "" : plan.map((entry) => `${entry.id}:${entry.title}`).join("\n")
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function clipLine(value: string, max: number): string {
  const flat = oneLine(value)
  const chars = points(flat)
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat
}

function points(value: string): string[] {
  return Array.from(value)
}
