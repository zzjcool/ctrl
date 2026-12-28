import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import { FOCUS_CHECK_GUIDE, MAX_FOCUS_CHECKS, focusChecksRefusal, normalizeFocusChecks } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { FOCUS_DEPENDS_ON_LIMIT, FOCUS_DEPENDS_ON_MAX, FOCUS_DEPENDS_ON_MAX_HARD } from "../kernel/focus/dependencies.ts"
import { FOCUS_KEY_MAX } from "../kernel/focus/rules.ts"
import { MAX_FOCUS_TITLE } from "../kernel/focus/state.ts"
import { FOCUS_OPEN_STAGES_REQUIRED, FOCUS_STAGE_GUIDE, validateFocusStageList } from "./stage.ts"
import { isFocusMessageMode } from "../ports/focus-actor.ts"
import type { FocusMessageMode } from "../ports/focus-actor.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import { countLimit, limitExceededMessage } from "../shared/limits.ts"
import { formatBatchSummary, parseStringBatch, runBoundedBatch } from "../shared/tool-batch.ts"
import type { FocusActorService } from "./service.ts"
import type { FocusOpenInput } from "./service-helpers.ts"
import { focusTitleProblem } from "./service-helpers.ts"
import { FOCUS_CHECK_ITEM_SCHEMA } from "./tool-limits.ts"
import { findSimilarSettledFocuses, formatSimilarFocusHint } from "./similar-focus.ts"
import { INSPECT_SECTION_DEFAULT_LIMIT, INSPECT_SECTION_MAX_LIMIT, executeInspect } from "./inspect-view.ts"
import { FOCUS_OPEN_MACHINE_PROPERTIES, parseOpenMachineFields } from "./open-machine-fields.ts"

export const MAIN_FOCUS_TOOL_NAMES = [
  "focus_open",
  "focus_message",
  "focus_update",
  "focus_inspect",
  "focus_drop",
] as const

export const FOCUS_OPEN_BATCH_LIMIT = 8

export const FOCUS_OPEN_BATCH_LIMIT_HARD = countLimit(FOCUS_OPEN_BATCH_LIMIT).hard

export const FOCUS_INSPECT_BATCH_LIMIT = 20

export const FOCUS_DROP_BATCH_LIMIT = 16

const FOCUS_UPDATE_ARG_KEYS = ["focus_id", "title", "goal", "checks", "deploy_required", "repo", "cwd", "token_budget", "max_steps", "stages", "reopen", "note", "depends_on"]

interface ParsedText {
  value?: string
  problem?: string
}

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

function readBoolean(args: Record<string, unknown>, key: string): { value?: boolean; problem?: string } {
  const raw = args[key]
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "boolean") return { problem: `${key} must be a boolean` }
  return { value: raw }
}

function readPositiveInt(args: Record<string, unknown>, key: string): { value?: number; problem?: string } {
  const raw = args[key]
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    return { problem: `${key} must be a positive integer` }
  }
  return { value: raw }
}

function readNullableText(
  args: Record<string, unknown>,
  key: string,
): { provided: boolean; value?: string | null; problem?: string } {
  const raw = args[key]
  if (raw === undefined) return { provided: false }
  if (raw === null) return { provided: true, value: null }
  if (typeof raw !== "string") return { provided: true, problem: `${key} must be a string or null` }
  const value = raw.trim()
  if (value === "") return { provided: true, problem: `${key} must be a non-empty string or null` }
  return { provided: true, value }
}

function readNullablePositiveInt(
  args: Record<string, unknown>,
  key: string,
): { provided: boolean; value?: number | null; problem?: string } {
  const raw = args[key]
  if (raw === undefined) return { provided: false }
  if (raw === null) return { provided: true, value: null }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    return { provided: true, problem: `${key} must be a positive integer or null` }
  }
  return { provided: true, value: raw }
}

function unknownKeys(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== undefined)
  if (extra.length === 0) return undefined
  return `unexpected parameter(s): ${extra.join(", ")}`
}

function ok(output: string): ToolResult {
  return { ok: true, output }
}

