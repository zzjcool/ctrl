import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { createRecallTool } from "../memory/recall.ts"
import { createSharedRememberTool, focusMemoryOrigin } from "../memory/shared-memory.ts"
import type { FocusBudgetVerdict } from "../kernel/focus/actor-state.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { NO_EXECUTABLE_CHECKS, focusCheckText } from "../kernel/focus/checks.ts"
import type { FocusActorLimits } from "../ports/focus-actor.ts"
import type { FocusGuardrails } from "./guardrails.ts"

export const FOCUS_AGENT_TOOL_NAMES = [
  "dispatch_subagent",
  "subagent_status",
  "subagent_stop",
  "focus_report_progress",
  "focus_ask_user",
  "focus_submit_completion",
  "recall",
  "remember",
] as const

export type FocusAgentToolName = (typeof FOCUS_AGENT_TOOL_NAMES)[number]

export const FOCUS_SUBAGENT_ROLES = ["worker", "scout", "builder", "reviewer"] as const

export interface SubagentDispatchRequest {
  task: string
  cwd: string
  focusId: string
  leaf: true
  nested: false
  role?: string
  model?: string
  thinking?: string
}

export interface SubagentDispatchReply {
  ok: boolean
  jobId?: string
  id?: string
  output?: string
  detail?: string
  state?: string
  error?: string
}

export interface SubagentStatusView {
  jobId?: string
  id?: string
  focusId?: string
  state?: string
  detail?: string
  [key: string]: unknown
}

export interface FocusCheckOutcome {
  check: FocusCheck
  met: boolean
  detail: string
}

export type CheckOutcome = FocusCheckOutcome

export interface ChecksGateVerdict {
  passed: boolean
  outcomes: FocusCheckOutcome[]
  evidence: string[]
  failureSummary?: string
  requiresHumanReview?: boolean
}

export interface FocusToolDeps {
  focusId: string
  cwd: string
  memoryDb?: MemoryDb
  repo?: string
  checks: readonly FocusCheck[]
  deployRequired: boolean
  guardrails: FocusGuardrails
  usage: () => { tokens: number; steps: number; globalTokens: number }
  limits: FocusActorLimits
  dispatchSubagent(input: SubagentDispatchRequest): Promise<SubagentDispatchReply>
  readSubagent(jobId?: string): SubagentStatusView[]
  stopSubagent(jobId: string, reason?: string): Promise<{ ok: boolean; detail: string }>
  verifyChecks(
    checks: readonly FocusCheck[],
    opts: { cwd: string; deployRequired: boolean },
  ): Promise<ChecksGateVerdict>
  onProgress(input: { stage?: string; summary: string }): void
  onAskUser(input: { question: string; options?: string[] }): Promise<{ questionId: string }>
  onVerifiedDone(input: { summary: string; evidence: string[]; deliverable: string }): Promise<void>
  onNeedsHumanReview(input: { summary: string; reason: string; deliverable: string }): Promise<void>
  onBudgetExceeded(verdict: FocusBudgetVerdict): Promise<void>
  onCompletionFailed?(input: { summary: string; failure: string; lines: string[] }): void
}

type ParsedText = { value?: string; problem?: string }

function readText(args: Record<string, unknown>, key: string): ParsedText {
  const raw = args[key]
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "string") return { problem: `${key} must be a string` }
  const value = raw.trim()
  if (value === "") return { problem: `${key} must be a non-empty string` }
  return { value }
}

function requiredText(args: Record<string, unknown>, key: string): ParsedText {
  const parsed = readText(args, key)
  if (parsed.problem !== undefined) return parsed
  if (parsed.value === undefined) return { problem: `${key} is required` }
  return parsed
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

function unknownKeys(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== undefined)
  if (extra.length === 0) return undefined
  return `unexpected parameter(s): ${extra.join(", ")}`
}

function fail(output: string): ToolResult {
  return { ok: false, output }
}

