import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import { focusChecksRefusal, normalizeFocusChecks } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { FOCUS_OPEN_STAGES_REQUIRED, validateFocusStageList } from "./stage.ts"
import { isFocusMessageMode } from "../ports/focus-actor.ts"
import type { FocusMessageMode } from "../ports/focus-actor.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import { formatBatchSummary, parseStringBatch, runBoundedBatch } from "../shared/tool-batch.ts"
import type { FocusActorService } from "./service.ts"
import type { FocusOpenInput } from "./service-helpers.ts"
import { findSimilarSettledFocuses, formatSimilarFocusHint } from "./similar-focus.ts"

export const MAIN_FOCUS_TOOL_NAMES = [
  "focus_open",
  "focus_message",
  "focus_update",
  "focus_inspect",
  "focus_drop",
] as const

export const FOCUS_OPEN_BATCH_LIMIT = 8

export const FOCUS_INSPECT_BATCH_LIMIT = 20

export const FOCUS_DROP_BATCH_LIMIT = 16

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
] as const

export const FOCUS_OPEN_ITEM_PROPERTIES: Record<string, JsonSchema> = {
  title: { type: "string", description: "Short focus title." },
  goal: { type: "string", description: "The task goal given to the focus actor." },
  stages: {
    type: "array",
    items: { type: "string" },
    description:
      "Required. Ordered stage list bound to the focus: 2–6 unique short names, each 1–12 characters, no markdown; the first becomes current.",
  },
  repo: { type: "string", description: "Optional repository name or path." },
  checks: { type: "array", items: { type: "object" }, description: "Optional machine-checkable acceptance checks." },
  deploy_required: { type: "boolean", description: "Whether a deploy check is required." },
  token_budget: { type: "number", description: "Optional token budget." },
  max_steps: { type: "number", description: "Optional step budget." },
  role: {
    type: "string",
    description:
      "Optional role id or name; snapshots the role's system prompt and optional skills/MCP/extensions into the new focus.",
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
        "Batch open up to 8 independent Focus Agents in one call (each requires title, goal and stages). Prefer items when routing 2+ independent jobs in one turn; pass either single-focus fields or items, not both.",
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

type ParsedOpenItem = { ok: true; input: FocusOpenInput } | { ok: false; error: string }

function parseOpenItem(raw: unknown): ParsedOpenItem {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "each focus_open item must be an object" }
  }
  const item = raw as Record<string, unknown>
  const extra = unknownKeys(item, FOCUS_OPEN_SINGLE_KEYS)
  if (extra !== undefined) return { ok: false, error: extra }
  const title = requiredText(item, "title")
  if (title.problem !== undefined || title.value === undefined) {
    return { ok: false, error: title.problem ?? "title is required" }
  }
  const goal = requiredText(item, "goal")
  if (goal.problem !== undefined || goal.value === undefined) {
    return { ok: false, error: goal.problem ?? "goal is required" }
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
  if (stages.problem !== undefined) return { ok: false, error: stages.problem }
  if (stages.value === undefined) return { ok: false, error: FOCUS_OPEN_STAGES_REQUIRED }
  const role = readRole(item)
  if (role.problem !== undefined) return { ok: false, error: role.problem }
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
    },
  }
}

async function openSingleFocus(
  service: FocusActorService,
  input: FocusOpenInput,
): Promise<{ focus: ActorFocusRecord; hint?: string }> {
  const focus = await service.openFocus(input)
  const similar = findSimilarSettledFocuses(
    { title: input.title, ...(input.repo === undefined ? {} : { repo: input.repo }) },
    service.listFocusRecords(),
  )
  const hint = formatSimilarFocusHint(similar)
  return hint === undefined ? { focus } : { focus, hint }
}

