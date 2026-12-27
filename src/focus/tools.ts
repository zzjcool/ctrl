import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { createFocusMemoryTools } from "./memory-tools.ts"
import type { FocusBudgetVerdict } from "../kernel/focus/actor-state.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { NO_DEPLOY_CHECK, focusCheckText, hasMachineChecks } from "../kernel/focus/checks.ts"
import type { FocusActorLimits } from "../ports/focus-actor.ts"
import { formatBatchSummary, parseStringBatch, runBoundedBatch } from "../shared/tool-batch.ts"
import type { FocusGuardrails } from "./guardrails.ts"
import { createFocusStageTool, type FocusStageInput, type FocusStageResult } from "./stage.ts"
import { askArgsValidationError, askRequest } from "../kernel/ask/ask.ts"
import { FOCUS_ASK_USER_DESCRIPTION, FOCUS_ASK_USER_PARAMETERS, FOCUS_WAIT_DEFAULT_MS, FOCUS_WAIT_MAX_MS, focusWaitTimeoutProblem } from "./tool-limits.ts"

export const FOCUS_AGENT_TOOL_NAMES = [
  "dispatch_subagent", "dispatch_workers", "subagent_wait", "subagent_status", "subagent_stop",
  "focus_report_progress", "focus_stage", "focus_ask_user", "focus_submit_completion", "search_context", "recall", "remember",
] as const

const FOCUS_SUBAGENT_ROLES = ["worker", "scout", "builder", "reviewer"] as const

export const FOCUS_WORKER_BATCH_LIMIT = 16
export const FOCUS_SUBAGENT_BATCH_LIMIT = FOCUS_WORKER_BATCH_LIMIT

const FOCUS_WAIT_POLL_MS = 150

const READ_ONLY_ROLE_NAMES = ["scout", "reviewer"] as const

export interface SubagentDispatchRequest {
  task: string; cwd: string; focusId: string; leaf: true; nested: false
  readOnly?: boolean; role?: string; model?: string; thinking?: string
  machineId?: string; machineName?: string; roleId?: string
}

export interface SubagentDispatchReply {
  ok: boolean; jobId?: string; id?: string; output?: string; detail?: string; state?: string; error?: string
}

export interface SubagentStatusView {
  jobId?: string; id?: string; focusId?: string; state?: string; detail?: string
  [key: string]: unknown
}

interface FocusCheckOutcome { check: FocusCheck; met: boolean; detail: string }

export type CheckOutcome = FocusCheckOutcome

export interface ChecksGateVerdict {
  passed: boolean; outcomes: FocusCheckOutcome[]; evidence: string[]
  failureSummary?: string
}

export interface FocusToolDeps {
  focusId: string
  cwd: string
  memoryDb?: MemoryDb
  agentHome?: string
  repo?: string
  checks: readonly FocusCheck[]
  deployRequired: boolean
  guardrails: FocusGuardrails
  usage: () => { tokens: number; steps: number; globalTokens: number }
  limits: FocusActorLimits
  dispatchSubagent(input: SubagentDispatchRequest): Promise<SubagentDispatchReply>
  readSubagent(jobId?: string): SubagentStatusView[]
  stopSubagent(jobId: string, reason?: string): Promise<{ ok: boolean; detail: string }>
  verifyChecks(checks: readonly FocusCheck[], opts: { cwd: string; deployRequired: boolean }): Promise<ChecksGateVerdict>
  onProgress(input: { stage?: string; summary: string }): void
  onStage(input: FocusStageInput): FocusStageResult | void
  onAskUser(input: { question: string; options?: string[] }): Promise<{ questionId: string }>
  onVerifiedDone(input: { summary: string; evidence: string[]; deliverable: string }): Promise<void>
  onBudgetExceeded(verdict: FocusBudgetVerdict): Promise<void>
  onCompletionFailed?(input: { summary: string; failure: string; lines: string[] }): void
}

type ParsedText = { value?: string; problem?: string }

function readText(args: Record<string, unknown>, key: string): ParsedText {
  const raw = args[key]
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "string") return { problem: `${key} must be a string` }
  const value = raw.trim()
  return value === "" ? { problem: `${key} must be a non-empty string` } : { value }
}

function requiredText(args: Record<string, unknown>, key: string): ParsedText {
  const parsed = readText(args, key)
  if (parsed.problem !== undefined) return parsed
  return parsed.value === undefined ? { problem: `${key} is required` } : parsed
}