function fail(output: string): ToolResult {
  return { ok: false, output }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function objectSchema(properties: Record<string, unknown>, required: string[]): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

const FOCUS_OPEN_SINGLE_KEYS = [
  "title",
  "goal",
  "stages",
  "repo",
  "checks",
  "deploy_required",
  "token_budget",
  "max_steps",
  "role",
  "machine", "cwd",
  "key",
  "depends_on",
] as const

export const FOCUS_OPEN_ITEM_PROPERTIES: Record<string, JsonSchema> = {
  title: {
    type: "string",
    description: `Short focus title; required, 1–${MAX_FOCUS_TITLE} Unicode characters (over ${MAX_FOCUS_TITLE} rejected with a fix hint).`,
  },
  goal: { type: "string", description: "The task goal given to the focus actor; required non-empty text (put lengthy details here, no fixed length cap). Default to plain-text deliverables; only require an HTML report (.previews/<name>.html, <300KB self-contained) when the task needs charts/screenshots/visual comparison, long analysis, or the human explicitly asks — small tasks must not write HTML reports." },
  stages: {
    type: "array",
    items: { type: "string" },
    description: `Required. Ordered stage list bound to the focus: ${FOCUS_STAGE_GUIDE}; the first stage becomes current.`,
  },
  repo: { type: "string", description: "Optional repository name or path." },
  checks: {
    type: "array",
    maxItems: MAX_FOCUS_CHECKS,
    items: FOCUS_CHECK_ITEM_SCHEMA,
    description: `Optional machine-checkable acceptance checks: ${FOCUS_CHECK_GUIDE}. Omit or pass [] for a report-only focus: completion is accepted from deliverable and evidence without machine checks.`,
  },
  deploy_required: { type: "boolean", description: "Whether a deploy check is required." },
  token_budget: { type: "number", description: "Optional token budget." },
  max_steps: { type: "number", description: "Optional step budget." },
  role: {
    type: "string",
    description:
      "Optional role id or name; snapshots the role's system prompt, default workdir, available machines and optional skills/MCP/extensions into the new focus. When repo is omitted, a role workdir becomes repo and cwd.",
  },
  ...FOCUS_OPEN_MACHINE_PROPERTIES,
  key: {
    type: "string",
    description: `Optional stable short slug for idempotency (e.g. runnel-ui-a); normalized to letters/digits/hyphens, at most ${FOCUS_KEY_MAX} characters (longer rejected). Repeating a live key returns that existing focus instead of creating a duplicate, and downstream depends_on can reference it.`,
  },
  depends_on: {
    type: "array",
    items: { type: "string" },
    maxItems: FOCUS_DEPENDS_ON_MAX,
    description: `Optional prerequisite focus ids or keys (up to ${FOCUS_DEPENDS_ON_MAX}). While any prerequisite is unsettled, this focus queues automatically and starts once every prerequisite lands done.`,
  },
}

export const FOCUS_OPEN_ITEM_SCHEMA: JsonSchema = objectSchema(FOCUS_OPEN_ITEM_PROPERTIES, ["title", "goal", "stages"])

const FOCUS_OPEN_PARAMETERS: JsonSchema = objectSchema(
  {
    ...FOCUS_OPEN_ITEM_PROPERTIES,
    items: {
      type: "array",
      minItems: 1,
      maxItems: FOCUS_OPEN_BATCH_LIMIT,
      items: FOCUS_OPEN_ITEM_SCHEMA,
      description:
        `Batch open up to 8 independent Focus Agents in one call (each requires title, goal and stages: ${FOCUS_STAGE_GUIDE}). Prefer items when routing 2+ independent jobs in one turn; pass either single-focus fields or items, not both.`,
    },
  },
  [],
)

function readStages(args: Record<string, unknown>): { value?: string[]; problem?: string } {
  if (args.stages === undefined) return {}
  const checked = validateFocusStageList(args.stages)
  if (!checked.ok) return { problem: checked.error }
  return { value: checked.values }
}

function readRequiredStages(args: Record<string, unknown>): { value?: string[]; problem?: string } {
  if (args.stages === undefined || args.stages === null) return { problem: FOCUS_OPEN_STAGES_REQUIRED }
  return readStages(args)
}

function readMode(args: Record<string, unknown>): { value?: FocusMessageMode; problem?: string } {
  const parsed = readText(args, "mode")
  if (parsed.problem !== undefined) return { problem: parsed.problem }
  if (parsed.value === undefined) return {}
  if (!isFocusMessageMode(parsed.value)) return { problem: "mode must be one of normal, steer, follow_up, redirect" }
  return { value: parsed.value }
}

function readRole(args: Record<string, unknown>): { value?: string; problem?: string } {
  const raw = args.role
  if (raw === undefined) return {}
  if (typeof raw !== "string") return { problem: "role must be a string" }
  const trimmed = raw.trim()
  if (trimmed === "") return { problem: "role must be a non-empty string" }
  return { value: trimmed }
}

function parseDependsOn(
  raw: unknown,
  field: string,
): { provided: boolean; value?: string[]; problem?: string } {
  if (raw === undefined) return { provided: false }
  if (!Array.isArray(raw)) return { provided: true, problem: `${field} must be an array of strings` }
  if (raw.length > FOCUS_DEPENDS_ON_MAX_HARD) {
    return {
      provided: true,
      problem: limitExceededMessage({
        label: `${field} 收到`,
        current: raw.length,
        spec: FOCUS_DEPENDS_ON_LIMIT,
        kind: "count",
        fix: `请只保留最关键的前 ${FOCUS_DEPENDS_ON_MAX} 个前置 Focus id/key（容错上限 ${FOCUS_DEPENDS_ON_MAX_HARD} 个）`,
      }),
    }
  }
  const seen = new Set<string>()
  const values: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index]
    if (typeof entry !== "string") return { provided: true, problem: `${field}[${index}] must be a non-empty string` }
    const trimmed = entry.trim()
    if (trimmed === "") return { provided: true, problem: `${field}[${index}] must be a non-empty string` }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    values.push(trimmed)
  }
  return { provided: true, value: values }
}