async function executeOpenBatch(service: FocusActorService, args: Record<string, unknown>): Promise<ToolResult> {
  const extra = unknownKeys(args, [...FOCUS_OPEN_SINGLE_KEYS, "items"])
  if (extra !== undefined) return fail(extra)
  const mixed = FOCUS_OPEN_SINGLE_KEYS.filter((key) => args[key] !== undefined)
  if (mixed.length > 0) return fail("focus_open takes either single-focus fields or items, not both")
  const raw = args.items
  if (!Array.isArray(raw)) return fail("items must be an array")
  if (raw.length < 1 || raw.length > FOCUS_OPEN_BATCH_LIMIT) {
    return fail(`items must contain between 1 and ${FOCUS_OPEN_BATCH_LIMIT} focuses (got ${raw.length})`)
  }
  const parsedItems: FocusOpenInput[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const parsed = parseOpenItem(raw[index])
    if (!parsed.ok) return fail(`items[${index}]: ${parsed.error}`)
    parsedItems.push(parsed.input)
  }
  const outcomes = await runBoundedBatch(parsedItems, 4, (item) => openSingleFocus(service, item))
  const lines: string[] = []
  let succeeded = 0
  outcomes.forEach((outcome, index) => {
    const position = index + 1
    if (!outcome.ok) {
      lines.push(`#${position} failed: ${errorText(outcome.error)}`)
      return
    }
    succeeded += 1
    const { focus, hint } = outcome.value
    const opened = `#${position} ok opened focus ${focus.id}: ${focus.title}`
    lines.push(hint === undefined ? opened : `${opened}\n${hint}`)
  })
  return {
    ok: succeeded > 0,
    output: formatBatchSummary("focus_open", parsedItems.length, succeeded, lines),
  }
}

async function executeOpen(service: FocusActorService, args: Record<string, unknown>): Promise<ToolResult> {
  if (args.items !== undefined) return await executeOpenBatch(service, args)
  const extra = unknownKeys(args, FOCUS_OPEN_SINGLE_KEYS)
  if (extra !== undefined) return fail(extra)
  const parsed = parseOpenItem(args)
  if (!parsed.ok) return fail(parsed.error)
  try {
    const { focus, hint } = await openSingleFocus(service, parsed.input)
    const opened = `opened focus ${focus.id}: ${focus.title}`
    return ok(hint === undefined ? opened : `${opened}\n${hint}`)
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
  const extra = unknownKeys(args, [
    "focus_id",
    "title",
    "goal",
    "checks",
    "deploy_required",
    "repo",
    "token_budget",
    "max_steps",
    "stages",
    "reopen",
    "note",
  ])
  if (extra !== undefined) return fail(extra)
  const focusId = requiredText(args, "focus_id")
  if (focusId.problem !== undefined || focusId.value === undefined) {
    return fail(focusId.problem ?? "focus_id is required")
  }
  const title = readText(args, "title")
  if (title.problem !== undefined) return fail(title.problem)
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
  const hasSpec =
    title.value !== undefined ||
    goal.value !== undefined ||
    checks !== undefined ||
    deploy.value !== undefined ||
    repo.provided ||
    tokenBudget.provided ||
    maxSteps.provided ||
    stages.value !== undefined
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
    ...(reopen.value === undefined ? {} : { reopen: reopen.value }),
    ...(note.value === undefined ? {} : { note: note.value }),
  })
  if (!result.ok) return fail(result.error)
  return ok(`updated focus ${focusId.value}: ${result.focus.title}`)
}

function inspectBatch(service: FocusActorService, ids: readonly string[]): ToolResult {
  const focuses: unknown[] = []
  const missing: string[] = []
  for (const id of ids) {
    const view = service.inspectFocus(id)
    if (view === undefined) missing.push(id)
    else focuses.push(view)
  }
  if (focuses.length === 0 && missing.length > 0) return fail(`focus not found: ${missing.join(", ")}`)
  return ok(JSON.stringify({ focuses, ...(missing.length > 0 ? { missing } : {}) }))
}

function executeInspect(service: FocusActorService, args: Record<string, unknown>): ToolResult {
  const extra = unknownKeys(args, ["focus_id", "focus_ids"])
  if (extra !== undefined) return fail(extra)
  const parsed = parseStringBatch(args, {
    singleKey: "focus_id",
    batchKey: "focus_ids",
    maxItems: FOCUS_INSPECT_BATCH_LIMIT,
    rejectOverflow: true,
    allowEmpty: true,
  })
  if (!parsed.ok) return fail(parsed.error)
  if (parsed.values.length === 0) return ok(JSON.stringify(service.inspectFocus()))
  if (!parsed.usedBatch && parsed.values.length === 1) {
    const id = parsed.values[0] ?? ""
    const view = service.inspectFocus(id)
    if (view === undefined) return fail(`focus ${id} not found`)
    return ok(JSON.stringify(view))
  }
  return inspectBatch(service, parsed.values)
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
      "When role is given, the role's system prompt and optional skills, MCP servers and extensions are snapshotted into the new focus at creation, so later role edits or deletion do not change it. " +
      "Use focus_open for a new piece of work, a big change, a wrong direction, or a fix that missed or could not find the root cause (fresh stages, clean context). " +
      "For a small change or follow-up on a done or dropped focus, reuse the original Focus Agent with focus_message(reopen=true) instead. " +
      "If a similar recent settled focus exists, the focus is still created and the result appends a soft hint naming that focus; the hint never blocks. " +
      "stages is required on every focus_open: 2–6 unique short names (e.g. 调研/实现/验收); a call without valid stages is rejected. " +
      "The first stage becomes current so the focus card shows progress from the start; the actor starts running immediately and reports back through notices.",
    parameters: FOCUS_OPEN_PARAMETERS,
    async execute(args) {
      return await executeOpen(service, args)
    },
  }
}