function readTextList(args: Record<string, unknown>, key: string): { values?: string[]; problem?: string } {
  const raw = args[key]
  if (raw === undefined || raw === null) return {}
  if (!Array.isArray(raw)) return { problem: `${key} must be an array of strings` }
  const values: string[] = []
  for (const entry of raw) {
    if (typeof entry !== "string") return { problem: `${key} must contain only strings` }
    const trimmed = entry.trim()
    if (trimmed === "") return { problem: `${key} must not contain empty strings` }
    values.push(trimmed)
  }
  return { values }
}

function readBoolean(args: Record<string, unknown>, key: string): { value?: boolean; problem?: string } {
  const raw = args[key]
  if (raw === undefined || raw === null) return {}
  return typeof raw === "boolean" ? { value: raw } : { problem: `${key} must be a boolean` }
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)) }

function isReadOnlyRoleName(role: string | undefined): boolean {
  return role !== undefined && (READ_ONLY_ROLE_NAMES as readonly string[]).includes(role)
}

function unknownKeys(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== undefined)
  return extra.length === 0 ? undefined : `unexpected parameter(s): ${extra.join(", ")}`
}

function fail(output: string): ToolResult { return { ok: false, output } }

function ok(output: string): ToolResult { return { ok: true, output } }

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }

function viewJobId(view: SubagentStatusView): string {
  if (typeof view.jobId === "string" && view.jobId !== "") return view.jobId
  return typeof view.id === "string" ? view.id : ""
}

async function budgetGate(deps: FocusToolDeps): Promise<ToolResult | undefined> {
  const usage = deps.usage(), limits = deps.limits
  const verdict = deps.guardrails.checkBudget({
    focusId: deps.focusId, usedTokens: usage.tokens, usedSteps: usage.steps, globalUsedTokens: usage.globalTokens,
    ...(limits.maxTokens === undefined ? {} : { maxTokens: limits.maxTokens }),
    ...(limits.maxSteps === undefined ? {} : { maxSteps: limits.maxSteps }),
    ...(limits.globalMaxTokens === undefined ? {} : { globalMaxTokens: limits.globalMaxTokens }),
  })
  if (!verdict.exceeded) return undefined
  await deps.onBudgetExceeded?.(verdict)
  return fail(`预算熔断（${verdict.scope ?? "unknown"}）：${verdict.reason ?? "limit reached"}`)
}

function ownedViews(deps: FocusToolDeps, jobId: string): { owned: boolean; views: SubagentStatusView[] } {
  const scopes = deps.guardrails.scopes, owner = scopes.ownerOf(jobId)
  if (owner !== undefined) return owner !== deps.focusId ? { owned: false, views: [] } : { owned: true, views: deps.readSubagent(jobId) }
  if (scopes.ownsSubagent(deps.focusId, jobId)) return { owned: true, views: deps.readSubagent(jobId) }
  const views = deps.readSubagent(jobId)
  const foreign = views.some((view) => typeof view.focusId === "string" && view.focusId !== deps.focusId)
  const matching = views.some((view) => view.focusId === deps.focusId)
  return !foreign && matching ? { owned: true, views } : { owned: false, views: [] }
}

function filterOwnedViews(deps: FocusToolDeps, views: readonly SubagentStatusView[]): SubagentStatusView[] {
  const scopes = deps.guardrails.scopes
  return views.filter((view) => {
    if (typeof view.focusId === "string") return view.focusId === deps.focusId
    const jobId = viewJobId(view)
    return jobId !== "" && scopes.ownsSubagent(deps.focusId, jobId)
  })
}

interface ParsedDispatchItem {
  task: string; cwd?: string; role?: string; readOnly: boolean; model?: string; thinking?: string
}

function parseDispatchItem(args: Record<string, unknown>): ParsedDispatchItem | { problem: string } {
  const extra = unknownKeys(args, ["task", "cwd", "role", "readOnly", "model", "thinking"])
  if (extra !== undefined) return { problem: extra }
  const task = requiredText(args, "task")
  if (task.problem !== undefined || task.value === undefined) return { problem: task.problem ?? "task is required" }
  const cwd = readText(args, "cwd"), role = readText(args, "role")
  const model = readText(args, "model"), thinking = readText(args, "thinking")
  for (const parsed of [cwd, role, model, thinking]) if (parsed.problem !== undefined) return { problem: parsed.problem }
  if (role.value !== undefined && !(FOCUS_SUBAGENT_ROLES as readonly string[]).includes(role.value)) {
    return { problem: `role must be a leaf role: ${FOCUS_SUBAGENT_ROLES.join("/")}` }
  }
  const readOnly = readBoolean(args, "readOnly")
  if (readOnly.problem !== undefined) return { problem: readOnly.problem }
  return {
    task: task.value,
    readOnly: readOnly.value ?? isReadOnlyRoleName(role.value),
    ...(cwd.value === undefined ? {} : { cwd: cwd.value }),
    ...(role.value === undefined ? {} : { role: role.value }),
    ...(model.value === undefined ? {} : { model: model.value }),
    ...(thinking.value === undefined ? {} : { thinking: thinking.value }),
  }
}

