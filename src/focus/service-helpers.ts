import { existsSync } from "node:fs"
import type { ActorTransitionActor } from "../kernel/focus/actor-state.ts"
import { focusChecksRefusal, focusCheckText } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import type { BlockedRef } from "../kernel/focus/types.ts"
import { appendFocusMessage, listFocusMessages } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord, FocusMessageRecord } from "../memory/focus-actor-ledger.ts"
import { createQuestion as createQuestionRow } from "../memory/questions.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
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
  "review",
  "error",
  "blocked_user",
  "stalled",
] as const

export type FocusNoticeKind = (typeof MAIN_FOCUS_NOTICE_KINDS)[number]

export interface FocusNotice {
  focusId: string
  kind: FocusNoticeKind
  text: string
  at: string
  questionId?: string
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
  deliverable?: string
  evidence?: readonly string[]
  blockedBy?: BlockedRef[] | null
}

export const FOCUS_RESUME_PROMPT =
  "服务已重启并重新挂载本会话，请先核实当前进度并继续未完成的步骤，完成后调用 focus_submit_completion（带上 deliverable 交付产物）。"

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

export interface FocusUpdateInput {
  focusId: string
  title?: string
  goal?: string
  checks?: readonly FocusCheck[]
  deployRequired?: boolean
  repo?: string | null
  tokenBudget?: number | null
  maxSteps?: number | null
  reopen?: boolean
  note?: string
  sender?: FocusMessageSender
}

export interface FocusSendInput {
  focusId: string
  sender: FocusMessageSender
  text: string
  mode?: FocusMessageMode
  reopen?: boolean
  images?: FocusActorImage[]
}

export type FocusQuestionCreator = (
  input: { focusId: string; question: string; options?: string[] },
) => Promise<{ questionId: string }> | { questionId: string }

export async function resolveFocusQuestion(
  db: MemoryDb,
  createQuestion: FocusQuestionCreator | undefined,
  focusId: string,
  input: { question: string; options?: string[] },
): Promise<{ questionId: string }> {
  if (createQuestion !== undefined) {
    return await Promise.resolve(
      createQuestion({
        focusId,
        question: input.question,
        ...(input.options === undefined ? {} : { options: input.options }),
      }),
    )
  }
  const created = createQuestionRow(db, {
    text: input.question,
    focusId,
    ...(input.options === undefined ? {} : { options: input.options }),
  })
  return { questionId: created.id }
}

export function isInterruptedFocus(db: MemoryDb, record: ActorFocusRecord): boolean {
  if (existsSync(record.sessionDir)) return true
  return listFocusMessages(db, record.id, 1).length > 0
}

export async function resumeInterruptedFocus(
  db: MemoryDb,
  record: ActorFocusRecord,
  handle: FocusActorHandle,
  nowIso: string,
): Promise<void> {
  if (!isInterruptedFocus(db, record)) return
  const stored = appendFocusMessage(db, {
    focusId: record.id,
    sender: "system",
    mode: "normal",
    text: FOCUS_RESUME_PROMPT,
    now: nowIso,
  })
  try {
    await handle.send({ id: stored.id, sender: "system", mode: "normal", text: stored.text, at: stored.createdAt })
  } catch {

  }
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

function checksSummary(record: ActorFocusRecord): string {
  if (record.checks.length === 0) return "无机器检查（完成后需要人工确认）"
  return record.checks.map((check) => focusCheckText(check)).join("；")
}

export function buildFocusSystemPrompt(record: ActorFocusRecord): string {
  return [
    "[Focus 角色协议]",
    `你是 Focus Agent ${record.id}，标题：${record.title}。`,
    `工作目录：${record.cwd}${record.repo === undefined ? "" : `（仓库 ${record.repo}）`}。`,
    `目标：${record.goal}`,
    `验收检查：${checksSummary(record)}；deployRequired=${String(record.deployRequired)}。`,
    "执行协议：",
    "1. 推进过程中用 focus_report_progress 更新简洁阶段摘要；需要干重活或改仓时可并发派 worker（统一 Worker 类型，readOnly=true 只有只读工具用于侦察/审查，不再区分 Scout）：dispatch_workers({tasks:[...]}) 一条消息并发起 N 个（各自独立 git worktree，互不踩），或 dispatch_subagent 派单个；随后用 subagent_wait 等它们跑完拿到每个 worker 的结果摘要，用 subagent_status / subagent_stop 管理。",
    "2. 只要遇到必须由人类拍板、确认方案或补充凭证的阻塞，必须调用 focus_ask_user（提供清晰问题和 2~3 个选项），把任务阻塞在「等你处理」并等待用户回答。",
    "3. 完成目标并自查无误后，必须调用 focus_submit_completion 提交底座机器验收，并在 deliverable 里写清交付产物（做了什么 + 产物/结果是什么：文件、路径、commit、报告链接等），不要只输出一段总结文本就停下。",
    "Code Mode：可以用 codemode 工具写一段 JS，用 tools.<name>(args) 批量/并发调用本会话已有的工具（如 Promise.allSettled），只有片段输出会返回到上下文。",
    "共享记忆：需要过去的经验时先 recall 共享记忆库；值得跨会话记住的事实、决策、技能或教训用 remember 写下，来源会记成 focus:<id>。",
  ].join("\n")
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
    systemPrompt: buildFocusSystemPrompt(record),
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