type ParsedOpenItem = { ok: true; input: FocusOpenInput } | { ok: false; error: string }

const FOCUS_OPEN_TRUNCATION_HINT =
  "if arguments were truncated by output length (finish_reason=length), shorten the arguments or split items into smaller batches and retry (若参数被输出长度截断，请缩短参数或拆分 items 后重试)"

function focusOpenValidationError(args: Record<string, unknown>, detail: string): string {
  const keys = Object.keys(args).filter((key) => args[key] !== undefined)
  const received = keys.length === 0 ? "(none)" : keys.join(", ")
  return `${detail}; received keys: ${received}; required: title, goal, stages (batch: use items[] with one object per focus); ${FOCUS_OPEN_TRUNCATION_HINT}`
}

function parseOpenItem(raw: unknown): ParsedOpenItem {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "each focus_open item must be an object" }
  }
  const item = raw as Record<string, unknown>
  const extra = unknownKeys(item, FOCUS_OPEN_SINGLE_KEYS)
  if (extra !== undefined) return { ok: false, error: extra }
  const title = requiredText(item, "title")
  if (title.problem !== undefined || title.value === undefined) {
    return { ok: false, error: focusOpenValidationError(item, title.problem ?? "title is required") }
  }
  const titleProblem = focusTitleProblem(title.value)
  if (titleProblem !== undefined) return { ok: false, error: focusOpenValidationError(item, titleProblem) }
  const goal = requiredText(item, "goal")
  if (goal.problem !== undefined || goal.value === undefined) {
    return { ok: false, error: focusOpenValidationError(item, goal.problem ?? "goal is required") }
  }
  const repo = readText(item, "repo")
  if (repo.problem !== undefined) return { ok: false, error: repo.problem }
  const checksProblem = focusChecksRefusal(item.checks)
  if (checksProblem !== undefined) return { ok: false, error: checksProblem }
  const checks = item.checks === undefined ? [] : (normalizeFocusChecks(item.checks) ?? [])
  const deploy = readBoolean(item, "deploy_required")
  if (deploy.problem !== undefined) return { ok: false, error: deploy.problem }
  const tokenBudget = readPositiveInt(item, "token_budget")
  if (tokenBudget.problem !== undefined) return { ok: false, error: tokenBudget.problem }
  const maxSteps = readPositiveInt(item, "max_steps")
  if (maxSteps.problem !== undefined) return { ok: false, error: maxSteps.problem }
  const stages = readRequiredStages(item)
  if (stages.problem !== undefined) return { ok: false, error: focusOpenValidationError(item, stages.problem) }
  if (stages.value === undefined) return { ok: false, error: focusOpenValidationError(item, FOCUS_OPEN_STAGES_REQUIRED) }
  const role = readRole(item)
  if (role.problem !== undefined) return { ok: false, error: role.problem }
  const location = parseOpenMachineFields(item)
  if (!location.ok) return { ok: false, error: location.error }
  const key = readText(item, "key")
  if (key.problem !== undefined) return { ok: false, error: key.problem }
  const dependsOn = parseDependsOn(item.depends_on, "depends_on")
  if (dependsOn.problem !== undefined) return { ok: false, error: dependsOn.problem }
  const hasDependsOn = dependsOn.value !== undefined && dependsOn.value.length > 0
  return {
    ok: true,
    input: {
      title: title.value,
      goal: goal.value,
      ...(repo.value === undefined ? {} : { repo: repo.value }),
      checks,
      ...(deploy.value === undefined ? {} : { deployRequired: deploy.value }),
      ...(tokenBudget.value === undefined ? {} : { tokenBudget: tokenBudget.value }),
      ...(maxSteps.value === undefined ? {} : { maxSteps: maxSteps.value }),
      stages: stages.value,
      ...(role.value === undefined ? {} : { role: role.value }),
      ...location.fields,
      ...(key.value === undefined ? {} : { key: key.value }),
      ...(hasDependsOn ? { dependsOn: dependsOn.value } : {}),
    },
  }
}

interface OpenOutcome {
  focus: ActorFocusRecord
  hint?: string
  existed: boolean
}

type OpenBatchOutcome = { ok: true; value: OpenOutcome } | { ok: false; error: unknown }

async function openSingleFocus(service: FocusActorService, input: FocusOpenInput): Promise<OpenOutcome> {
  const existedIds = new Set(service.listFocusRecords().map((item) => item.id))
  const focus = await service.openFocus(input)
  const existed = input.key !== undefined && existedIds.has(focus.id)
  const similar = findSimilarSettledFocuses(
    { title: input.title, ...(input.repo === undefined ? {} : { repo: input.repo }) },
    service.listFocusRecords(),
  )
  const hint = formatSimilarFocusHint(similar)
  return hint === undefined ? { focus, existed } : { focus, hint, existed }
}

