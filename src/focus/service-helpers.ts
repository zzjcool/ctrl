import { existsSync } from "node:fs"
import type { ActorTransitionActor } from "../kernel/focus/actor-state.ts"
import { REPORT_ONLY_CHECKS_SUMMARY, focusChecksRefusal, focusCheckText } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { FOCUS_DEPENDS_ON_LIMIT, FOCUS_DEPENDS_ON_MAX, FOCUS_DEPENDS_ON_MAX_HARD } from "../kernel/focus/dependencies.ts"
import { FOCUS_KEY_LIMIT, FOCUS_KEY_MAX, FOCUS_KEY_MAX_HARD, focusKeySlugFull } from "../kernel/focus/rules.ts"
import { FOCUS_TITLE_LIMIT, MAX_FOCUS_TITLE, MAX_FOCUS_TITLE_HARD } from "../kernel/focus/state.ts"
import { limitExceededMessage } from "../shared/limits.ts"
import { explicitRoleMachines, remoteMachineIds } from "../shared/role-machines.ts"
import type { BlockedRef } from "../kernel/focus/types.ts"
import { appendFocusMessage, getActorFocus, listFocusMessages, updateActorFocusProgress, updateActorFocusStage } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord, FocusMessageRecord } from "../memory/focus-actor-ledger.ts"
import { createQuestion as createQuestionRow } from "../memory/questions.ts"
import { focusPersistedSteps } from "../memory/llm-requests.ts"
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
import { getIntSetting } from "../settings/settings.ts"
import type { Role } from "../shared/role-types.ts"
import { FOCUS_CODEMODE_AND_BATCH_GUIDANCE } from "../shared/batch-prompt.ts"
import { FOCUS_WORKER_BATCH_LIMIT } from "./tools.ts"
import {
  applyFocusStage,
  focusStageResult,
  FOCUS_OPEN_STAGES_REQUIRED,
  FOCUS_STAGE_MAX_NAME_LENGTH,
  FOCUS_STAGE_MAX_STAGES,
  FOCUS_STAGE_MIN_STAGES,
  validateFocusStageList,
} from "./stage.ts"
import type { FocusStageInput, FocusStageResult } from "./stage.ts"
import { machinePromptBlock, machineMessageLines, machineSpecFields } from "./machine-prompts.ts"

export const FOCUS_ACTOR_SESSION_DIR = "focus"

export const FOCUS_PROTOCOL_VERSION = 2

export const MAIN_FOCUS_NOTICE_KINDS = [
  "opened",
  "queued",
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
  evidence?: string[]
}

export interface FocusErrorDiagnostic {
  message: string
  cause?: string
  phase?: string
  lastStep?: string
  retryable?: boolean
  retried?: boolean
  errorName?: string
  stack?: string
  logPath?: string
  sessionDir?: string
  messageId?: string
  mode?: string
}

export interface FocusActorView extends ActorFocusRecord {
  activeSubagents: string[]
  usage: FocusActorUsage
  limits: FocusActorLimits
  messages: FocusMessageRecord[]
  queuePosition?: number
  waitingOn?: string[]
  lastError?: FocusErrorDiagnostic
}

export type FocusActionResult =
  | { ok: true; focus: ActorFocusRecord; ack?: FocusSendAck; message?: FocusMessageRecord }
  | { ok: false; error: string }

export interface ActorBinding {
  handle: FocusActorHandle
  usage: FocusActorUsage
  stepOffset?: number
  unsubscribe: () => void
}

export function withStepOffset(usage: FocusActorUsage, offset: number): FocusActorUsage {
  if (offset <= 0) return usage
  const steps = typeof usage.steps === "number" && Number.isFinite(usage.steps) ? Math.max(0, Math.trunc(usage.steps)) : 0
  return { ...usage, steps: steps + offset }
}

export function stepBinding(handle: FocusActorHandle, focusId: string, db: MemoryDb): ActorBinding {
  const raw = handle.usage()
  const stepOffset = Math.max(0, focusPersistedSteps(db, focusId) - Math.max(0, Math.trunc(raw.steps)))
  return { handle, usage: withStepOffset(raw, stepOffset), stepOffset, unsubscribe: () => undefined }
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
  stages: readonly string[]
  role?: string
  machine?: string
  key?: string
  dependsOn?: readonly string[]
  triggerId?: string
  triggerName?: string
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
  stages?: readonly string[]
  dependsOn?: readonly string[]
  cwd?: string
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
  stages?: readonly string[]
  images?: FocusActorImage[]
}