function ok(output: string): ToolResult {
  return { ok: true, output }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function viewJobId(view: SubagentStatusView): string {
  if (typeof view.jobId === "string" && view.jobId !== "") return view.jobId
  return typeof view.id === "string" ? view.id : ""
}

async function budgetGate(deps: FocusToolDeps): Promise<ToolResult | undefined> {
  const usage = deps.usage()
  const verdict = deps.guardrails.checkBudget({
    focusId: deps.focusId,
    usedTokens: usage.tokens,
    usedSteps: usage.steps,
    ...(deps.limits.maxTokens === undefined ? {} : { maxTokens: deps.limits.maxTokens }),
    ...(deps.limits.maxSteps === undefined ? {} : { maxSteps: deps.limits.maxSteps }),
    globalUsedTokens: usage.globalTokens,
    ...(deps.limits.globalMaxTokens === undefined ? {} : { globalMaxTokens: deps.limits.globalMaxTokens }),
  })
  if (!verdict.exceeded) return undefined
  await deps.onBudgetExceeded?.(verdict)
  return fail(`预算熔断（${verdict.scope ?? "unknown"}）：${verdict.reason ?? "limit reached"}`)
}

function ownedViews(deps: FocusToolDeps, jobId: string): { owned: boolean; views: SubagentStatusView[] } {
  const scopes = deps.guardrails.scopes
  const owner = scopes.ownerOf(jobId)
  if (owner !== undefined) {
    if (owner !== deps.focusId) return { owned: false, views: [] }
    return { owned: true, views: deps.readSubagent(jobId) }
  }
  if (scopes.ownsSubagent(deps.focusId, jobId)) {
    return { owned: true, views: deps.readSubagent(jobId) }
  }
  const views = deps.readSubagent(jobId)
  const foreign = views.some((view) => typeof view.focusId === "string" && view.focusId !== deps.focusId)
  const matching = views.some((view) => view.focusId === deps.focusId)
  if (!foreign && matching) return { owned: true, views }
  return { owned: false, views: [] }
}

function filterOwnedViews(deps: FocusToolDeps, views: readonly SubagentStatusView[]): SubagentStatusView[] {
  const scopes = deps.guardrails.scopes
  return views.filter((view) => {
    if (typeof view.focusId === "string") return view.focusId === deps.focusId
    const jobId = viewJobId(view)
    if (jobId === "") return false
    return scopes.ownsSubagent(deps.focusId, jobId)
  })
}

async function executeDispatch(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["task", "cwd", "role", "model", "thinking"])
  if (extra !== undefined) return fail(extra)
  const task = requiredText(args, "task")
  if (task.problem !== undefined || task.value === undefined) return fail(task.problem ?? "task is required")
  const cwd = readText(args, "cwd")
  if (cwd.problem !== undefined) return fail(cwd.problem)
  const role = readText(args, "role")
  if (role.problem !== undefined) return fail(role.problem)
  if (role.value !== undefined && !(FOCUS_SUBAGENT_ROLES as readonly string[]).includes(role.value)) {
    return fail(`role must be a leaf role: ${FOCUS_SUBAGENT_ROLES.join("/")}`)
  }
  const model = readText(args, "model")
  if (model.problem !== undefined) return fail(model.problem)
  const thinking = readText(args, "thinking")
  if (thinking.problem !== undefined) return fail(thinking.problem)
  const blocked = await budgetGate(deps)
  if (blocked !== undefined) return blocked
  const slot = deps.guardrails.scopes.checkSlot(deps.focusId)
  if (!slot.ok) return fail(slot.reason)
  const request: SubagentDispatchRequest = {
    task: task.value,
    cwd: cwd.value ?? deps.cwd,
    focusId: deps.focusId,
    leaf: true,
    nested: false,
    ...(role.value === undefined ? {} : { role: role.value }),
    ...(model.value === undefined ? {} : { model: model.value }),
    ...(thinking.value === undefined ? {} : { thinking: thinking.value }),
  }
  let reply: SubagentDispatchReply
  try {
    reply = await deps.dispatchSubagent(request)
  } catch (error) {
    return fail(`dispatch_subagent failed: ${errorText(error)}`)
  }
  if (!reply.ok) return fail(reply.output ?? reply.detail ?? reply.error ?? "dispatch_subagent failed")
  const jobId = reply.jobId ?? reply.id
  if (jobId !== undefined && jobId !== "") {
    const acquired = deps.guardrails.scopes.acquire(deps.focusId, jobId)
    if (!acquired.ok) {
      await deps.stopSubagent(jobId, acquired.reason).catch(() => undefined)
      return fail(acquired.reason)
    }
  }
  const detail = reply.output ?? reply.detail
  const label = jobId === undefined || jobId === "" ? "subagent" : `subagent ${jobId}`
  return ok(`${label} dispatched${detail === undefined ? "" : `: ${detail}`}`)
}

async function executeStatus(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["jobId", "id"])
  if (extra !== undefined) return fail(extra)
  const rawId = args.jobId ?? args.id
  if (rawId !== undefined && rawId !== null) {
    if (typeof rawId !== "string" || rawId.trim() === "") return fail("jobId must be a non-empty string")
    const jobId = rawId.trim()
    const owned = ownedViews(deps, jobId)
    if (!owned.owned) return fail(`subagent ${jobId} does not belong to focus ${deps.focusId}`)
    const views = owned.views.filter((view) => {
      const id = viewJobId(view)
      if (view.focusId !== undefined && view.focusId !== deps.focusId) return false
      return id === "" || id === jobId
    })
    return ok(JSON.stringify(views))
  }
  let views: SubagentStatusView[]
  try {
    views = deps.readSubagent()
  } catch (error) {
    return fail(`subagent_status failed: ${errorText(error)}`)
  }
  return ok(JSON.stringify(filterOwnedViews(deps, views)))
}