function formatOpenReceipt(focus: ActorFocusRecord, input: FocusOpenInput, existed: boolean): string {
  if (existed && input.key !== undefined) {
    const keyPart = focus.key === undefined ? "" : `, key: ${focus.key}`
    return `reused existing focus ${focus.id}: ${focus.title} (state: ${focus.actorState}${keyPart})`
  }
  const dependsOn = focus.dependsOn ?? []
  if (focus.actorState === "queued" && dependsOn.length > 0) {
    return `queued focus ${focus.id}: ${focus.title} (waiting on ${dependsOn.join(", ")})`
  }
  return `opened focus ${focus.id}: ${focus.title}`
}

async function runOpenBatch(
  service: FocusActorService,
  parsedItems: readonly FocusOpenInput[],
): Promise<OpenBatchOutcome[]> {
  const independent: Array<{ item: FocusOpenInput; index: number }> = []
  const dependent: Array<{ item: FocusOpenInput; index: number }> = []
  parsedItems.forEach((item, index) => {
    if ((item.dependsOn?.length ?? 0) > 0) dependent.push({ item, index })
    else independent.push({ item, index })
  })
  if (dependent.length === 0) {
    return await runBoundedBatch(parsedItems, 4, (item) => openSingleFocus(service, item))
  }
  const outcomes = new Array<OpenBatchOutcome>(parsedItems.length)
  const independentOutcomes = await runBoundedBatch(independent, 4, (entry) => openSingleFocus(service, entry.item))
  independentOutcomes.forEach((outcome, position) => {
    const index = independent[position]?.index
    if (index !== undefined) outcomes[index] = outcome
  })
  for (const entry of dependent) {
    try {
      outcomes[entry.index] = { ok: true, value: await openSingleFocus(service, entry.item) }
    } catch (error) {
      outcomes[entry.index] = { ok: false, error }
    }
  }
  return outcomes
}

function formatOpenBatch(parsedItems: readonly FocusOpenInput[], outcomes: readonly OpenBatchOutcome[]): ToolResult {
  const lines: string[] = []
  let succeeded = 0
  outcomes.forEach((outcome, index) => {
    const position = index + 1
    if (!outcome.ok) {
      lines.push(`#${position} failed: ${errorText(outcome.error)}`)
      return
    }
    succeeded += 1
    const input = parsedItems[index]
    const receipt =
      input === undefined ? `opened focus ${outcome.value.focus.id}: ${outcome.value.focus.title}` : formatOpenReceipt(outcome.value.focus, input, outcome.value.existed)
    const opened = `#${position} ok ${receipt}`
    const hint = outcome.value.hint
    lines.push(hint === undefined || !receipt.startsWith("opened focus ") ? opened : `${opened}\n${hint}`)
  })
  return {
    ok: succeeded > 0,
    output: formatBatchSummary("focus_open", parsedItems.length, succeeded, lines),
  }
}

async function executeOpenBatch(service: FocusActorService, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, [...FOCUS_OPEN_SINGLE_KEYS, "items"])
  if (extra !== undefined) return fail(extra)
  const mixed = FOCUS_OPEN_SINGLE_KEYS.filter((key) => args[key] !== undefined)
  if (mixed.length > 0) {
    return fail(
      "focus_open takes either single-focus fields or items, not both；" +
        "请选择一种：单个 focus 直接传 title/goal/stages，批量则只传 items 数组（每项一个 {title,goal,stages,...}）",
    )
  }
  const raw = args.items
  if (!Array.isArray(raw)) return fail("items must be an array")
  if (raw.length < 1) {
    return fail(
      `items 收到 ${raw.length} 项，必须在 1–${FOCUS_OPEN_BATCH_LIMIT} 项之间` +
      `（items must contain between 1 and ${FOCUS_OPEN_BATCH_LIMIT} focuses, got ${raw.length}）；` +
      `请传至少 1 个 focus 规格（每批 ≤${FOCUS_OPEN_BATCH_LIMIT} 个，容错上限 ${FOCUS_OPEN_BATCH_LIMIT_HARD} 个）`,
    )
  }
  if (raw.length > FOCUS_OPEN_BATCH_LIMIT_HARD) {
    return fail(
      limitExceededMessage({
        label: "items 收到",
        current: raw.length,
        spec: countLimit(FOCUS_OPEN_BATCH_LIMIT),
        kind: "count",
        fix: `请拆成更小的 focus_open(items) 批次或逐个调用 focus_open（每批 ≤${FOCUS_OPEN_BATCH_LIMIT} 个，容错上限 ${FOCUS_OPEN_BATCH_LIMIT_HARD} 个）`,
      }),
    )
  }
  const parsedItems: FocusOpenInput[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const parsed = parseOpenItem(raw[index])
    if (!parsed.ok) return fail(`items[${index}]: ${parsed.error}`)
    parsedItems.push(parsed.input)
  }
  const outcomes = await runOpenBatch(service, parsedItems)
  return formatOpenBatch(parsedItems, outcomes)
}