type FocusQuestionCreator = (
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

function isInterruptedFocus(db: MemoryDb, record: ActorFocusRecord): boolean {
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
    const ack = await handle.send({ id: stored.id, sender: "system", mode: "normal", text: stored.text, at: stored.createdAt })
    if (!ack.ok) process.stderr.write(`ctrl: focus ${record.id} resume message rejected: ${ack.reason}${ack.error === undefined ? "" : `: ${ack.error}`}\n`)
  } catch (error) {
    process.stderr.write(`ctrl: focus ${record.id} resume message failed: ${errorText(error)}\n`)
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function diagnosticText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}

function diagnosticBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function diagnosticRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function buildFocusErrorDiagnostic(message: string, record: Record<string, unknown>): FocusErrorDiagnostic {
  const diagnostic: FocusErrorDiagnostic = { message }
  const cause = diagnosticText(record.cause)
  if (cause !== undefined) diagnostic.cause = cause
  const phase = diagnosticText(record.phase)
  if (phase !== undefined) diagnostic.phase = phase
  const lastStep = diagnosticText(record.lastStep)
  if (lastStep !== undefined) diagnostic.lastStep = lastStep
  const retryable = diagnosticBoolean(record.retryable)
  if (retryable !== undefined) diagnostic.retryable = retryable
  const retried = diagnosticBoolean(record.retried)
  if (retried !== undefined) diagnostic.retried = retried
  const errorName = diagnosticText(record.errorName)
  if (errorName !== undefined) diagnostic.errorName = errorName
  const stack = diagnosticText(record.stack)
  if (stack !== undefined) diagnostic.stack = stack
  const logPath = diagnosticText(record.logPath)
  if (logPath !== undefined) diagnostic.logPath = logPath
  const sessionDir = diagnosticText(record.sessionDir)
  if (sessionDir !== undefined) diagnostic.sessionDir = sessionDir
  const messageId = diagnosticText(record.messageId)
  if (messageId !== undefined) diagnostic.messageId = messageId
  const mode = diagnosticText(record.mode)
  if (mode !== undefined) diagnostic.mode = mode
  return diagnostic
}

export function focusErrorDiagnosticFromEvent(data: Record<string, unknown>): FocusErrorDiagnostic {
  const message = diagnosticText(data.message) ?? "focus actor error"
  return buildFocusErrorDiagnostic(message, data)
}

export function parseFocusErrorDiagnostic(value: unknown): FocusErrorDiagnostic | undefined {
  const record = diagnosticRecord(value)
  if (record === undefined) return undefined
  const message = diagnosticText(record.message)
  if (message === undefined) return undefined
  return buildFocusErrorDiagnostic(message, record)
}

function singleLineText(value: string): string {
  return value.replace(/\s+/gu, " ").trim()
}

function clipText(value: string, maxChars: number): string {
  const text = singleLineText(value)
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`
}

function booleanDiagnosticLabel(value: boolean | undefined): string {
  if (value === undefined) return "未知"
  return value ? "是 (true)" : "否 (false)"
}

function stackSummary(stack: string | undefined): string {
  if (stack === undefined) return "无"
  return clipText(stack, 500)
}

export function focusErrorDiagnosticMessage(diagnostic: FocusErrorDiagnostic): string {
  const lines = [
    `执行出错：${diagnostic.message}`,
    `阶段：${diagnostic.phase ?? "未知"}`,
    `最后一步：${diagnostic.lastStep ?? "未知"}`,
    `原因 cause：${diagnostic.cause ?? "未知"}`,
    `是否可重试：${booleanDiagnosticLabel(diagnostic.retryable)}`,
    `是否已重试：${booleanDiagnosticLabel(diagnostic.retried)}`,
    `错误类型：${diagnostic.errorName ?? "未知"}`,
    `会话日志 logPath：${diagnostic.logPath ?? "未知"}`,
    `栈摘要：${stackSummary(diagnostic.stack)}`,
  ]
  if (diagnostic.sessionDir !== undefined) lines.push(`会话目录 sessionDir：${diagnostic.sessionDir}`)
  if (diagnostic.messageId !== undefined) lines.push(`消息 messageId：${diagnostic.messageId}`)
  if (diagnostic.mode !== undefined) lines.push(`消息模式 mode：${diagnostic.mode}`)
  return lines.join("\n")
}

export function focusErrorNoticeSummary(focusId: string, diagnostic: FocusErrorDiagnostic): string {
  const parts = [
    `focus ${focusId} 执行异常：${clipText(diagnostic.message, 180)}`,
    `phase=${diagnostic.phase ?? "unknown"}`,
    `lastStep=${clipText(diagnostic.lastStep ?? "unknown", 80)}`,
    `cause=${clipText(diagnostic.cause ?? "unknown", 120)}`,
    `retryable=${diagnostic.retryable === undefined ? "unknown" : String(diagnostic.retryable)}`,
    `retried=${diagnostic.retried === undefined ? "unknown" : String(diagnostic.retried)}`,
    `logPath=${diagnostic.logPath ?? "unknown"}`,
  ]
  return clipText(parts.join(" · "), 520)
}

export function focusErrorEvidence(diagnostic: FocusErrorDiagnostic): string[] {
  const evidence: string[] = []
  if (diagnostic.phase !== undefined) evidence.push(`phase:${diagnostic.phase}`)
  if (diagnostic.lastStep !== undefined) evidence.push(`lastStep:${singleLineText(diagnostic.lastStep)}`)
  if (diagnostic.cause !== undefined) evidence.push(`cause:${singleLineText(diagnostic.cause)}`)
  if (diagnostic.retryable !== undefined) evidence.push(`retryable:${String(diagnostic.retryable)}`)
  if (diagnostic.retried !== undefined) evidence.push(`retried:${String(diagnostic.retried)}`)
  if (diagnostic.errorName !== undefined) evidence.push(`errorName:${diagnostic.errorName}`)
  if (diagnostic.logPath !== undefined) evidence.push(`logPath:${diagnostic.logPath}`)
  if (diagnostic.stack !== undefined) evidence.push(`stack:${clipText(diagnostic.stack, 500)}`)
  if (diagnostic.sessionDir !== undefined) evidence.push(`sessionDir:${diagnostic.sessionDir}`)
  if (diagnostic.messageId !== undefined) evidence.push(`messageId:${diagnostic.messageId}`)
  if (diagnostic.mode !== undefined) evidence.push(`mode:${diagnostic.mode}`)
  return evidence
}

export function openWorkspace(
  input: FocusOpenInput,
  roleSnapshot: Role | undefined,
  defaultWorkspace: string,
): { repo?: string; requestedCwd: string; fromRoleWorkdir: boolean } {
  const explicitRepo = optionalText(input.repo)
  const explicitCwd = optionalText(input.cwd)
  const roleWorkdirRaw = optionalText(roleSnapshot?.workdir)
  const explicitMachines = explicitRoleMachines(roleSnapshot)
  const remoteBound = explicitMachines !== undefined && remoteMachineIds(explicitMachines).length > 0
  const roleWorkdir = roleWorkdirRaw !== undefined && remoteBound && !existsSync(roleWorkdirRaw) ? undefined : roleWorkdirRaw
  const repo = explicitRepo ?? roleWorkdir
  const requestedCwd =
    explicitCwd ?? (explicitRepo === undefined ? roleWorkdir : undefined) ?? defaultWorkspace
  const fromRoleWorkdir = explicitRepo === undefined && explicitCwd === undefined && roleWorkdir !== undefined
  return { ...(repo === undefined ? {} : { repo }), requestedCwd, fromRoleWorkdir }
}

export function recordAutoRetryProgress(
  db: MemoryDb,
  focusId: string,
  data: Record<string, unknown>,
  nowIso: string,
): void {
  const phase = typeof data.phase === "string" ? data.phase : ""
  const attempt = typeof data.attempt === "number" ? data.attempt : "?"
  if (phase === "auto_retry_start") {
    const maxAttempts = typeof data.maxAttempts === "number" ? data.maxAttempts : "?"
    const rawError = typeof data.errorMessage === "string" ? data.errorMessage.trim() : ""
    const errorMessage = rawError === "" ? "未知错误" : rawError
    const text = `模型请求失败，正在自动重试（第 ${attempt}/${maxAttempts} 次）：${errorMessage}`
    process.stderr.write(`ctrl: focus actor ${focusId} ${text}\n`)
    appendFocusMessage(db, { focusId, sender: "system", mode: "normal", text, now: nowIso })
    return
  }
  if (phase !== "auto_retry_end") return
  if (data.success !== true) {
    process.stderr.write(`ctrl: focus actor ${focusId} auto retry ended unsuccessfully (attempt ${attempt})\n`)
    return
  }
  const text = `自动重试成功（第 ${attempt} 次），继续执行`
  process.stderr.write(`ctrl: focus actor ${focusId} ${text}\n`)
  appendFocusMessage(db, { focusId, sender: "system", mode: "normal", text, now: nowIso })
}

export function recordFocusActorError(
  db: MemoryDb,
  focusId: string,
  data: Record<string, unknown>,
  nowIso: string,
): FocusErrorDiagnostic {
  const diagnostic = focusErrorDiagnosticFromEvent(data)
  process.stderr.write(`ctrl: focus actor ${focusId} error: ${diagnostic.message}\n`)
  appendFocusMessage(db, {
    focusId,
    sender: "system",
    mode: "normal",
    text: focusErrorDiagnosticMessage(diagnostic),
    meta: { error: diagnostic },
    now: nowIso,
  })
  updateActorFocusProgress(db, focusId, {
    stageSummary: `出错：${diagnostic.message.slice(0, 140)}`,
    now: nowIso,
  })
  return diagnostic
}

export function lastFocusErrorFromMessages(
  messages: readonly FocusMessageRecord[],
): FocusErrorDiagnostic | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const meta = messages[index]?.meta
    if (meta === undefined) continue
    const diagnostic = parseFocusErrorDiagnostic(meta.error)
    if (diagnostic !== undefined) return diagnostic
  }
  return undefined
}

export function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

export function optionalText(value: unknown): string | undefined {
  const text = trimmed(value)
  return text === "" ? undefined : text
}

export function focusTriggerFields(input: Pick<FocusOpenInput, "triggerId" | "triggerName">): { triggerId?: string; triggerName?: string } {
  const triggerId = optionalText(input.triggerId)
  const triggerName = optionalText(input.triggerName)
  return {
    ...(triggerId === undefined ? {} : { triggerId }),
    ...(triggerName === undefined ? {} : { triggerName }),
  }
}

export function focusOpenMessageMeta(record: Pick<ActorFocusRecord, "triggerId" | "triggerName">): Record<string, unknown> {
  return {
    focusProtocolVersion: FOCUS_PROTOCOL_VERSION,
    ...(record.triggerId === undefined ? {} : { triggerId: record.triggerId }),
    ...(record.triggerName === undefined ? {} : { triggerName: record.triggerName }),
  }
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

function applyFocusStages(
  db: MemoryDb,
  focusId: string,
  stages: readonly string[],
  now: string,
): ActorFocusRecord | undefined {
  return updateActorFocusStage(db, focusId, {
    stages,
    stageCurrent: stages[0] ?? null,
    now,
  })
}

export function prepareReopenStages(
  db: MemoryDb,
  focusId: string,
  record: ActorFocusRecord,
  stages: readonly string[] | undefined,
  resetExisting: boolean,
  now: string,
): { ok: true; focus: ActorFocusRecord } | { ok: false; error: string } {
  if (stages !== undefined) {
    const checked = validateFocusStageList(stages)
    if (!checked.ok) return fail(checked.error)
    return { ok: true, focus: applyFocusStages(db, focusId, checked.values, now) ?? record }
  }
  if (resetExisting && record.stages !== undefined && record.stages.length > 0) {
    return { ok: true, focus: applyFocusStages(db, focusId, record.stages, now) ?? record }
  }
  return { ok: true, focus: record }
}

export function applyFocusStageUpdate(
  db: MemoryDb,
  focusId: string,
  input: FocusStageInput,
  now: string,
): FocusStageResult {
  const record = getActorFocus(db, focusId)
  if (record === undefined) throw new Error(`focus ${focusId} not found`)
  const outcome = applyFocusStage(
    {
      ...(record.stages === undefined ? {} : { stages: record.stages }),
      ...(record.stageCurrent === undefined ? {} : { stageCurrent: record.stageCurrent }),
    },
    input,
  )
  if (!outcome.ok) throw new Error(outcome.error)
  const updated = updateActorFocusStage(db, focusId, {
    stages: outcome.stages,
    stageCurrent: outcome.current,
    now,
  })
  if (updated === undefined) throw new Error(`focus ${focusId} disappeared`)
  return outcome.result
}

export function focusLimitsOf(record: ActorFocusRecord): FocusActorLimits {
  return {
    ...(record.tokenBudget === undefined ? {} : { maxTokens: record.tokenBudget }),
    ...(record.maxSteps === undefined ? {} : { maxSteps: record.maxSteps }),
  }
}

function checksSummary(record: ActorFocusRecord): string {
  if (record.checks.length === 0) return REPORT_ONLY_CHECKS_SUMMARY
  return record.checks.map((check) => focusCheckText(check)).join("；")
}

interface FocusDispatchLimits {
  focusMaxConcurrent: number
  focusMaxPerFocus: number
  perFocusLimit: number
  batchLimit: number
}

export function focusDispatchLimits(): FocusDispatchLimits {
  const focusMaxConcurrent = getIntSetting("focusMaxConcurrent")
  const focusMaxPerFocus = getIntSetting("focusMaxPerFocus")
  const perFocusLimit = focusMaxPerFocus > 0 ? focusMaxPerFocus : 0
  const caps = [FOCUS_WORKER_BATCH_LIMIT, ...(perFocusLimit > 0 ? [perFocusLimit] : [])]
  return {
    focusMaxConcurrent,
    focusMaxPerFocus,
    perFocusLimit,
    batchLimit: Math.min(...caps),
  }
}

function concurrencyLine(): string {
  const limits = focusDispatchLimits()
  const focusAgents = limits.focusMaxConcurrent > 0 ? `${limits.focusMaxConcurrent}` : "不限"
  const focusWorkers = limits.perFocusLimit > 0 ? `${limits.perFocusLimit}` : "不限"
  return (
    `- 当前并发上限（每次派发实时读设置）：同时在跑的 focus 最多 ${focusAgents} 个（focusMaxConcurrent=${limits.focusMaxConcurrent}，超出自动排队）；` +
    `单个 focus 同时最多跑 ${focusWorkers} 个 worker（focusMaxPerFocus=${limits.focusMaxPerFocus}，超出自动排队）；` +
    `dispatch_workers 单批最多 ${limits.batchLimit} 个（硬上限 ${FOCUS_WORKER_BATCH_LIMIT}）。`
  )
}

function focusStageLine(record: ActorFocusRecord): string {
  const stages = record.stages
  if (stages === undefined || stages.length === 0) return ""
  const progress = focusStageResult(stages, record.stageCurrent ?? stages[0] ?? "")
  return `当前阶段：${progress.progress}（阶段：${stages.join(" → ")}）。推进用 focus_stage：进入下一阶段立即调用 advance:true；切换阶段用 current，改名/重排用 stages。`
}

export function buildFocusSystemPrompt(record?: ActorFocusRecord): string {
  const lines = [
    `[Focus 角色协议 v${FOCUS_PROTOCOL_VERSION}]`,
    "执行协议：",
    "1. 默认委派：凡是独立的子任务、要改多个文件的活、只读侦察与审查，优先派 worker 去干，别自己一把梭；只有单点小改或必须先串行判断的事才自己动手。",
    "   - 单一委派入口：只用 dispatch_workers / dispatch_subagent / subagent_wait / subagent_status / subagent_stop；legion 的 subagent / vexillatio / legion_output 在 focus 会话里已屏蔽，没有第二个委派入口。",
    "   - 工作目录：Focus 自身在专属工作目录里工作（git 仓库下为自动分配的 worktree 槽位），派出的 worker 直接在当前同一工作目录下执行，不再各自另建 git worktree；多个 readOnly:true 侦察/审查 worker 可自由并发，多个写 worker 并发时必须在 task 中划清互不重叠的文件边界或串行执行，避免互相覆盖。",
    "   - N≥2 个独立任务：dispatch_workers({tasks:[...]}) 在一条消息里并发起 N 个（共用 Focus 的工作目录），随后用 subagent_wait 收结果。",
    "   - 只有一个任务或单独跟进一个 worker：dispatch_subagent；要等多久用 subagent_wait 的 timeoutMs（默认 120000，最大 600000），all 等全部、any:true 任意一个结束就返回。",
    "   - readOnly:true 用于只读侦察/审查（工具只有 read/grep/find/ls + search_context/recall/remember，禁止改文件）；普通 worker 有完整工具（read/bash/edit/write/grep/find/ls + search_context/recall/remember + codemode），在 Focus 当前工作目录里执行。",
    "   - 每个 task 文案必须写清交付物与回报格式：要改/要查什么、期望产出，并要求回报「改了什么文件、跑了什么测试、证据（file:line 或命令输出）、未决项」。",
    "   - dispatch_workers 是批量原子语义：一次提交的 N 个任务全部受理，超出并发上限的部分自动按 FIFO 排队，等已有 worker 释放后自动启动，不会只受理一半、也不报错；用 subagent_wait 等结果。",
    "2. wait 策略：dispatch 之后先做不依赖它们的规划/本地小改动，然后调用 subagent_wait 收结果；超时（timedOut / 还有 running）就用 subagent_status 再看一眼，别轮询 wait/status；不要的 worker 用 subagent_stop 停掉。",
    `3. 推进过程中用 focus_report_progress 更新简洁阶段摘要；阶段是进度上报，不是可选装饰：每次开始或进入下一阶段立即调用 focus_stage 推进（advance:true），切换阶段用 current，改名或重排用短名数组 stages（${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} 个不重复短名、每个 1–${FOCUS_STAGE_MAX_NAME_LENGTH} 个 Unicode 字符，中文每字算 1、标点也算，建议 2–6 字、不要长句；最多 ${FOCUS_STAGE_MAX_STAGES} 个、多了合并；示例 调研/实现/验收 或 查现状/改代码/验证上线/回报；无 markdown 符号），让用户从卡片知道到哪步。`,
    "4. 只要遇到必须由人类拍板、确认方案或补充凭证的阻塞，必须调用 focus_ask_user（提供清晰问题和 2~3 个选项），把任务阻塞在「等你处理」并等待用户回答。",
    "5. 交付默认纯文本：默认不写 HTML 报告，尤其是小任务（创建/查询/改配置/简单数据操作/小改动等）不要写 `.previews/*.html`；把做了什么、关键 id/链接/路径、测试数字、证据直接写进 deliverable/evidence。只有任务明确需要可视化（图表/截图/前后对比）、长分析调研/复盘，或用户明确要求 HTML 报告时，才写 `.previews/<name>.html`（<300KB 自包含、无外链/CDN、不覆盖别人的报告），并在 deliverable 附报告路径。完成目标并自查无误后，必须调用 focus_submit_completion 提交底座机器验收，并在 deliverable 里写清交付产物（做了什么 + 产物/结果是什么：文件、路径、commit、关键 id/链接等；确实写了报告才附报告链接），不要只输出一段总结文本就停下。focus_submit_completion 会立即收尾并休眠本 Focus，提交后不会再有最终回复；目标要求的最终交付内容（包括 intelligent-ui 卡片/代码围栏）必须完整放进 deliverable，不要留给提交后的回复。",
    "6. 收到 main 追问或小改（reopen 复用本 focus）时，复用当前上下文与既有工作，但阶段进度已重置到首阶段（main 给了新 stages 则以新列表为准）；从第 1 阶段重新推进并用 focus_stage 上报，别沿用旧阶段进度或另起炉灶。",
    FOCUS_CODEMODE_AND_BATCH_GUIDANCE,
    "对话内交互界面：当图表、指标、可调参数或短表单更能说明结果时，在回复末尾附一个 ```intelligent-ui 围栏（OpenAI Intelligent UI / DIL 风格：Markdown + `{@body const [x, setX] = useState(...)}` 语句 + `<box>/<card>/<row>/<metric>/<barchart>/<linechart>/<areachart>/<scatterchart>/<piechart>/<progress>/<badge>/<alert>/<tabs>/<segmented>/<accordion>/<list>/<keyvalue>/<table>/<slider>/<checkbox>/<toggle>/<select>/<radiogroup>/<date>/<input>/<form>/<button>` 组件 + `{expr}` + `{#if}/{#each}`）。交互状态在本地即时更新；只有 `GenUI.issueNewTurn(text)`、`GenUI.copy(text)`、`GenUI.openUrl(\"https://...\")` 离开界面，按钮或表单调用 `GenUI.issueNewTurn` 把事件作为普通用户消息回传给当前对话 agent（main 或 focus）；不要放 HTML 或脚本，围栏保持闭合且小于 32,768 字符。",
    "历史检索：找过去的决定/偏好/教训/失败结论先 search_context 搜原始事件日志并引用 seq；recall 只读共享标注与指针（mode 可省略：ids→read、pattern/patterns→grep、否则 ls；显式 mode 仍生效）；值得跨会话记住的事实、长期偏好、决定、纠正或教训，确认后再写，用 remember 写 refs 指针（指向事件 seq + 一句 note）或 kind+text，来源记成 focus:<id>；不要记临时琐事、一次性任务细节或密钥/口令/敏感凭证，不要过度调用或重复写入，写完无需长篇宣告。",
  ]
  if (record !== undefined) {
    const stageLine = focusStageLine(record)
    if (stageLine !== "") lines.push(stageLine)
  }
  const machinePrompt = machinePromptBlock(record)
  if (machinePrompt !== "") lines.push(machinePrompt)
  const base = lines.join("\n")
  const role = record?.roleSnapshot
  if (role === undefined) return base
  const rolePrompt = role.systemPrompt.trim()
  if (rolePrompt === "") return base
  return `${base}\n\n[角色指令：${role.name}]\n${rolePrompt}`
}

export function buildFocusInitialMessage(
  record: ActorFocusRecord,
  worktree?: { branch?: string; repoRoot?: string },
  dependencySummary?: string,
  locationBlock?: string,
): string {
  const branchSuffix = worktree?.branch === undefined || worktree.branch === "" ? "" : `（分支 ${worktree.branch}）`
  const repoLines =
    worktree?.repoRoot !== undefined && worktree.repoRoot !== "" && worktree.repoRoot !== record.cwd
      ? [`主仓库路径：${worktree.repoRoot}（你和派出的 worker 都在本 worktree 里工作，交付合入主仓库时再合回主分支）。`]
      : []
  const roleLines =
    record.roleId !== undefined && record.roleName !== undefined
      ? [`角色：${record.roleName}（${record.roleId}）`]
      : record.roleSnapshot === undefined
        ? []
        : [`角色：${record.roleSnapshot.name}（${record.roleSnapshot.id}）`]
  const triggerName = record.triggerName ?? record.triggerId
  const triggerLines = triggerName === undefined ? [] : [`来源：触发器「${triggerName}」`]
  return [
    "当前任务上下文：",
    `你是 Focus Agent ${record.id}，标题：${record.title}。`,
    ...triggerLines,
    ...roleLines,
    ...machineMessageLines(record, locationBlock),
    `工作目录：${record.cwd}${record.repo === undefined ? "" : `（仓库 ${record.repo}）`}${branchSuffix}。`,
    ...repoLines,
    `验收检查：${checksSummary(record)}；deployRequired=${String(record.deployRequired)}。`,
    ...(record.stages === undefined || record.stages.length === 0
      ? []
      : (() => {
          const progress = focusStageResult(record.stages, record.stageCurrent ?? record.stages[0] ?? "")
          return [`阶段：${record.stages.join(" → ")}；当前阶段 ${progress.progress}（推进用 focus_stage：进入下一阶段立即调用 advance:true）。`]
        })()),
    concurrencyLine(),
    "",
    ...dependencyLines(dependencySummary),
    "目标：",
    record.goal,
  ].join("\n")
}

function dependencyLines(dependencySummary: string | undefined): string[] {
  const text = dependencySummary?.trim() ?? ""
  return text === "" ? [] : [text, ""]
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
    protocolVersion: FOCUS_PROTOCOL_VERSION,
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
    deployRequired: record.deployRequired,
    ...machineSpecFields(record),
    ...(record.roleSnapshot === undefined ? {} : { role: record.roleSnapshot }),
  }
}

export function focusTitleProblem(title: string): string | undefined {
  const length = Array.from(title).length
  if (length > MAX_FOCUS_TITLE_HARD) {
    return limitExceededMessage({
      label: "title",
      current: length,
      spec: FOCUS_TITLE_LIMIT,
      kind: "char",
      fix:
        `请缩短 title 到 ≤${MAX_FOCUS_TITLE} 字（容错上限 ${MAX_FOCUS_TITLE_HARD} 字；把细节放进 goal）；` +
        "缩短建议：保留「对象 + 动作」，如「RSSYes 调研与角色设计」，删去括号/破折号后的细节",
    })
  }
  return undefined
}

export function validationError(input: FocusOpenInput): string | undefined {
  if (trimmed(input.title) === "") return "title must be a non-empty string"
  const titleProblem = focusTitleProblem(trimmed(input.title))
  if (titleProblem !== undefined) return titleProblem
  if (trimmed(input.goal) === "") return "goal must be a non-empty string"
  if (input.role !== undefined) {
    if (typeof input.role !== "string") return "role must be a non-empty string"
    if (trimmed(input.role) === "") return "role must be a non-empty string"
  }
  const keyProblem = keyValidationError(input.key)
  if (keyProblem !== undefined) return keyProblem
  const triggerProblem = triggerFieldProblem(input.triggerId, "triggerId") ?? triggerFieldProblem(input.triggerName, "triggerName")
  if (triggerProblem !== undefined) return triggerProblem
  const dependsProblem = dependsOnValidationError(input.dependsOn)
  if (dependsProblem !== undefined) return dependsProblem
  const checksProblem = focusChecksRefusal(input.checks)
  if (checksProblem !== undefined) return checksProblem
  if (input.stages === undefined) return FOCUS_OPEN_STAGES_REQUIRED
  const checked = validateFocusStageList(input.stages)
  if (!checked.ok) return checked.error
  return undefined
}

function triggerFieldProblem(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim() === "") return `${field} must be a non-empty string`
  return undefined
}

function keyValidationError(key: unknown): string | undefined {
  if (key === undefined) return undefined
  if (typeof key !== "string" || key.trim() === "") return "key must be a non-empty string"
  const slug = focusKeySlugFull(key)
  if (slug === "") return "key must contain at least one letter or digit; 示例 runnel-ui-a"
  const length = Array.from(slug).length
  if (length > FOCUS_KEY_MAX_HARD) {
    return limitExceededMessage({
      label: `key 归一化后为 ${JSON.stringify(slug)}`,
      current: length,
      spec: FOCUS_KEY_LIMIT,
      kind: "char",
      fix: `请缩短 key 到 ≤${FOCUS_KEY_MAX} 字（容错上限 ${FOCUS_KEY_MAX_HARD} 字；示例 runnel-ui-a）`,
    })
  }
  return undefined
}

export function dependsOnValidationError(dependsOn: unknown): string | undefined {
  if (dependsOn === undefined) return undefined
  if (!Array.isArray(dependsOn)) {
    return "dependsOn must be an array of non-empty strings; 示例 [\"foc-a\",\"run-a\"]"
  }
  if (dependsOn.length > FOCUS_DEPENDS_ON_MAX_HARD) {
    return limitExceededMessage({
      label: "dependsOn 收到",
      current: dependsOn.length,
      spec: FOCUS_DEPENDS_ON_LIMIT,
      kind: "count",
      fix: `请只保留最关键的前 ${FOCUS_DEPENDS_ON_MAX} 个前置 Focus id/key（容错上限 ${FOCUS_DEPENDS_ON_MAX_HARD} 个）`,
    })
  }
  for (let index = 0; index < dependsOn.length; index += 1) {
    const entry = dependsOn[index]
    if (typeof entry !== "string" || entry.trim() === "") {
      return `dependsOn[${index}]（第 ${index + 1} 项）必须是非空字符串；请填 focus id 或 key（如 foc-a / run-a）`
    }
  }
  return undefined
}

export function validateFocusSend(
  input: FocusSendInput,
): { ok: true; focusId: string; text: string; mode: FocusMessageMode; stages?: string[] } | { ok: false; error: string } {
  const focusId = trimmed(input.focusId)
  if (focusId === "") return fail("focusId is required")
  const text = trimmed(input.text)
  if (text === "") return fail("text must be a non-empty string")
  if (!isSender(input.sender)) return fail("sender must be main, human, system or subagent")
  const mode: FocusMessageMode = input.mode ?? "normal"
  if (!isFocusMessageMode(mode)) return fail("mode must be one of normal, steer, follow_up, redirect")
  if (input.stages !== undefined && input.reopen !== true) {
    return fail("stages requires reopen=true on focus_message; use focus_update to replace stages")
  }
  let stages: string[] | undefined
  if (input.stages !== undefined) {
    const checked = validateFocusStageList(input.stages)
    if (!checked.ok) return fail(checked.error)
    stages = checked.values
  }
  return { ok: true, focusId, text, mode, ...(stages === undefined ? {} : { stages }) }
}
