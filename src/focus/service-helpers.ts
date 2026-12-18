import { existsSync } from "node:fs"
import type { ActorTransitionActor } from "../kernel/focus/actor-state.ts"
import { REPORT_ONLY_CHECKS_SUMMARY, focusChecksRefusal, focusCheckText } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { FOCUS_DEPENDS_ON_MAX } from "../kernel/focus/dependencies.ts"
import type { BlockedRef } from "../kernel/focus/types.ts"
import { focusKeySlug } from "../memory/focus-key.ts"
import { appendFocusMessage, getActorFocus, listFocusMessages, updateActorFocusStage } from "../memory/focus-actor-ledger.ts"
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
import { getIntSetting } from "../settings/settings.ts"
import { FOCUS_CODEMODE_AND_BATCH_GUIDANCE } from "../shared/batch-prompt.ts"
import { FOCUS_WORKER_BATCH_LIMIT } from "./tools.ts"
import { applyFocusStage, focusStageResult, FOCUS_OPEN_STAGES_REQUIRED, validateFocusStageList } from "./stage.ts"
import type { FocusStageInput, FocusStageResult } from "./stage.ts"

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
}

export interface FocusActorView extends ActorFocusRecord {
  activeSubagents: string[]
  usage: FocusActorUsage
  limits: FocusActorLimits
  messages: FocusMessageRecord[]
  queuePosition?: number
  waitingOn?: string[]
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
  stages: readonly string[]
  role?: string
  key?: string
  dependsOn?: readonly string[]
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
    "   - readOnly:true 用于只读侦察/审查（工具只有 read/grep/find/ls + recall/remember，禁止改文件）；普通 worker 有完整工具（read/bash/edit/write/grep/find/ls + recall/remember + codemode），在 Focus 当前工作目录里执行。",
    "   - 每个 task 文案必须写清交付物与回报格式：要改/要查什么、期望产出，并要求回报「改了什么文件、跑了什么测试、证据（file:line 或命令输出）、未决项」。",
    "   - dispatch_workers 是批量原子语义：一次提交的 N 个任务全部受理，超出并发上限的部分自动按 FIFO 排队，等已有 worker 释放后自动启动，不会只受理一半、也不报错；用 subagent_wait 等结果。",
    "2. wait 策略：dispatch 之后先做不依赖它们的规划/本地小改动，然后调用 subagent_wait 收结果；超时（timedOut / 还有 running）就用 subagent_status 再看一眼，别轮询 wait/status；不要的 worker 用 subagent_stop 停掉。",
    "3. 推进过程中用 focus_report_progress 更新简洁阶段摘要；阶段是进度上报，不是可选装饰：每次开始或进入下一阶段立即调用 focus_stage 推进（advance:true），切换阶段用 current，改名或重排用短名数组 stages（2–6 个短名、每个 ≤12 字符、无 markdown），让用户从卡片知道到哪步。",
    "4. 只要遇到必须由人类拍板、确认方案或补充凭证的阻塞，必须调用 focus_ask_user（提供清晰问题和 2~3 个选项），把任务阻塞在「等你处理」并等待用户回答。",
    "5. 完成目标并自查无误后，必须调用 focus_submit_completion 提交底座机器验收，并在 deliverable 里写清交付产物（做了什么 + 产物/结果是什么：文件、路径、commit、报告链接等），不要只输出一段总结文本就停下。",
    "6. 收到 main 追问或小改（reopen 复用本 focus）时，复用当前上下文与既有工作，但阶段进度已重置到首阶段（main 给了新 stages 则以新列表为准）；从第 1 阶段重新推进并用 focus_stage 上报，别沿用旧阶段进度或另起炉灶。",
    FOCUS_CODEMODE_AND_BATCH_GUIDANCE,
    "共享记忆：需要过去的经验时先 recall 共享记忆库；值得跨会话记住的事实、决策、技能或教训用 remember 写下，来源会记成 focus:<id>。",
  ]
  if (record !== undefined) {
    const stageLine = focusStageLine(record)
    if (stageLine !== "") lines.push(stageLine)
  }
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
  return [
    "当前任务上下文：",
    `你是 Focus Agent ${record.id}，标题：${record.title}。`,
    ...roleLines,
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
    ...(record.roleSnapshot === undefined ? {} : { role: record.roleSnapshot }),
  }
}

export function validationError(input: FocusOpenInput): string | undefined {
  if (trimmed(input.title) === "") return "title must be a non-empty string"
  if (trimmed(input.goal) === "") return "goal must be a non-empty string"
  if (input.role !== undefined) {
    if (typeof input.role !== "string") return "role must be a non-empty string"
    if (trimmed(input.role) === "") return "role must be a non-empty string"
  }
  const keyProblem = keyValidationError(input.key)
  if (keyProblem !== undefined) return keyProblem
  const dependsProblem = dependsOnValidationError(input.dependsOn)
  if (dependsProblem !== undefined) return dependsProblem
  const checksProblem = focusChecksRefusal(input.checks)
  if (checksProblem !== undefined) return checksProblem
  if (input.stages === undefined) return FOCUS_OPEN_STAGES_REQUIRED
  const checked = validateFocusStageList(input.stages)
  if (!checked.ok) return checked.error
  return undefined
}

function keyValidationError(key: unknown): string | undefined {
  if (key === undefined) return undefined
  if (typeof key !== "string" || key.trim() === "") return "key must be a non-empty string"
  if (focusKeySlug(key) === "") return "key must contain at least one letter or digit"
  return undefined
}

export function dependsOnValidationError(dependsOn: unknown): string | undefined {
  if (dependsOn === undefined) return undefined
  if (!Array.isArray(dependsOn)) return "dependsOn must be an array of non-empty strings"
  if (dependsOn.length > FOCUS_DEPENDS_ON_MAX) {
    return `dependsOn supports at most ${FOCUS_DEPENDS_ON_MAX} entries`
  }
  for (const entry of dependsOn) {
    if (typeof entry !== "string" || entry.trim() === "") {
      return "dependsOn must be an array of non-empty strings"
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