function messageTool(service: FocusActorService): ToolSpec {
  return {
    name: "focus_message",
    description:
      "Send a message to a focus actor. Use mode normal to queue, steer to nudge, follow_up to continue, or redirect to stop its subagents, void stale questions and replace its direction. " +
      "For a small change or follow-up on a delivered focus (same deliverable or files), pass reopen=true to wake a done or dropped focus and reuse the original Focus Agent with its hot context; " +
      "reopen resets stage progress to the first stage of the existing list, or pass optional stages with reopen=true (2–6 unique short names, each 1–12 characters, no markdown) to replace the list for the new round and start at its first stage; " +
      "stages without reopen=true is rejected (use focus_update to replace stages); " +
      "reopen keeps the original focus's role snapshot unchanged; it never changes the role. " +
      "for a big change, wrong direction, missed root cause or new work, open a new focus with focus_open instead.",
    parameters: objectSchema(
      {
        focus_id: { type: "string", description: "Target focus id." },
        text: { type: "string", description: "Message text for the focus actor." },
        mode: { type: "string", enum: ["normal", "steer", "follow_up", "redirect"], description: "Delivery mode." },
        reopen: {
          type: "boolean",
          description: "Reopen a done or dropped focus and reuse its original Focus Agent and hot context for a small change or follow-up on the same deliverable; resets stage progress to the first stage.",
        },
        stages: {
          type: "array",
          items: { type: "string" },
          description: "Optional only with reopen=true: replacement stage list for the new round (2–6 unique short names, each 1–12 characters, no markdown); its first stage becomes current.",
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
      "Update an existing Focus Agent in place (title, goal, stages, checks, deploy flag, repo, budgets) without losing its " +
      "session or hot context. Replacing stages keeps the current stage name or its index; when reopen=true, stages replace " +
      "the list and stage progress resets to the first stage (without stages, reopen resets to the first existing stage). " +
      "Pass note to wake it with the change, or reopen=true to reuse a done or dropped focus.",
    parameters: objectSchema(
      {
        focus_id: { type: "string", description: "Target focus id." },
        title: { type: "string", description: "Replacement focus title." },
        goal: { type: "string", description: "Replacement goal." },
        stages: {
          type: "array",
          items: { type: "string" },
          description: "Replacement stage list: 2–6 unique short names, each 1–12 characters, no markdown; keeps current name or index unless reopen=true, which starts at the first stage.",
        },
        checks: { type: "array", items: { type: "object" }, description: "Replacement checks; an empty array clears checks." },
        deploy_required: { type: "boolean", description: "Whether a deploy check is required." },
        repo: { type: ["string", "null"], description: "Repository name or path; null clears it." },
        token_budget: { type: ["number", "null"], description: "Token budget; null clears it." },
        max_steps: { type: ["number", "null"], description: "Step budget; null clears it." },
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
      "Use focus_ids to read a specific subset in one call without dumping every focus.",
    parameters: objectSchema(
      {
        focus_id: { type: "string", description: "Optional focus id; omit to inspect all focuses." },
        focus_ids: {
          type: "array",
          items: { type: "string" },
          maxItems: FOCUS_INSPECT_BATCH_LIMIT,
          description: `Optional focus ids to inspect in one call (up to ${FOCUS_INSPECT_BATCH_LIMIT}); returns focuses and any missing ids.`,
        },
      },
      [],
    ),
    async execute(args) {
      return executeInspect(service, args)
    },
  }
}

function dropTool(service: FocusActorService): ToolSpec {
  return {
    name: "focus_drop",
    description:
      "Drop a focus: stop all of its subagents, abort and hibernate its actor, and record the reason. " +
      "Pass focus_ids to drop multiple focuses with the same reason in one call.",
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