function dispatchRequestOf(deps: FocusToolDeps, item: ParsedDispatchItem): SubagentDispatchRequest {
  return {
    task: item.task,
    cwd: item.cwd ?? deps.cwd,
    focusId: deps.focusId,
    leaf: true,
    nested: false,
    readOnly: item.readOnly,
    ...(item.role === undefined ? {} : { role: item.role }),
    ...(item.model === undefined ? {} : { model: item.model }),
    ...(item.thinking === undefined ? {} : { thinking: item.thinking }),
  }
}

interface DispatchOutcome {
  ok: boolean
  jobId?: string
  detail: string
}

async function dispatchOne(deps: FocusToolDeps, item: ParsedDispatchItem): Promise<DispatchOutcome> {
  let reply: SubagentDispatchReply
  try {
    reply = await deps.dispatchSubagent(dispatchRequestOf(deps, item))
  } catch (error) {
    return { ok: false, detail: `dispatch failed: ${errorText(error)}` }
  }
  if (!reply.ok) return { ok: false, detail: reply.output ?? reply.detail ?? reply.error ?? "dispatch failed" }
  const jobId = reply.jobId ?? reply.id
  const detail = reply.output ?? reply.detail ?? "dispatched"
  if (jobId === undefined || jobId === "") return { ok: true, detail }
  const tracked = deps.guardrails.scopes.track(deps.focusId, jobId)
  if (!tracked.ok) {
    await deps.stopSubagent(jobId, tracked.reason).catch(() => undefined)
    return { ok: false, jobId, detail: tracked.reason }
  }
  return { ok: true, jobId, detail }
}

async function executeDispatch(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = parseDispatchItem(args)
  if ("problem" in parsed) return fail(parsed.problem)
  const blocked = await budgetGate(deps)
  if (blocked !== undefined) return blocked
  const outcome = await dispatchOne(deps, parsed)
  if (!outcome.ok) return fail(outcome.detail)
  const label = outcome.jobId === undefined ? "subagent" : `subagent ${outcome.jobId}`
  const readOnly = parsed.readOnly ? " (readOnly)" : ""
  return ok(`${label} dispatched${readOnly}: ${outcome.detail}`)
}

function parseBatch(args: Record<string, unknown>): ParsedDispatchItem[] | { problem: string } {
  const extra = unknownKeys(args, ["tasks"])
  if (extra !== undefined) return { problem: extra }
  const raw = args.tasks
  if (!Array.isArray(raw)) return { problem: "tasks must be a non-empty array" }
  if (raw.length === 0) return { problem: "tasks must be a non-empty array" }
  if (raw.length > FOCUS_WORKER_BATCH_LIMIT) {
    return {
      problem:
        `tasks 收到 ${raw.length} 项，超过上限 ${FOCUS_WORKER_BATCH_LIMIT} 项（accepts at most ${FOCUS_WORKER_BATCH_LIMIT} workers in one batch, got ${raw.length}）；` +
        `请拆成更小的批次（每批 ≤${FOCUS_WORKER_BATCH_LIMIT}）或先 subagent_wait 释放槽位`,
    }
  }
  const items: ParsedDispatchItem[] = []
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { problem: `tasks[${index}] must be an object` }
    }
    const parsed = parseDispatchItem(entry as Record<string, unknown>)
    if ("problem" in parsed) return { problem: `tasks[${index}]: ${parsed.problem}` }
    items.push(parsed)
  }
  return items
}

async function executeDispatchWorkers(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = parseBatch(args)
  if ("problem" in parsed) return fail(parsed.problem)
  const blocked = await budgetGate(deps)
  if (blocked !== undefined) return blocked
  const outcomes = await Promise.all(parsed.map((item) => dispatchOne(deps, item)))
  const dispatched = outcomes.filter((outcome) => outcome.ok)
  const lines = outcomes.map((outcome, index) => {
    const label = outcome.jobId === undefined ? `#${index + 1}` : `#${index + 1} ${outcome.jobId}`
    return `${outcome.ok ? "ok" : "failed"} ${label}: ${outcome.detail}${parsed[index]?.readOnly === true ? " [readOnly]" : ""}`
  })
  const summary = `batch ${parsed.length}: ${dispatched.length} dispatched, ${parsed.length - dispatched.length} failed; ` +
    "excess concurrency queues automatically; use subagent_wait to collect the results"
  return { ok: dispatched.length > 0, output: `${summary}\n${lines.join("\n")}` }
}