async function executeOpen(service: FocusActorService, args: Record<string, unknown>): Promise<ToolResult> {
  if (args.items !== undefined) return await executeOpenBatch(service, args)
  const extra = unknownKeys(args, FOCUS_OPEN_SINGLE_KEYS)
  if (extra !== undefined) return fail(extra)
  const parsed = parseOpenItem(args)
  if (!parsed.ok) return fail(parsed.error)
  try {
    const { focus, hint, existed } = await openSingleFocus(service, parsed.input)
    const receipt = formatOpenReceipt(focus, parsed.input, existed)
    const hintable = hint !== undefined && receipt.startsWith("opened focus ")
    return ok(hintable ? `${receipt}\n${hint}` : receipt)
  } catch (error) {
    return fail(errorText(error))
  }
}

async function executeMessage(service: FocusActorService, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["focus_id", "text", "mode", "reopen", "stages"])
  if (extra !== undefined) return fail(extra)
  const focusId = requiredText(args, "focus_id")
  if (focusId.problem !== undefined || focusId.value === undefined) {
    return fail(focusId.problem ?? "focus_id is required")
  }
  const text = requiredText(args, "text")
  if (text.problem !== undefined || text.value === undefined) return fail(text.problem ?? "text is required")
  const mode = readMode(args)
  if (mode.problem !== undefined) return fail(mode.problem)
  const reopen = readBoolean(args, "reopen")
  if (reopen.problem !== undefined) return fail(reopen.problem)
  if (args.stages !== undefined && reopen.value !== true) {
    return fail("stages requires reopen=true on focus_message; use focus_update to replace stages")
  }
  const stages = readStages(args)
  if (stages.problem !== undefined) return fail(stages.problem)
  const result = await service.sendMessage({
    focusId: focusId.value,
    sender: "main",
    text: text.value,
    ...(mode.value === undefined ? {} : { mode: mode.value }),
    ...(reopen.value === undefined ? {} : { reopen: reopen.value }),
    ...(stages.value === undefined ? {} : { stages: stages.value }),
  })
  if (!result.ok) return fail(result.error)
  const disposition = result.ack?.ok === true ? result.ack.disposition : "sent"
  return ok(`delivered to focus ${focusId.value} (${disposition})`)
}

async function executeUpdate(service: FocusActorService, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, FOCUS_UPDATE_ARG_KEYS)
  if (extra !== undefined) return fail(extra)
  const focusId = requiredText(args, "focus_id")
  if (focusId.problem !== undefined || focusId.value === undefined) {
    return fail(focusId.problem ?? "focus_id is required")
  }
  const title = readText(args, "title")
  if (title.problem !== undefined) return fail(title.problem)
  if (title.value !== undefined) {
    const titleProblem = focusTitleProblem(title.value)
    if (titleProblem !== undefined) return fail(titleProblem)
  }
  const goal = readText(args, "goal")
  if (goal.problem !== undefined) return fail(goal.problem)
  let checks: FocusCheck[] | undefined
  if (args.checks !== undefined) {
    const problem = focusChecksRefusal(args.checks)
    if (problem !== undefined) return fail(problem)
    checks = normalizeFocusChecks(args.checks) ?? []
  }
  const deploy = readBoolean(args, "deploy_required")
  if (deploy.problem !== undefined) return fail(deploy.problem)
  const repo = readNullableText(args, "repo")
  if (repo.problem !== undefined) return fail(repo.problem)
  const tokenBudget = readNullablePositiveInt(args, "token_budget")
  if (tokenBudget.problem !== undefined) return fail(tokenBudget.problem)
  const maxSteps = readNullablePositiveInt(args, "max_steps")
  if (maxSteps.problem !== undefined) return fail(maxSteps.problem)
  const reopen = readBoolean(args, "reopen")
  if (reopen.problem !== undefined) return fail(reopen.problem)
  const note = readText(args, "note")
  if (note.problem !== undefined) return fail(note.problem)
  const stages = readStages(args)
  if (stages.problem !== undefined) return fail(stages.problem)
  const dependsOn = parseDependsOn(args.depends_on, "depends_on")
  if (dependsOn.problem !== undefined) return fail(dependsOn.problem)
  const cwd = readText(args, "cwd")
  if (cwd.problem !== undefined) return fail(cwd.problem)
  const hasSpec =
    title.value !== undefined ||
    goal.value !== undefined ||
    checks !== undefined ||
    deploy.value !== undefined ||
    repo.provided ||
    tokenBudget.provided ||
    maxSteps.provided ||
    stages.value !== undefined ||
    dependsOn.provided ||
    cwd.value !== undefined
  if (!hasSpec && reopen.value !== true) return fail("at least one focus field must be provided")
  const result = await service.updateFocus({
    focusId: focusId.value,
    sender: "main",
    ...(title.value === undefined ? {} : { title: title.value }),
    ...(goal.value === undefined ? {} : { goal: goal.value }),
    ...(checks === undefined ? {} : { checks }),
    ...(deploy.value === undefined ? {} : { deployRequired: deploy.value }),
    ...(repo.provided ? { repo: repo.value ?? null } : {}),
    ...(tokenBudget.provided ? { tokenBudget: tokenBudget.value ?? null } : {}),
    ...(maxSteps.provided ? { maxSteps: maxSteps.value ?? null } : {}),
    ...(stages.value === undefined ? {} : { stages: stages.value }),
    ...(dependsOn.provided && dependsOn.value !== undefined ? { dependsOn: dependsOn.value } : {}),
    ...(cwd.value === undefined ? {} : { cwd: cwd.value }),
    ...(reopen.value === undefined ? {} : { reopen: reopen.value }),
    ...(note.value === undefined ? {} : { note: note.value }),
  })
  if (!result.ok) return fail(result.error)
  return ok(`updated focus ${focusId.value}: ${result.focus.title}`)
}