async function executeStop(deps: FocusToolDeps, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["jobId", "id", "reason"])
  if (extra !== undefined) return fail(extra)
  const rawId = args.jobId ?? args.id
  if (typeof rawId !== "string" || rawId.trim() === "") return fail("jobId is required")
  const jobId = rawId.trim()
  const reason = readText(args, "reason")
  if (reason.problem !== undefined) return fail(reason.problem)
  const owned = ownedViews(deps, jobId)
  if (!owned.owned) return fail(`subagent ${jobId} does not belong to focus ${deps.focusId}`)
  let stopped: { ok: boolean; detail: string }
  try {
    stopped = await deps.stopSubagent(jobId, reason.value)
  } catch (error) {
    return fail(`subagent_stop failed: ${errorText(error)}`)
  }
  if (!stopped.ok) return fail(stopped.detail || `subagent ${jobId} could not be stopped`)
  deps.guardrails.scopes.release(deps.focusId, jobId)
  return ok(stopped.detail || `stopped subagent ${jobId}`)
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
  const question = requiredText(args, "question")
  if (question.problem !== undefined || question.value === undefined) return fail(question.problem ?? "question is required")
  const options = readTextList(args, "options")
  if (options.problem !== undefined) return fail(options.problem)
  let reply: { questionId: string }
  try {
    reply = await deps.onAskUser({
      question: question.value,
      ...(options.values === undefined || options.values.length === 0 ? {} : { options: options.values }),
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
  if (deliverable.problem !== undefined || deliverable.value === undefined) {
    return fail(deliverable.problem ?? "deliverable is required")
  }
  const extraEvidence = readTextList(args, "evidence")
  if (extraEvidence.problem !== undefined) return fail(extraEvidence.problem)
  let verdict: ChecksGateVerdict
  try {
    verdict = await deps.verifyChecks(deps.checks, { cwd: deps.cwd, deployRequired: deps.deployRequired })
  } catch (error) {
    return fail(`验收执行失败：${errorText(error)}`)
  }
  if (verdict.requiresHumanReview === true) {
    const reason = verdict.failureSummary ?? NO_EXECUTABLE_CHECKS
    await deps.onNeedsHumanReview?.({ summary: summary.value, reason, deliverable: deliverable.value })
    return ok(`waiting_human：${reason}`)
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

function dispatchTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "dispatch_subagent",
    description:
      "Dispatch one leaf subagent for this focus. Budget and concurrency limits are enforced before dispatch; " +
      "the request is always a non-nested leaf and defaults to the focus cwd.",
    parameters: OBJECT_SCHEMA(
      {
        task: { type: "string", description: "Full task text for the leaf subagent." },
        cwd: { type: "string", description: "Working directory; defaults to the focus cwd." },
        role: { type: "string", enum: [...FOCUS_SUBAGENT_ROLES], description: "Leaf subagent role." },
        model: { type: "string", description: "Optional model override." },
        thinking: { type: "string", description: "Optional thinking level." },
      },
      ["task"],
    ),
    async execute(args) {
      return await executeDispatch(deps, args)
    },
  }
}

function statusTool(deps: FocusToolDeps): ToolSpec {
  return {
    name: "subagent_status",
    description: "Read subagent status for this focus only. Querying another focus subagent is refused.",
    parameters: OBJECT_SCHEMA(
      { jobId: { type: "string", description: "Optional specific subagent job id owned by this focus." } },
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
    description: "Stop a subagent owned by this focus. Cross-focus subagent stops are refused.",
    parameters: OBJECT_SCHEMA(
      {
        jobId: { type: "string", description: "Subagent job id owned by this focus." },
        reason: { type: "string", description: "Optional reason recorded for the stop." },
      },
      ["jobId"],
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
    description: "Ask the human a non-empty question and move this focus to waiting_human.",
    parameters: OBJECT_SCHEMA(
      {
        question: { type: "string", description: "The question for the human." },
        options: { type: "array", items: { type: "string" }, description: "Optional answer choices." },
      },
      ["question"],
    ),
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
      "missing machine checks go to waiting_human; failed checks return details so the focus can fix and retry. " +
      "deliverable is required: markdown saying what was done and what was produced (files, paths, commits, reports, links).",
    parameters: OBJECT_SCHEMA(
      {
        summary: { type: "string", description: "One line summary of the finished work." },
        deliverable: {
          type: "string",
          description: "Deliverable shown on the focus detail: what was done and what was produced (markdown: files, paths, commits, reports, links).",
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

function recallTool(deps: FocusToolDeps): ToolSpec {
  return createRecallTool({ db: deps.memoryDb })
}

function rememberTool(deps: FocusToolDeps): ToolSpec {
  return createSharedRememberTool({ db: deps.memoryDb, origin: focusMemoryOrigin(deps.focusId) })
}

export function createFocusAgentTools(deps: FocusToolDeps): ToolSpec[] {
  return [
    dispatchTool(deps),
    statusTool(deps),
    stopTool(deps),
    progressTool(deps),
    askUserTool(deps),
    submitCompletionTool(deps),
    recallTool(deps),
    rememberTool(deps),
  ]
}