function parseWaitArgs(args: Record<string, unknown>): {
  jobIds?: string[]
  all: boolean
  any: boolean
  timeoutMs: number
} | { problem: string } {
  const extra = unknownKeys(args, ["jobIds", "all", "any", "timeoutMs"])
  if (extra !== undefined) return { problem: extra }
  const ids = readTextList(args, "jobIds")
  if (ids.problem !== undefined) return { problem: ids.problem }
  const all = readBoolean(args, "all")
  if (all.problem !== undefined) return { problem: all.problem }
  const any = readBoolean(args, "any")
  if (any.problem !== undefined) return { problem: any.problem }
  if (all.value === true && any.value === true) return { problem: "all and any are mutually exclusive" }
  let timeoutMs = FOCUS_WAIT_DEFAULT_MS
  const timeoutProblem = focusWaitTimeoutProblem(args.timeoutMs)
  if (timeoutProblem !== undefined) return { problem: timeoutProblem }
  if (typeof args.timeoutMs === "number") timeoutMs = args.timeoutMs
  return { ...(ids.values === undefined ? {} : { jobIds: [...new Set(ids.values)] }), all: all.value !== false, any: any.value === true, timeoutMs }
}

function isSettledView(view: SubagentStatusView | undefined): boolean {
  if (view === undefined) return true
  const state = typeof view.state === "string" ? view.state : ""
  return state !== "running" && state !== "queued"
}

async function readOwnedView(deps: FocusToolDeps, jobId: string): Promise<SubagentStatusView | undefined> {
  const owned = ownedViews(deps, jobId)
  if (!owned.owned) return undefined
  const view = owned.views.find((entry) => viewJobId(entry) === jobId || viewJobId(entry) === "")
  return view ?? owned.views[0]
}

function waitTargets(deps: FocusToolDeps, jobIds: string[] | undefined): string[] {
  if (jobIds !== undefined) return jobIds
  const active = deps.guardrails.scopes.activeJobIds(deps.focusId)
  if (active.length > 0) return active
  return filterOwnedViews(deps, deps.readSubagent())
    .filter((view) => !isSettledView(view))
    .map(viewJobId)
    .filter((id) => id !== "")
}

function waitWorkerView(jobId: string, view: SubagentStatusView | undefined, missing: string): Record<string, unknown> {
  if (view === undefined) return { jobId, state: "lost", output: missing }
  const state = typeof view.state === "string" ? view.state : "unknown"
  const output = typeof view.output === "string" ? view.output : ""
  return {
    jobId,
    state,
    ...(typeof view.elapsedMs === "number" ? { elapsedMs: view.elapsedMs } : {}),
    ...(typeof view.worktree === "string" ? { worktree: view.worktree } : {}),
    ...(typeof view.branch === "string" ? { branch: view.branch } : {}),
    ...(typeof view.backend === "string" ? { backend: view.backend } : {}),
    output: output.length <= 1_500 ? output : output.slice(output.length - 1_500),
  }
}

async function executeWait(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = parseWaitArgs(args)
  if ("problem" in parsed) return fail(parsed.problem)
  const targets = waitTargets(deps, parsed.jobIds)
  if (parsed.jobIds !== undefined) {
    for (const jobId of targets) {
      if (!ownedViews(deps, jobId).owned) return fail(`subagent ${jobId} does not belong to focus ${deps.focusId}`)
    }
  }
  if (targets.length === 0) return ok(JSON.stringify({ waited: [], settled: [], running: [], timedOut: false }))
  const startedAt = Date.now()
  const deadline = startedAt + parsed.timeoutMs
  let views = new Map<string, SubagentStatusView | undefined>()
  let timedOut = false
  for (;;) {
    views = new Map<string, SubagentStatusView | undefined>()
    for (const jobId of targets) {
      const view = await readOwnedView(deps, jobId)
      views.set(jobId, view)
      if (isSettledView(view)) deps.guardrails.scopes.release(deps.focusId, jobId)
    }
    const settledCount = targets.filter((jobId) => isSettledView(views.get(jobId))).length
    if (settledCount === targets.length) break
    if (parsed.any && settledCount > 0) break
    if (Date.now() >= deadline) {
      timedOut = true
      break
    }
    await sleep(Math.min(FOCUS_WAIT_POLL_MS, Math.max(1, deadline - Date.now())))
  }
  const settled = targets.filter((jobId) => isSettledView(views.get(jobId)))
  const running = targets.filter((jobId) => !isSettledView(views.get(jobId)))
  const workers = targets.map((jobId) =>
    waitWorkerView(jobId, views.get(jobId), `subagent ${jobId} is not owned by focus ${deps.focusId}`),
  )
  const payload = {
    waited: targets,
    settled,
    running,
    timedOut,
    elapsedMs: Date.now() - startedAt,
    workers,
  }
  return ok(JSON.stringify(payload))
}