async function dropBatch(service: FocusActorService, ids: readonly string[], reason: string): Promise<ToolResult> {
  const outcomes = await runBoundedBatch(ids, 4, (id) => service.dropFocus(id, reason, "system"))
  const lines: string[] = []
  let succeeded = 0
  outcomes.forEach((outcome, index) => {
    const position = index + 1
    if (!outcome.ok) {
      lines.push(`#${position} failed: ${errorText(outcome.error)}`)
      return
    }
    if (!outcome.value.ok) {
      lines.push(`#${position} failed: ${outcome.value.error}`)
      return
    }
    succeeded += 1
    lines.push(`#${position} ok dropped focus ${ids[index]}: ${reason}`)
  })
  return {
    ok: succeeded > 0,
    output: formatBatchSummary("focus_drop", ids.length, succeeded, lines),
  }
}

async function executeDrop(service: FocusActorService, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, ["focus_id", "focus_ids", "reason"])
  if (extra !== undefined) return fail(extra)
  const parsed = parseStringBatch(args, {
    singleKey: "focus_id",
    batchKey: "focus_ids",
    maxItems: FOCUS_DROP_BATCH_LIMIT,
    rejectOverflow: true,
    emptyError: "focus_id or focus_ids is required",
  })
  if (!parsed.ok) return fail(parsed.error)
  const reason = requiredText(args, "reason")
  if (reason.problem !== undefined || reason.value === undefined) return fail(reason.problem ?? "reason is required")
  if (!parsed.usedBatch && parsed.values.length === 1) {
    const id = parsed.values[0] ?? ""
    const result = await service.dropFocus(id, reason.value, "system")
    if (!result.ok) return fail(result.error)
    return ok(`dropped focus ${id}: ${reason.value}`)
  }
  return await dropBatch(service, parsed.values, reason.value)
}

function openTool(service: FocusActorService): ToolSpec {
  return {
    name: "focus_open",
    description:
      "Open a new Focus Agent with a required ordered stage list, a title and goal, plus optional repo, checks, deploy flag, token/step budgets and an optional role (id or name). " +
      "When routing 2+ independent jobs in one turn, prefer items (up to 8 focus specs) instead of calling focus_open repeatedly. " +
      "When role is given, the role's system prompt, default workdir and optional skills, MCP servers and extensions are snapshotted into the new focus at creation, so later role edits or deletion do not change it. " +
      "If repo is omitted and the role sets workdir, that workdir becomes the focus repo and cwd. " +
      "Use focus_open for a new piece of work, a big change, a wrong direction, or a fix that missed or could not find the root cause (fresh stages, clean context). " +
      "For a small change or follow-up on a done or dropped focus, reuse the original Focus Agent with focus_message(reopen=true) instead. " +
      "If a similar recent settled focus exists, the focus is still created and the result appends a soft hint naming that focus; the hint never blocks. " +
      `Pass key as an optional stable short slug for idempotency (normalized max ${FOCUS_KEY_MAX} chars; longer rejected): repeating a live key returns that existing focus instead of creating a duplicate, and downstream depends_on can reference it. ` +
      "Pass depends_on with prerequisite focus ids or keys (max 16; longer rejected): while any prerequisite is unsettled, the focus queues automatically and starts once every prerequisite lands done. " +
      "Wire downstream integration or verification focuses upfront with key and depends_on so they auto-start on fan-in convergence, even in one focus_open(items) call. " +
      `stages is required on every focus_open: ${FOCUS_STAGE_GUIDE}; a call without valid stages is rejected (long names, more than 6 stages, duplicates or markdown symbols are rejected before opening). ` +
      "Default to plain-text deliverables in goal: do not add a default .previews/*.html report requirement; only ask for an HTML report when the task needs visualization/charts/screenshots, long analysis, or the human explicitly asks. " +
      `title must be 1–${MAX_FOCUS_TITLE} Unicode characters (over ${MAX_FOCUS_TITLE} rejected with a fix hint). ` +
      `checks is optional: ${FOCUS_CHECK_GUIDE}; omit or pass [] for a report-only focus whose completion is accepted from deliverable and evidence, or pass machine checks for deterministic acceptance. ` +
      "The first stage becomes current so the focus card shows progress from the start; the actor starts running immediately and reports back through notices. " +
      "Creation can take up to 60s when allocating a worktree or starting the actor; if a call still times out, call focus_inspect before retrying (or pass key for idempotency) so you do not duplicate the focus.",
    parameters: FOCUS_OPEN_PARAMETERS,
    timeoutMs: 60_000,
    async execute(args) {
      return await executeOpen(service, args)
    },
  }
}

