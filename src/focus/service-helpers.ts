import type { ActorTransitionActor } from "../kernel/focus/actor-state.ts"
import { focusChecksRefusal } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import type { ActorFocusRecord, FocusMessageRecord } from "../memory/focus-actor-ledger.ts"
import { isFocusMessageMode } from "../ports/focus-actor.ts"
import type {
  FocusActorHandle,
  FocusActorImage,
  FocusActorLimits,
  FocusActorSpec,
  FocusActorUsage,
  FocusMessageMode,
  FocusMessageSender,
  FocusSendAck,
} from "../ports/focus-actor.ts"

export const FOCUS_ACTOR_SESSION_DIR = "focus"

export const MAIN_FOCUS_NOTICE_KINDS = [
  "opened",
  "human_message",
  "waiting_human",
  "done",
  "dropped",
  "reopened",
  "answered",
  "budget_exceeded",
] as const

export type FocusNoticeKind = (typeof MAIN_FOCUS_NOTICE_KINDS)[number]

export interface FocusNotice {
  focusId: string
  kind: FocusNoticeKind
  text: string
  at: string
}

export interface FocusActorView extends ActorFocusRecord {
  activeSubagents: string[]
  usage: FocusActorUsage
  limits: FocusActorLimits
  messages: FocusMessageRecord[]
}

export type FocusActionResult =
  | { ok: true; focus: ActorFocusRecord; ack?: FocusSendAck; message?: FocusMessageRecord }
  | { ok: false; error: string }

export interface ActorBinding {
  handle: FocusActorHandle
  usage: FocusActorUsage
  unsubscribe: () => void
}

export interface TransitionOptions {
  actor: ActorTransitionActor
  checksPassed?: boolean
  questionId?: string
  reason?: string | null
  why?: string | null
  stageSummary?: string | null
  evidence?: readonly string[]
}

export const FOCUS_RESUME_PROMPT =
  "服务已重启并重新挂载本会话，请先核实当前进度并继续未完成的步骤，完成后调用 focus_submit_completion。"

export interface FocusOpenInput {
  title: string
  goal: string
  repo?: string
  cwd?: string
  checks?: readonly FocusCheck[]
  deployRequired?: boolean
  tokenBudget?: number
  maxSteps?: number
}

export interface FocusSendInput {
  focusId: string
  sender: FocusMessageSender
  text: string
  mode?: FocusMessageMode
  images?: FocusActorImage[]
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

export function optionalText(value: unknown): string | undefined {
  const text = trimmed(value)
  return text === "" ? undefined : text
}

export function positiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`)
  }
  return value
}

export function isSender(value: unknown): value is FocusMessageSender {
  return value === "main" || value === "human" || value === "system" || value === "subagent"
}

export function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

export function focusLimitsOf(record: ActorFocusRecord): FocusActorLimits {
  return {
    ...(record.tokenBudget === undefined ? {} : { maxTokens: record.tokenBudget }),
    ...(record.maxSteps === undefined ? {} : { maxSteps: record.maxSteps }),
  }
}

export function buildSpec(record: ActorFocusRecord): FocusActorSpec {
  const limits = focusLimitsOf(record)
  return {
    focusId: record.id,
    title: record.title,
    goal: record.goal,
    ...(record.repo === undefined ? {} : { repo: record.repo }),
    cwd: record.cwd,
    sessionDir: record.sessionDir,
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
    deployRequired: record.deployRequired,
  }
}

export function validationError(input: FocusOpenInput): string | undefined {
  if (trimmed(input.title) === "") return "title must be a non-empty string"
  if (trimmed(input.goal) === "") return "goal must be a non-empty string"
  return focusChecksRefusal(input.checks)
}

export function validateFocusSend(
  input: FocusSendInput,
): { ok: true; focusId: string; text: string; mode: FocusMessageMode } | { ok: false; error: string } {
  const focusId = trimmed(input.focusId)
  if (focusId === "") return fail("focusId is required")
  const text = trimmed(input.text)
  if (text === "") return fail("text must be a non-empty string")
  if (!isSender(input.sender)) return fail("sender must be main, human, system or subagent")
  const mode: FocusMessageMode = input.mode ?? "normal"
  if (!isFocusMessageMode(mode)) return fail("mode must be one of normal, steer, follow_up, redirect")
  return { ok: true, focusId, text, mode }
}