function parseJobIdBatch(
  args: Record<string, unknown>,
  singleError: string,
): { ok: true; values: string[]; usedBatch: boolean } | { ok: false; error: string } {
  const raw = args.jobId ?? args.id
  const normalized: Record<string, unknown> = {}
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: singleError }
    normalized.jobId = raw.trim()
  }
  if (args.jobIds !== undefined && args.jobIds !== null) normalized.jobIds = args.jobIds
  const parsed = parseStringBatch(normalized, {
    singleKey: "jobId",
    batchKey: "jobIds",
    maxItems: FOCUS_SUBAGENT_BATCH_LIMIT,
    rejectOverflow: true,
    allowEmpty: true,
  })
  return parsed.ok ? { ok: true, values: parsed.values, usedBatch: parsed.usedBatch } : { ok: false, error: parsed.error }
}

function statusViewsFor(deps: FocusToolDeps, jobId: string): SubagentStatusView[] {
  const owned = ownedViews(deps, jobId)
  if (!owned.owned) return []
  return owned.views.filter((view) => {
    const id = viewJobId(view)
    if (view.focusId !== undefined && view.focusId !== deps.focusId) return false
    return id === "" || id === jobId
  })
}

function combineStatusViews(deps: FocusToolDeps, jobIds: readonly string[]): SubagentStatusView[] {
  const combined: SubagentStatusView[] = []
  const seen = new Set<string>()
  for (const jobId of jobIds) {
    for (const view of statusViewsFor(deps, jobId)) {
      const key = viewJobId(view) || JSON.stringify(view)
      if (seen.has(key)) continue
      seen.add(key)
      combined.push(view)
    }
  }
  return combined
}

function requireOwnedJobIds(deps: FocusToolDeps, jobIds: readonly string[]): ToolResult | undefined {
  for (const jobId of jobIds) {
    if (!ownedViews(deps, jobId).owned) return fail(`subagent ${jobId} does not belong to focus ${deps.focusId}`)
  }
  return undefined
}

async function executeStatus(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["jobId", "id", "jobIds"])
  if (extra !== undefined) return fail(extra)
  const parsed = parseJobIdBatch(args, "jobId must be a non-empty string")
  if (!parsed.ok) return fail(parsed.error)
  if (!parsed.usedBatch && parsed.values.length === 0) {
    let views: SubagentStatusView[]
    try {
      views = deps.readSubagent()
    } catch (error) {
      return fail(`subagent_status failed: ${errorText(error)}`)
    }
    return ok(JSON.stringify(filterOwnedViews(deps, views)))
  }
  const refused = requireOwnedJobIds(deps, parsed.values)
  if (refused !== undefined) return refused
  if (!parsed.usedBatch && parsed.values.length === 1) return ok(JSON.stringify(statusViewsFor(deps, parsed.values[0]!)))
  return ok(JSON.stringify(combineStatusViews(deps, parsed.values)))
}

async function stopSingleJob(deps: FocusToolDeps, jobId: string, reason: string | undefined): Promise<ToolResult> {
  const owned = ownedViews(deps, jobId)
  if (!owned.owned) return fail(`subagent ${jobId} does not belong to focus ${deps.focusId}`)
  let stopped: { ok: boolean; detail: string }
  try {
    stopped = await deps.stopSubagent(jobId, reason)
  } catch (error) {
    return fail(`subagent_stop failed: ${errorText(error)}`)
  }
  if (!stopped.ok) return fail(stopped.detail || `subagent ${jobId} could not be stopped`)
  deps.guardrails.scopes.release(deps.focusId, jobId)
  return ok(stopped.detail || `stopped subagent ${jobId}`)
}