function messageTool(service: FocusActorService): ToolSpec {
  return {
    name: "focus_message",
    description:
      "Send a message to a focus actor. All modes are safe while the actor is running: normal/follow_up queue after the current turn, steer interrupts at the next step boundary, redirect stops its subagents, clears queued messages, voids stale questions and replaces its direction. Do not treat a running actor as busy or retry manually; the daemon serializes delivery and never fails the focus for queue conflicts. " +
      "For a small change or follow-up on a delivered focus (same deliverable or files), pass reopen=true to wake a done or dropped focus and reuse the original Focus Agent with its hot context; " +
      `reopen resets stage progress to the first stage of the existing list, or pass optional stages with reopen=true (${FOCUS_STAGE_GUIDE}) to replace the list for the new round and start at its first stage; ` +
      "stages without reopen=true is rejected (use focus_update to replace stages); " +
      "reopen keeps the original focus's role snapshot unchanged; it never changes the role. " +
      "for a big change, wrong direction, missed root cause or new work, open a new focus with focus_open instead.",
    parameters: objectSchema(
      {
        focus_id: { type: "string", description: "Target focus id." },
        text: { type: "string", description: "Message text for the focus actor; required non-empty string (title/checks changes go through focus_update)." },
        mode: {
          type: "string",
          enum: ["normal", "steer", "follow_up", "redirect"],
          description:
            "Delivery mode: normal/follow_up queue when running, steer nudges at the next step boundary, redirect aborts and replaces the direction. Safe to call regardless of actor status.",
        },
        reopen: {
          type: "boolean",
          description: "Reopen a done or dropped focus and reuse its original Focus Agent and hot context for a small change or follow-up on the same deliverable; resets stage progress to the first stage.",
        },
        stages: {
          type: "array",
          items: { type: "string" },
          description: `Optional only with reopen=true: replacement stage list for the new round (${FOCUS_STAGE_GUIDE}); its first stage becomes current.`,
        },
      },
      ["focus_id", "text"],
    ),
    async execute(args) {
      return await executeMessage(service, args)
    },
  }
}

function updateTool(service: FocusActorService): ToolSpec {
  return {
    name: "focus_update",
    description:
      "Update an existing Focus Agent in place (focus_id is required; optional title, goal, stages, checks, deploy flag, repo, budgets, depends_on, cwd) without losing its " +
      "session or hot context. Replacing stages keeps the current stage name or its index; when reopen=true, stages replace " +
      "the list and stage progress resets to the first stage (without stages, reopen resets to the first existing stage). " +
      "Pass depends_on to replace prerequisite focus ids or keys; an empty array clears dependencies and promotes a queued focus. " +
      "Pass note to wake it with the change, or reopen=true to reuse a done or dropped focus; at least one change field or reopen=true is required (note alone is not a change). " +
      `Strict limits: title 1–${MAX_FOCUS_TITLE} chars; checks ${FOCUS_CHECK_GUIDE}; stages use focus_stage rules; oversized inputs are rejected with a fix hint.`,
    parameters: objectSchema(
      {
        focus_id: { type: "string", description: "Target focus id." },
        title: {
          type: "string",
          description: `Replacement focus title; 1–${MAX_FOCUS_TITLE} Unicode characters (over ${MAX_FOCUS_TITLE} rejected with a fix hint).`,
        },
        goal: { type: "string", description: "Replacement goal; non-empty text (put lengthy details here, no fixed length cap)." },
        stages: {
          type: "array",
          items: { type: "string" },
          description: `Replacement stage list: ${FOCUS_STAGE_GUIDE}; keeps current name or index unless reopen=true, which starts at the first stage.`,
        },
        checks: {
          type: "array",
          maxItems: MAX_FOCUS_CHECKS,
          items: FOCUS_CHECK_ITEM_SCHEMA,
          description: `Replacement checks: ${FOCUS_CHECK_GUIDE}; an empty array clears checks and makes the focus report-only.`,
        },
        deploy_required: { type: "boolean", description: "Whether a deploy check is required." },
        repo: { type: ["string", "null"], description: "Repository name or path; null clears it." },
        cwd: { type: "string", description: "Adjusted working directory for the Focus lifecycle; local must be absolute, remote must be an absolute path that exists and is a directory on the bound SSH machine (validated over SSH); the machine binding cannot be switched." },
        token_budget: { type: ["number", "null"], description: "Token budget; null clears it." },
        max_steps: { type: ["number", "null"], description: "Step budget; null clears it." },
        depends_on: {
          type: "array",
          items: { type: "string" },
          maxItems: FOCUS_DEPENDS_ON_MAX,
          description: `Replacement prerequisite focus ids or keys (up to ${FOCUS_DEPENDS_ON_MAX}; more rejected with a fix hint); an empty array clears dependencies and promotes a queued focus.`,
        },
        reopen: { type: "boolean", description: "Reopen a done or dropped focus before applying the wake." },
        note: { type: "string", description: "Optional instruction delivered to wake the Focus Agent." },
      },
      ["focus_id"],
    ),
    async execute(args) {
      return await executeUpdate(service, args)
    },
  }
}

function inspectTool(service: FocusActorService): ToolSpec {
  return {
    name: "focus_inspect",
    parallel: true,
    description:
      "Inspect one focus, a subset via focus_ids (up to 20), or all focuses (active, waiting_human and the ten most recently done): four-state status, " +
      "roleId and roleName, actor status, repo and cwd, stage summary, stages and stageCurrent progress, checks, active subagents, real usage and limits, and recent messages. " +
      "Use focus_ids to read a specific subset in one call without dumping every focus. " +
      "A single focus_id returns a size-bounded view under the 8000-char harness limit: deliverable and evidence stay complete whenever the report fits, otherwise clipped text says how to page and reportPaging carries copyable next args. " +
      "Never wake a focus just to get a full report: read long deliverable/evidence with focus_id plus section=\"report\"|\"deliverable\"|\"evidence\" (default report), offset (Unicode char offset, default 0) and limit (1–" + INSPECT_SECTION_MAX_LIMIT + " chars, default " + INSPECT_SECTION_DEFAULT_LIMIT + "); pages return totalChars/offset/nextOffset/hasMore/next and concatenate losslessly. " +
      "List/batch calls return compact summaries by default; pass detail=full for verbose list/batch views (falls back to summaries if too large). detail=summary on single focus_id returns only the compact state summary.",
    parameters: objectSchema(
      {
        focus_id: { type: "string", description: "Optional focus id; omit to inspect all focuses." },
        focus_ids: {
          type: "array",
          items: { type: "string" },
          maxItems: FOCUS_INSPECT_BATCH_LIMIT,
          description: `Optional focus ids to inspect in one call (up to ${FOCUS_INSPECT_BATCH_LIMIT}); returns focuses and any missing ids.`,
        },
        detail: {
          type: "string",
          enum: ["summary", "full"],
          description: "summary (default for focus_ids or all when ids are omitted) returns compact state/stage/usage entries; full returns compact full views for single focus_id or verbose list entries (falls back to summaries if too large).",
        },
        section: { type: "string", enum: ["report", "deliverable", "evidence"], description: "Paged report read for a single focus_id: report concatenates deliverable then evidence entries, deliverable reads only the deliverable, evidence reads evidence entries in order. Omit to get the normal state view; pass offset/limit alone to page section=report." },
        offset: { type: "integer", minimum: 0, description: "Unicode character (code point) offset for section paging; default 0. Pass with focus_id; limit alone also pages section=report." },
        limit: { type: "integer", minimum: 1, maximum: INSPECT_SECTION_MAX_LIMIT, description: `Maximum Unicode characters to return for section paging (1–${INSPECT_SECTION_MAX_LIMIT}, default ${INSPECT_SECTION_DEFAULT_LIMIT}); serialized output is additionally capped under the 8000-char harness budget.` },
      },
      [],
    ),
    async execute(args) {
      return executeInspect(service, args, FOCUS_INSPECT_BATCH_LIMIT)
    },
  }
}

function dropTool(service: FocusActorService): ToolSpec {
  return {
    name: "focus_drop",
    description:
      "Drop focuses (focus_id or focus_ids is required; reason is required): stop all of their subagents, abort and hibernate their actors, and record the reason. " +
      `Pass focus_ids to drop up to ${FOCUS_DROP_BATCH_LIMIT} focuses with the same reason in one call (more rejected with a fix hint).`,
    parameters: objectSchema(
      {
        focus_id: { type: "string", description: "Target focus id." },
        focus_ids: {
          type: "array",
          items: { type: "string" },
          maxItems: FOCUS_DROP_BATCH_LIMIT,
          description: `Optional focus ids to drop with the same reason in one call (up to ${FOCUS_DROP_BATCH_LIMIT}).`,
        },
        reason: { type: "string", description: "Why the focus is dropped." },
      },
      ["reason"],
    ),
    async execute(args) {
      return await executeDrop(service, args)
    },
  }
}

export function createMainFocusTools(service: FocusActorService): ToolSpec[] {
  return [openTool(service), messageTool(service), updateTool(service), inspectTool(service), dropTool(service)]
}