async function executeStop(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["jobId", "id", "jobIds", "reason"])
  if (extra !== undefined) return fail(extra)
  const reason = readText(args, "reason")
  if (reason.problem !== undefined) return fail(reason.problem)
  const parsed = parseJobIdBatch(args, "jobId is required")
  if (!parsed.ok) return fail(parsed.error)
  if (parsed.values.length === 0) return fail("jobId or jobIds is required")
  if (!parsed.usedBatch && parsed.values.length === 1) return await stopSingleJob(deps, parsed.values[0]!, reason.value)
  const refused = requireOwnedJobIds(deps, parsed.values)
  if (refused !== undefined) return refused
  const outcomes = await runBoundedBatch(parsed.values, 4, async (jobId) => {
    const stopped = await deps.stopSubagent(jobId, reason.value)
    if (stopped.ok) deps.guardrails.scopes.release(deps.focusId, jobId)
    return stopped
  })
  let succeeded = 0
  const lines = outcomes.map((outcome, index) => {
    const jobId = parsed.values[index]!
    if (!outcome.ok) return `failed ${jobId}: ${errorText(outcome.error)}`
    if (!outcome.value.ok) return `failed ${jobId}: ${outcome.value.detail || `subagent ${jobId} could not be stopped`}`
    succeeded += 1
    return `ok ${jobId}: ${outcome.value.detail || `stopped subagent ${jobId}`}`
  })
  return { ok: succeeded > 0, output: formatBatchSummary("subagent_stop", parsed.values.length, succeeded, lines) }
}

async function executeProgress(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["stage", "summary"])
  if (extra !== undefined) return fail(extra)
  const summary = requiredText(args, "summary")
  if (summary.problem !== undefined || summary.value === undefined) return fail(summary.problem ?? "summary is required")
  const stage = readText(args, "stage")
  if (stage.problem !== undefined) return fail(stage.problem)
  try {
    deps.onProgress({
      ...(stage.value === undefined ? {} : { stage: stage.value }),
      summary: summary.value,
    })
  } catch (error) {
    return fail(`focus_report_progress failed: ${errorText(error)}`)
  }
  return ok(`progress recorded${stage.value === undefined ? "" : ` (${stage.value})`}: ${summary.value}`)
}
async function executeAskUser(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["question", "options"])
  if (extra !== undefined) return fail(extra)
  const invalid = askArgsValidationError(args, "focus_ask_user")
  if (invalid !== undefined) return fail(invalid)
  const request = askRequest(args)
  const options = request.options.map((option) => option.trim()).filter((option) => option !== "")
  let reply: { questionId: string }
  try {
    reply = await deps.onAskUser({
      question: request.text,
      ...(options.length === 0 ? {} : { options }),
    })
  } catch (error) {
    return fail(`focus_ask_user failed: ${errorText(error)}`)
  }
  return ok(`waiting_human: question ${reply.questionId} recorded`)
}

function completionEvidence(extra: readonly string[] | undefined, verified: readonly string[]): string[] {
  const merged = [...(extra ?? []), ...verified]
  return [...new Set(merged)]
}

function failedOutcomeLines(verdict: ChecksGateVerdict): string[] {
  return verdict.outcomes
    .filter((outcome) => !outcome.met)
    .map((outcome) => `失败检查：${focusCheckText(outcome.check)} → ${outcome.detail}`)
}

async function executeSubmitCompletion(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["summary", "evidence", "deliverable"])
  if (extra !== undefined) return fail(extra)
  const summary = requiredText(args, "summary")
  if (summary.problem !== undefined || summary.value === undefined) return fail(summary.problem ?? "summary is required")
  const deliverable = requiredText(args, "deliverable")
  if (deliverable.problem !== undefined || deliverable.value === undefined) return fail(deliverable.problem ?? "deliverable is required")
  const extraEvidence = readTextList(args, "evidence")
  if (extraEvidence.problem !== undefined) return fail(extraEvidence.problem)
  if (!hasMachineChecks(deps.checks)) {
    if (deps.deployRequired) {
      const failure = NO_DEPLOY_CHECK, lines = [`不能标 done：${failure}`]
      deps.onCompletionFailed?.({ summary: summary.value, failure, lines })
      return fail(lines.join("\n"))
    }
    await deps.onVerifiedDone?.({ summary: summary.value, evidence: completionEvidence(extraEvidence.values, []), deliverable: deliverable.value })
    return ok("done：无机器检查（report-only），按交付物直接收尾")
  }
  let verdict: ChecksGateVerdict
  try {
    verdict = await deps.verifyChecks(deps.checks, { cwd: deps.cwd, deployRequired: deps.deployRequired })
  } catch (error) {
    return fail(`验收执行失败：${errorText(error)}`)
  }
  if (verdict.passed === true) {
    const evidence = completionEvidence(extraEvidence.values, verdict.evidence)
    await deps.onVerifiedDone?.({ summary: summary.value, evidence, deliverable: deliverable.value })
    return ok(`done：${deps.checks.length} 条检查全过`)
  }
  const failure = verdict.failureSummary ?? "验收未通过"
  const lines = [`不能标 done：${failure}`, ...failedOutcomeLines(verdict)]
  deps.onCompletionFailed?.({ summary: summary.value, failure, lines })
  return fail(lines.join("\n"))
}
const OBJECT_SCHEMA = (properties: Record<string, unknown>, required: string[]): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

const DISPATCH_ITEM_PROPERTIES = {
  task: {
    type: "string",
    description: "Full task text for the worker; state the deliverable and the expected plain-text report format (what changed, what tests ran, evidence, open questions; no HTML report unless the task explicitly needs visualization or long analysis).",
  },
  cwd: { type: "string", description: "Working directory; defaults to the focus cwd." },
  readOnly: {
    type: "boolean",
    description: "true gives the worker a read-only toolset (read/grep/find/ls + search_context/recall/remember) for recon or review.",
  },
  role: { type: "string", enum: [...FOCUS_SUBAGENT_ROLES], description: "Optional legacy role label." },
  model: { type: "string", description: "Optional model override." },
  thinking: { type: "string", description: "Optional thinking level." },
}

function dispatchTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "dispatch_subagent",
    description:
      "Dispatch ONE worker for this focus: prefer delegating independent or multi-file work instead of doing it yourself. " +
      "It shares the focus cwd (no separate worktree) and starts immediately when a slot is free; " +
      "over the per-focus limit it queues automatically and starts when a slot frees up. For concurrent writers, assign non-overlapping files in the task or run them serially. You get its job id back, " +
      "collect it with subagent_wait (subagent_status shows status after a timeout) and stop it with subagent_stop. " +
      "Set readOnly:true for a read-only recon/review worker (only read/grep/find/ls + search_context/recall/remember). " +
      "To start several workers at once, call dispatch_workers instead (one call, N workers in parallel). " +
      "Write the task text so it states the deliverable and the plain-text report format (no HTML report by default). " +
      "Budget limits are enforced before dispatch; concurrency excess queues instead of failing.",
    parameters: OBJECT_SCHEMA(DISPATCH_ITEM_PROPERTIES, ["task"]),
    async execute(args) {
      return await executeDispatch(deps, args)
    },
  }
}

function dispatchWorkersTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "dispatch_workers",
    description:
      "PREFER this over doing the work yourself whenever you have 2 or more independent tasks: dispatch N workers in ONE call, " +
      "every item starts concurrently, each worker gets its own job directory and pi session, but workers share the focus cwd: " +
      "give concurrent writers non-overlapping files in their tasks or run them serially. " +
      `Accepts up to ${FOCUS_WORKER_BATCH_LIMIT} items (1–${FOCUS_WORKER_BATCH_LIMIT}); every valid task is accepted, and items beyond the per-focus ` +
      "concurrency limit wait in a FIFO queue and start automatically as running workers finish. Every task text must state " +
      "its deliverable and expected plain-text report (what changed, what tests ran, evidence, open questions; no HTML report unless the task explicitly needs visualization or long analysis). Follow it with " +
      "subagent_wait to collect every result. " +
      "Use readOnly:true on an item for a read-only recon/review worker.",
    parameters: OBJECT_SCHEMA(
      {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: FOCUS_WORKER_BATCH_LIMIT,
          description: `The workers to start in parallel (1–${FOCUS_WORKER_BATCH_LIMIT} items); each item is { task, cwd?, readOnly?, role?, model?, thinking? }.`,
          items: OBJECT_SCHEMA(DISPATCH_ITEM_PROPERTIES, ["task"]),
        },
      },
      ["tasks"],
    ),
    async execute(args) {
      return await executeDispatchWorkers(deps, args)
    },
  }
}

function waitTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "subagent_wait",
    description:
      "Wait for this focus's workers and return every worker's result summary (settled/running lists plus per-worker state, " +
      "worktree, branch and output tail). " +
      "With no jobIds it waits for all of this focus's active workers; all:true waits for every target and any:true returns " +
      "as soon as one settles (all and any are mutually exclusive). " +
      "Pass timeoutMs (default 120000, max 600000) to bound the wait: on timeout the still-running workers are " +
      "reported as running and keep working — use subagent_status to inspect them instead of polling, or call " +
      "subagent_wait again to keep waiting.",
    parameters: OBJECT_SCHEMA(
      {
        jobIds: { type: "array", items: { type: "string" }, description: "Optional specific job ids owned by this focus." },
        all: { type: "boolean", description: "Wait for all targets (default true)." },
        any: { type: "boolean", description: "Return as soon as any one target settles." },
        timeoutMs: { type: "integer", minimum: 1, maximum: FOCUS_WAIT_MAX_MS, description: `Maximum wait in integer milliseconds, range 1–${FOCUS_WAIT_MAX_MS}; default ${FOCUS_WAIT_DEFAULT_MS}, max ${FOCUS_WAIT_MAX_MS} (above max rejected with a fix hint).` },
      },
      [],
    ),
    async execute(args) {
      return await executeWait(deps, args)
    },
  }
}

function statusTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "subagent_status",
    description:
      "Read subagent status for this focus only. Querying another focus subagent is refused. " +
      "Use jobIds to inspect multiple subagents owned by this focus in one call.",
    parameters: OBJECT_SCHEMA(
      {
        jobId: { type: "string", description: "Optional specific subagent job id owned by this focus." },
        jobIds: {
          type: "array",
          items: { type: "string" },
          description: `Optional multiple subagent job ids owned by this focus (up to ${FOCUS_SUBAGENT_BATCH_LIMIT}); inspects them in one call.`,
        },
      },
      [],
    ),
    async execute(args) {
      return await executeStatus(deps, args)
    },
  }
}

function stopTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "subagent_stop",
    description:
      "Stop a subagent owned by this focus. Cross-focus subagent stops are refused. " +
      "Use jobIds to stop multiple subagents owned by this focus in one call.",
    parameters: OBJECT_SCHEMA(
      {
        jobId: { type: "string", description: "Subagent job id owned by this focus." },
        jobIds: {
          type: "array",
          items: { type: "string" },
          description: `Optional multiple subagent job ids owned by this focus (up to ${FOCUS_SUBAGENT_BATCH_LIMIT}); stops them in one call.`,
        },
        reason: { type: "string", description: "Optional reason recorded for the stop." },
      },
      [],
    ),
    async execute(args) {
      return await executeStop(deps, args)
    },
  }
}

function progressTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "focus_report_progress",
    description: "Record the current stage and a concise progress summary for this focus.",
    parameters: OBJECT_SCHEMA(
      {
        stage: { type: "string", description: "Optional current stage label." },
        summary: { type: "string", description: "What has been done and what comes next." },
      },
      ["summary"],
    ),
    async execute(args) {
      return await executeProgress(deps, args)
    },
  }
}

function askUserTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "focus_ask_user",
    description: FOCUS_ASK_USER_DESCRIPTION,
    parameters: FOCUS_ASK_USER_PARAMETERS,
    async execute(args) {
      return await executeAskUser(deps, args)
    },
  }
}

function submitCompletionTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "focus_submit_completion",
    description:
      "The only completion entry for this focus: run the deterministic checks. Passing checks record done; " +
      "a report-only focus with no machine checks records done from its deliverable and evidence; deployRequired focuses still need a deploy check; " +
      "failed checks return details so the focus can fix and retry. " +
      "summary and deliverable are required; deliverable is the complete final user-facing delivery — what was done and what was produced, plain text by default (files, paths, commits, ids/links, test numbers, evidence), including a complete closed intelligent-ui fence when the goal requires a card, or a .previews/*.html report path only when a visualization/long analysis report was actually needed or requested. focus_submit_completion settles and hibernates the focus immediately, so no separate final reply is delivered afterwards.",
    parameters: OBJECT_SCHEMA(
      {
        summary: { type: "string", description: "One line summary of the finished work." },
        deliverable: {
          type: "string",
          description: "Final user-facing delivery shown on the focus detail and in main's automatic report: what was done and what was produced (plain text by default: files, paths, commits, ids/links, test numbers, evidence; a complete closed intelligent-ui fence when the goal requires a card; a .previews/*.html report path only when visualization/long analysis was actually needed or requested). focus_submit_completion settles immediately, so put everything the user should see here.",
        },
        evidence: { type: "array", items: { type: "string" }, description: "Optional supporting evidence." },
      },
      ["summary", "deliverable"],
    ),
    async execute(args) {
      return await executeSubmitCompletion(deps, args)
    },
  }
}

export function createFocusAgentTools(deps: FocusToolDeps): ToolSpec[] {
  return [
    dispatchTool(deps),
    dispatchWorkersTool(deps),
    waitTool(deps),
    statusTool(deps),
    stopTool(deps),
    progressTool(deps),
    createFocusStageTool(deps.onStage),
    askUserTool(deps),
    submitCompletionTool(deps),
    ...createFocusMemoryTools(deps),
  ]
}
