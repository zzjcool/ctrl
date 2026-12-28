import { isRecord } from "../shared/strings.ts"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import type { TriggerService } from "../triggers/service-types.ts"
import type { TriggerRunRecord, TriggerRunStatus, TriggerView } from "../triggers/types.ts"

export const TRIGGER_MANAGE_TOOL_NAME = "trigger_manage"

const ACTIONS = ["list", "get", "preview", "create", "update", "pause", "resume", "run", "runs", "delete"] as const
const TRIGGER_KINDS = ["cron", "every", "once"] as const
const TRIGGER_OVERLAPS = ["skip", "allow"] as const
const TRIGGER_CATCH_UPS = ["skip", "once_within"] as const
const TRIGGER_RUN_STATUSES = ["created", "skipped", "failed", "missed"] as const

const LIST_DEFAULT_LIMIT = 50
const LIST_MAX_LIMIT = 200
const GET_RUNS_DEFAULT_LIMIT = 10
const GET_RUNS_MAX_LIMIT = 50
const RUNS_DEFAULT_LIMIT = 20
const RUNS_MAX_LIMIT = 200
const PREVIEW_DEFAULT_COUNT = 3
const PREVIEW_MAX_COUNT = 10

const TEMPLATE_KEYS = [
  "title",
  "goal",
  "stages",
  "role",
  "machine",
  "repo",
  "cwd",
  "checks",
  "deployRequired",
  "tokenBudget",
  "maxSteps",
] as const

const SCHEDULE_KEYS = ["kind", "expr"] as const

const ALL_KEYS = [
  "action",
  "id",
  "name",
  "query",
  "enabled",
  "schedule",
  "timezone",
  "template",
  "overlap",
  "catchUp",
  "graceMs",
  "maxRunsPerDay",
  "notifyFailures",
  "limit",
  "cursor",
  "status",
  "count",
] as const

const ACTION_KEYS: Record<Action, readonly string[]> = {
  list: ["enabled", "query", "limit"],
  get: ["id", "limit"],
  preview: ["schedule", "timezone", "count"],
  create: ["name", "schedule", "timezone", "template", "enabled", "overlap", "catchUp", "graceMs", "maxRunsPerDay", "notifyFailures"],
  update: ["id", "name", "schedule", "timezone", "template", "enabled", "overlap", "catchUp", "graceMs", "maxRunsPerDay", "notifyFailures"],
  pause: ["id"],
  resume: ["id"],
  run: ["id"],
  runs: ["id", "limit", "cursor", "status"],
  delete: ["id"],
}

type Action = (typeof ACTIONS)[number]

const TRIGGER_MANAGE_DESCRIPTION =
  "Manage scheduled Focus triggers directly with action (no Focus or HTTP needed): list/get/preview/create/update/pause/resume/run/runs/delete. " +
  "list filters by query/enabled (limit 1–200); get resolves id, exact name or unique id prefix and returns the full template, policy, next time and recent runs; " +
  "preview returns the next runs for schedule {kind:\"cron\"|\"every\"|\"once\", expr} + timezone + count 1–10; " +
  "create requires name, schedule, template {title, goal, stages 2–6 short names, optional role name/id, machine id/name, repo, cwd, checks, deployRequired, tokenBudget, maxSteps} and optional enabled/overlap/catchUp/graceMs/maxRunsPerDay/notifyFailures; remote templates validate cwd over SSH (explicit cwd, else role workdir, else repo) to exist and be a directory; " +
  "update patches only the provided fields (id plus at least one field) and recomputes nextRunAt; pause/resume change enabled state; " +
  "run immediately creates a real Focus, spends tokens and may notify (warning: only when the human asked or the task needs it now); " +
  "runs lists history with limit/status/cursor; delete removes the trigger and its run history, requires the exact full trg-… id, and is irreversible. " +
  "Omitted timezone inherits the global usage timezone (Asia/Shanghai on this service). Errors include a fix hint; never invent ids, roles or run times. Example: {action:\"list\"} or {action:\"get\",id:\"trg-…\"}."

const SCHEDULE_SCHEMA = {
  type: "object",
  description:
    "Schedule object {kind, expr}. cron uses 5 fields or @hourly/@daily/@weekly/@monthly; every uses \"every N s|m|h|d\" (1s..366d); once uses YYYY-MM-DDTHH:mm[:ss] with optional Z/±HH:MM. create/preview require both kind and expr; update accepts kind and/or expr.",
  properties: {
    kind: { type: "string", enum: [...TRIGGER_KINDS], description: "cron, every or once" },
    expr: { type: "string", description: "cron 5-field expression or alias; \"every N s|m|h|d\"; or once datetime YYYY-MM-DDTHH:mm[:ss][Z|±HH:MM]" },
  },
  required: [],
  additionalProperties: false,
}

const TEMPLATE_SCHEMA = {
  type: "object",
  description:
    "Focus template. create requires title, goal and stages (2–6 unique short names, each ≤24 chars); optional role (existing role name or id), machine (machine id/name or local, requires the role to allow it), repo, cwd, checks, deployRequired, tokenBudget, maxSteps. update merges the provided fields into the existing template.",
  properties: {
    title: { type: "string", description: "Focus title, required on create; keep short (≤60 target, validator accepts up to 120)" },
    goal: { type: "string", description: "Full goal for each Focus the trigger opens; required on create" },
    stages: { type: "array", items: { type: "string" }, description: "2–6 unique short stage names, each ≤24 Unicode chars (2–6 chars recommended); required on create" },
    role: { type: "string", description: "Existing role name or id (resolved via roles); optional" },
    machine: { type: "string", description: "Optional machine id/name or local; omitted defaults to local for role-bound lists, remote requires a role allowed to use it; remote cwd is validated over SSH to exist and be a directory" },
    repo: { type: "string", description: "Repository path or name for the opened Focus; optional" },
    cwd: { type: "string", description: "Working directory for the opened Focus; optional. For remote machines enter an absolute path; omitted falls back to role workdir, then repo, and is validated over SSH to exist and be a directory" },
    checks: { type: "array", items: { type: "object" }, description: "Focus checks array (same validation as focus_open); optional" },
    deployRequired: { type: "boolean", description: "Whether completed work must be deployed; default false" },
    tokenBudget: { type: "integer", minimum: 1, description: "Positive token budget for each Focus; optional" },
    maxSteps: { type: "integer", minimum: 1, description: "Positive step limit for each Focus; optional" },
  },
  required: [],
  additionalProperties: false,
}

const TRIGGER_MANAGE_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "Required. list/get/preview/create/update/pause/resume/run/runs/delete",
    },
    id: {
      type: "string",
      description: "Trigger reference: full id (trg-…), exact name or unique id prefix. Required for get/update/pause/resume/run/runs; delete requires the exact full trg-… id.",
    },
    name: {
      type: "string",
      description: "Trigger name: required on create (≤120 chars); optional new name on update.",
    },
    query: {
      type: "string",
      description: "list only: case-insensitive keyword filter over id, name, schedule, template title/goal/role.",
    },
    enabled: {
      type: "boolean",
      description: "list: optional filter by enabled state; create/update: set enabled state (default true on create).",
    },
    schedule: SCHEDULE_SCHEMA,
    timezone: {
      type: "string",
      description: "IANA timezone like Asia/Shanghai; omitted inherits the global usage timezone; empty string on update clears the per-trigger override.",
    },
    template: TEMPLATE_SCHEMA,
    overlap: {
      type: "string",
      enum: [...TRIGGER_OVERLAPS],
      description: "create/update policy: skip (default) or allow overlapping Focus while one is live.",
    },
    catchUp: {
      type: "string",
      enum: [...TRIGGER_CATCH_UPS],
      description: "create/update policy: skip (default) or once_within to run a late slot within graceMs.",
    },
    graceMs: {
      type: "integer",
      minimum: 1000,
      description: "create/update: catch-up grace window in ms (only with catchUp=once_within; default 3600000, max 604800000).",
    },
    maxRunsPerDay: {
      type: "integer",
      minimum: 1,
      maximum: 10000,
      description: "create/update: daily run cap 1–10000; omit for no cap.",
    },
    notifyFailures: {
      type: "boolean",
      description: "create/update: notify the human when a run fails; default true.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 200,
      description: "list: max triggers 1–200 (default 50); get: recent runs 1–50 (default 10); runs: max runs 1–200 (default 20).",
    },
    cursor: {
      type: "string",
      description: "runs only: opaque nextCursor returned by a previous runs call to fetch the next page.",
    },
    status: {
      type: "string",
      enum: [...TRIGGER_RUN_STATUSES],
      description: "runs only: filter by run status created/skipped/failed/missed.",
    },
    count: {
      type: "integer",
      minimum: 1,
      maximum: 10,
      description: "preview only: number of future runs to return 1–10 (default 3).",
    },
  },
  required: ["action"],
  additionalProperties: false,
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ok(payload: Record<string, unknown>): ToolResult {
  return { ok: true, output: JSON.stringify(payload) }
}

function fail(message: string): ToolResult {
  return { ok: false, output: message }
}

function failWithFix(action: Action, message: string, fix: string): ToolResult {
  return fail(`trigger_manage ${action}: ${message}; fix: ${fix}`)
}

function presentKeys(args: Record<string, unknown>): string[] {
  return Object.keys(args).filter((key) => key !== "action" && args[key] !== undefined)
}

function requiredString(args: Record<string, unknown>, key: string, action: Action): { value?: string; failure?: ToolResult } {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    return { failure: failWithFix(action, `${key} is required`, `pass ${key} (e.g. {action:"${action}",${key}:"…"})`) }
  }
  if (typeof raw !== "string") {
    return { failure: failWithFix(action, `${key} must be a string`, `pass a non-empty string for ${key}`) }
  }
  const value = raw.trim()
  if (value === "") {
    return { failure: failWithFix(action, `${key} must be a non-empty string`, `pass a non-empty string for ${key}`) }
  }
  return { value }
}

function optionalString(args: Record<string, unknown>, key: string, action: Action): { value?: string; failure?: ToolResult } {
  const raw = args[key]
  if (raw === undefined) return {}
  if (typeof raw !== "string") {
    return { failure: failWithFix(action, `${key} must be a string`, `pass ${key} as a string`) }
  }
  return { value: raw }
}

function optionalBoolean(args: Record<string, unknown>, key: string, action: Action): { value?: boolean; failure?: ToolResult } {
  const raw = args[key]
  if (raw === undefined) return {}
  if (typeof raw !== "boolean") {
    return { failure: failWithFix(action, `${key} must be a boolean`, `pass ${key}: true or false`) }
  }
  return { value: raw }
}

function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  action: Action,
  min: number,
  max: number,
): { value?: number; failure?: ToolResult } {
  const raw = args[key]
  if (raw === undefined) return {}
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return { failure: failWithFix(action, `${key} must be an integer`, `pass ${key} between ${min} and ${max}`) }
  }
  if (raw < min || raw > max) {
    return { failure: failWithFix(action, `${key} must be between ${min} and ${max} (got ${raw})`, `pass ${key} between ${min} and ${max}`) }
  }
  return { value: raw }
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  action: Action,
  allowed: readonly T[],
): { value?: T; failure?: ToolResult } {
  const raw = args[key]
  if (raw === undefined) return {}
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    return { failure: failWithFix(action, `${key} must be one of ${allowed.join(", ")}`, `pass ${key} as one of ${allowed.join(", ")}`) }
  }
  return { value: raw as T }
}

function parseSchedule(
  raw: unknown,
  action: Action,
  mode: "full" | "partial",
): { kind?: string; expr?: string; failure?: ToolResult } {
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    return { failure: failWithFix(action, "schedule must be an object {kind, expr}", "pass schedule:{kind:\"cron\"|\"every\"|\"once\",expr:\"…\"}") }
  }
  const extra = Object.keys(raw).filter((key) => !(SCHEDULE_KEYS as readonly string[]).includes(key) && raw[key] !== undefined)
  if (extra.length > 0) {
    return { failure: failWithFix(action, `schedule has unexpected field(s): ${extra.join(", ")}`, "schedule accepts only kind and expr; pass timezone at the top level") }
  }
  const kind = raw.kind
  const expr = raw.expr
  if (kind !== undefined) {
    if (typeof kind !== "string" || !(TRIGGER_KINDS as readonly string[]).includes(kind)) {
      return { failure: failWithFix(action, `schedule.kind must be one of ${TRIGGER_KINDS.join(", ")}`, "use kind:\"cron\", \"every\" or \"once\"") }
    }
  }
  if (expr !== undefined) {
    if (typeof expr !== "string") {
      return { failure: failWithFix(action, "schedule.expr must be a string", "e.g. expr:\"0 9 * * *\", \"every 1h\" or \"2026-12-31T09:00\"") }
    }
    if (expr.trim() === "") {
      return { failure: failWithFix(action, "schedule.expr must be a non-empty string", "e.g. expr:\"0 9 * * *\", \"every 1h\" or \"2026-12-31T09:00\"") }
    }
  }
  if (mode === "full") {
    if (kind === undefined || expr === undefined) {
      return { failure: failWithFix(action, "schedule requires both kind and expr", "e.g. schedule:{kind:\"cron\",expr:\"0 9 * * *\"} or {kind:\"every\",expr:\"every 1h\"}") }
    }
  } else if (kind === undefined && expr === undefined) {
    return { failure: failWithFix(action, "schedule cannot be empty", "provide schedule.kind and/or schedule.expr, or omit schedule to keep it unchanged") }
  }
  return {
    ...(typeof kind === "string" ? { kind } : {}),
    ...(typeof expr === "string" ? { expr: expr.trim() } : {}),
  }
}

function parseTemplate(raw: unknown, action: Action): { value?: Record<string, unknown>; failure?: ToolResult } {
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    return { failure: failWithFix(action, "template must be an object", "pass template:{title, goal, stages:[…], role?, machine?, repo?, …}") }
  }
  const extra = Object.keys(raw).filter((key) => !(TEMPLATE_KEYS as readonly string[]).includes(key) && raw[key] !== undefined)
  if (extra.length > 0) {
    return { failure: failWithFix(action, `template has unexpected field(s): ${extra.join(", ")}`, `template accepts only ${TEMPLATE_KEYS.join(", ")}`) }
  }
  return { value: raw }
}

function scheduleLabel(trigger: Pick<TriggerView, "kind" | "expr">): string {
  return `${trigger.kind} ${trigger.expr}`
}

function compactTrigger(trigger: TriggerView & { timezoneInherited?: boolean; effectiveTimezone?: string }): Record<string, unknown> {
  return {
    id: trigger.id,
    name: trigger.name,
    kind: trigger.kind,
    expr: trigger.expr,
    schedule: scheduleLabel(trigger),
    timezone: trigger.timezone,
    timezoneInherited: trigger.timezoneInherited === true,
    enabled: trigger.enabled,
    nextRunAt: trigger.nextRunAt,
    lastRunAt: trigger.lastRunAt,
    lastStatus: trigger.lastStatus,
    lastError: trigger.lastError,
    failureStreak: trigger.failureStreak,
    templateTitle: trigger.template.title,
    role: trigger.template.role ?? null,
    machine: trigger.template.machine ?? null,
    stageCount: trigger.template.stages.length,
  }
}

function fullTrigger(trigger: TriggerView & { timezoneInherited?: boolean }): Record<string, unknown> {
  return {
    ...trigger,
    schedule: scheduleLabel(trigger),
    timezoneInherited: trigger.timezoneInherited === true,
  }
}

function compactRun(run: TriggerRunRecord): Record<string, unknown> {
  return {
    id: run.id,
    scheduledFor: run.scheduledFor,
    claimedAt: run.claimedAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs,
    status: run.status,
    focusId: run.focusId,
    skipReason: run.skipReason,
    error: run.error,
    manual: run.manual,
  }
}

function previewOf(
  service: TriggerService,
  trigger: Pick<TriggerView, "kind" | "expr" | "timezone">,
  count = PREVIEW_DEFAULT_COUNT,
): Record<string, unknown> | null {
  try {
    const preview = service.preview({
      kind: trigger.kind,
      expr: trigger.expr,
      timezone: trigger.timezone,
      count,
    })
    return { kind: trigger.kind, timezone: preview.timezone, expr: preview.expr, nextRuns: preview.nextRuns }
  } catch {
    return null
  }
}

interface ResolvedRef {
  trigger?: TriggerView & { timezoneInherited?: boolean }
  failure?: ToolResult
}

function resolveRef(service: TriggerService, ref: string, action: Action, exactIdOnly: boolean): ResolvedRef {
  const items = service.listTriggers()
  const byId = items.find((item) => item.id === ref)
  if (byId !== undefined) return { trigger: byId }
  if (exactIdOnly) {
    return {
      failure: failWithFix(
        action,
        `trigger not found by exact id: ${ref}`,
        "delete requires the exact full trigger id (trg-…); call trigger_manage({action:\"list\"}) to find it",
      ),
    }
  }
  const byName = items.filter((item) => item.name === ref)
  if (byName.length === 1) return { trigger: byName[0] }
  if (byName.length > 1) {
    const candidates = byName.map((item) => `${item.id} (${item.name})`).join(", ")
    return { failure: failWithFix(action, `trigger name "${ref}" matches ${byName.length} triggers: ${candidates}`, "pass the full id or a unique id prefix instead of a shared name") }
  }
  const byPrefix = items.filter((item) => item.id.startsWith(ref))
  if (byPrefix.length === 1) return { trigger: byPrefix[0] }
  if (byPrefix.length > 1) {
    const candidates = byPrefix.map((item) => `${item.id} (${item.name})`).join(", ")
    return { failure: failWithFix(action, `trigger id prefix "${ref}" is ambiguous: ${candidates}`, "pass a longer unique id prefix or the full id") }
  }
  return {
    failure: failWithFix(
      action,
      `trigger not found: ${ref}`,
      "use trigger_manage({action:\"list\"}) to see valid ids; get/update/pause/resume/run/runs accept id, exact name or unique id prefix",
    ),
  }
}

function translateError(action: Action, error: unknown): ToolResult {
  const message = errorText(error)
  let fix = "check the arguments and retry; action=\"list\" shows current triggers and tool_help({names:[\"trigger_manage\"]}) shows the schema"
  if (/trigger not found/u.test(message)) {
    fix = "use trigger_manage({action:\"list\"}) to see valid ids; get/update/pause/resume/run/runs accept id, exact name or unique id prefix"
  } else if (/role not found/u.test(message)) {
    fix = "use role_capability({resource:\"role\",action:\"list\"}) to see role names; template.role accepts a role name or id"
  } else if (/invalid cron|invalid every|invalid once|invalid timezone|schedule has no next run time|invalid once time/u.test(message)) {
    fix = "check schedule.kind/expr and timezone; run action=\"preview\" with the same schedule to see the next runs before saving"
  } else if (/triggers are paused/u.test(message)) {
    fix = "triggers are globally disabled or autonomy is paused; ask the human to re-enable triggers before running"
  } else if (/must be <=|must be a positive integer|must be >=|template\.|stages|stage/u.test(message)) {
    fix = "fix the named field and retry; template create needs title, goal and 2–6 short stage names; role names must exist"
  } else if (/name must be|name 必须/u.test(message)) {
    fix = "use a non-empty trigger name of at most 120 characters"
  }
  return failWithFix(action, message, fix)
}

function notifyChange(onTriggerChange: (() => void) | undefined): void {
  try {
    onTriggerChange?.()
  } catch {}
}

export function createMainTriggerTool(
  service: TriggerService | undefined,
  options: { onTriggerChange?: () => void } = {},
): ToolSpec {
  return {
    name: TRIGGER_MANAGE_TOOL_NAME,
    description: TRIGGER_MANAGE_DESCRIPTION,
    parameters: TRIGGER_MANAGE_PARAMETERS,
    async execute(args): Promise<ToolResult> {
      if (args.action === undefined || args.action === null) {
        return failWithFix("list", "action is required", `action must be one of ${ACTIONS.join(", ")}`)
      }
      if (typeof args.action !== "string" || !(ACTIONS as readonly string[]).includes(args.action)) {
        return failWithFix("list", `action must be one of ${ACTIONS.join(", ")} (got ${String(args.action)})`, `pass action as one of ${ACTIONS.join(", ")}`)
      }
      const action = args.action as Action
      const keys = presentKeys(args)
      const unionExtra = keys.filter((key) => !(ALL_KEYS as readonly string[]).includes(key))
      if (unionExtra.length > 0) {
        return failWithFix(action, `unexpected parameter(s): ${unionExtra.join(", ")}`, `allowed parameters overall: ${ALL_KEYS.join(", ")}; allowed for action ${action}: ${ACTION_KEYS[action].join(", ")}`)
      }
      const disallowed = keys.filter((key) => !ACTION_KEYS[action].includes(key))
      if (disallowed.length > 0) {
        const allowed = ACTION_KEYS[action]
        return failWithFix(action, `action "${action}" does not accept parameter(s): ${disallowed.join(", ")}`, `use only action plus ${allowed.length === 0 ? "no other fields" : allowed.join(", ")} for this action`)
      }
      if (service === undefined) {
        return failWithFix(action, "trigger runtime is unavailable in this process", "check ctrl server startup logs (trigger runtime requires the memory db); retry after restarting ctrl")
      }
      try {
        return await runAction(service, action, args, options.onTriggerChange)
      } catch (error) {
        return translateError(action, error)
      }
    },
  }
}

async function runAction(
  service: TriggerService,
  action: Action,
  args: Record<string, unknown>,
  onTriggerChange: (() => void) | undefined,
): Promise<ToolResult> {
  if (action === "list") return listAction(service, args)
  if (action === "get") return getAction(service, args)
  if (action === "preview") return previewAction(service, args)
  if (action === "create") return createAction(service, args, onTriggerChange)
  if (action === "update") return updateAction(service, args, onTriggerChange)
  if (action === "runs") return runsAction(service, args)
  if (action === "delete") return deleteAction(service, args, onTriggerChange)
  return itemAction(service, action, args, onTriggerChange)
}

function listAction(service: TriggerService, args: Record<string, unknown>): ToolResult {
  const enabled = optionalBoolean(args, "enabled", "list")
  if (enabled.failure !== undefined) return enabled.failure
  const query = optionalString(args, "query", "list")
  if (query.failure !== undefined) return query.failure
  const limit = optionalInteger(args, "limit", "list", 1, LIST_MAX_LIMIT)
  if (limit.failure !== undefined) return limit.failure
  const keyword = query.value?.trim().toLowerCase() ?? ""
  const all = service.listTriggers()
  const filtered = all.filter((item) => {
    if (enabled.value !== undefined && item.enabled !== enabled.value) return false
    if (keyword === "") return true
    const haystack = [item.id, item.name, item.kind, item.expr, item.template.title, item.template.goal, item.template.role ?? "", item.template.machine ?? ""].join(" ").toLowerCase()
    return haystack.includes(keyword)
  })
  const max = limit.value ?? LIST_DEFAULT_LIMIT
  const items = filtered.slice(0, max)
  return ok({
    total: all.length,
    matched: filtered.length,
    returned: items.length,
    items: items.map(compactTrigger),
  })
}

function getAction(service: TriggerService, args: Record<string, unknown>): ToolResult {
  const id = requiredString(args, "id", "get")
  if (id.failure !== undefined || id.value === undefined) return id.failure ?? failWithFix("get", "id is required", "pass id, exact name or unique id prefix")
  const limit = optionalInteger(args, "limit", "get", 1, GET_RUNS_MAX_LIMIT)
  if (limit.failure !== undefined) return limit.failure
  const resolved = resolveRef(service, id.value, "get", false)
  if (resolved.failure !== undefined || resolved.trigger === undefined) return resolved.failure ?? failWithFix("get", "trigger not found", "use action=\"list\"")
  const detail = service.getTrigger(resolved.trigger.id)
  const max = limit.value ?? GET_RUNS_DEFAULT_LIMIT
  return ok({
    trigger: fullTrigger(detail.item),
    runs: detail.runs.slice(0, max).map(compactRun),
    recentRunCount: detail.runs.length,
    preview: previewOf(service, detail.item),
  })
}

function previewAction(service: TriggerService, args: Record<string, unknown>): ToolResult {
  const schedule = parseSchedule(args.schedule, "preview", "full")
  if (schedule.failure !== undefined) return schedule.failure
  const timezone = optionalString(args, "timezone", "preview")
  if (timezone.failure !== undefined) return timezone.failure
  const count = optionalInteger(args, "count", "preview", 1, PREVIEW_MAX_COUNT)
  if (count.failure !== undefined) return count.failure
  const raw: Record<string, unknown> = {
    kind: schedule.kind,
    expr: schedule.expr,
    count: count.value ?? PREVIEW_DEFAULT_COUNT,
  }
  if (timezone.value !== undefined && timezone.value.trim() !== "") raw.timezone = timezone.value.trim()
  const preview = service.preview(raw)
  return ok({
    kind: schedule.kind,
    timezone: preview.timezone,
    expr: preview.expr,
    nextRuns: preview.nextRuns,
  })
}

async function createAction(
  service: TriggerService,
  args: Record<string, unknown>,
  onTriggerChange: (() => void) | undefined,
): Promise<ToolResult> {
  const name = requiredString(args, "name", "create")
  if (name.failure !== undefined || name.value === undefined) return name.failure ?? failWithFix("create", "name is required", "pass name")
  const schedule = parseSchedule(args.schedule, "create", "full")
  if (schedule.failure !== undefined) return schedule.failure
  const timezone = optionalString(args, "timezone", "create")
  if (timezone.failure !== undefined) return timezone.failure
  const template = parseTemplate(args.template, "create")
  if (template.failure !== undefined) return template.failure
  if (template.value === undefined) {
    return failWithFix("create", "template is required", "pass template:{title, goal, stages:[2–6 short names], role?, repo?, checks?, …}")
  }
  const enabled = optionalBoolean(args, "enabled", "create")
  if (enabled.failure !== undefined) return enabled.failure
  const overlap = optionalEnum(args, "overlap", "create", TRIGGER_OVERLAPS)
  if (overlap.failure !== undefined) return overlap.failure
  const catchUp = optionalEnum(args, "catchUp", "create", TRIGGER_CATCH_UPS)
  if (catchUp.failure !== undefined) return catchUp.failure
  const graceMs = optionalInteger(args, "graceMs", "create", 1000, 604_800_000)
  if (graceMs.failure !== undefined) return graceMs.failure
  const maxRunsPerDay = optionalInteger(args, "maxRunsPerDay", "create", 1, 10_000)
  if (maxRunsPerDay.failure !== undefined) return maxRunsPerDay.failure
  const notifyFailures = optionalBoolean(args, "notifyFailures", "create")
  if (notifyFailures.failure !== undefined) return notifyFailures.failure
  const raw: Record<string, unknown> = {
    name: name.value,
    kind: schedule.kind,
    expr: schedule.expr,
    template: template.value,
  }
  if (timezone.value !== undefined && timezone.value.trim() !== "") raw.timezone = timezone.value.trim()
  if (enabled.value !== undefined) raw.enabled = enabled.value
  if (overlap.value !== undefined) raw.overlap = overlap.value
  if (catchUp.value !== undefined) raw.catch_up = catchUp.value
  if (graceMs.value !== undefined) raw.grace_ms = graceMs.value
  if (maxRunsPerDay.value !== undefined) raw.max_runs_per_day = maxRunsPerDay.value
  if (notifyFailures.value !== undefined) raw.notify_failures = notifyFailures.value
  const created = await service.createTrigger(raw, "main")
  notifyChange(onTriggerChange)
  return ok({
    created: true,
    trigger: fullTrigger(created),
    preview: previewOf(service, created),
  })
}

async function updateAction(
  service: TriggerService,
  args: Record<string, unknown>,
  onTriggerChange: (() => void) | undefined,
): Promise<ToolResult> {
  const id = requiredString(args, "id", "update")
  if (id.failure !== undefined || id.value === undefined) return id.failure ?? failWithFix("update", "id is required", "pass id, exact name or unique id prefix")
  const patch: Record<string, unknown> = {}
  if (args.name !== undefined) {
    const name = requiredString(args, "name", "update")
    if (name.failure !== undefined) return name.failure
    patch.name = name.value
  }
  if (args.schedule !== undefined) {
    const schedule = parseSchedule(args.schedule, "update", "partial")
    if (schedule.failure !== undefined) return schedule.failure
    if (schedule.kind !== undefined) patch.kind = schedule.kind
    if (schedule.expr !== undefined) patch.expr = schedule.expr
  }
  if (args.timezone !== undefined) {
    const timezone = optionalString(args, "timezone", "update")
    if (timezone.failure !== undefined) return timezone.failure
    patch.timezone = timezone.value?.trim() ?? ""
  }
  if (args.template !== undefined) {
    const template = parseTemplate(args.template, "update")
    if (template.failure !== undefined) return template.failure
    patch.template = template.value
  }
  if (args.enabled !== undefined) {
    const enabled = optionalBoolean(args, "enabled", "update")
    if (enabled.failure !== undefined) return enabled.failure
    patch.enabled = enabled.value
  }
  if (args.overlap !== undefined) {
    const overlap = optionalEnum(args, "overlap", "update", TRIGGER_OVERLAPS)
    if (overlap.failure !== undefined) return overlap.failure
    patch.overlap = overlap.value
  }
  if (args.catchUp !== undefined) {
    const catchUp = optionalEnum(args, "catchUp", "update", TRIGGER_CATCH_UPS)
    if (catchUp.failure !== undefined) return catchUp.failure
    patch.catch_up = catchUp.value
  }
  if (args.graceMs !== undefined) {
    const graceMs = optionalInteger(args, "graceMs", "update", 1000, 604_800_000)
    if (graceMs.failure !== undefined) return graceMs.failure
    patch.grace_ms = graceMs.value
  }
  if (args.maxRunsPerDay !== undefined) {
    const maxRunsPerDay = optionalInteger(args, "maxRunsPerDay", "update", 1, 10_000)
    if (maxRunsPerDay.failure !== undefined) return maxRunsPerDay.failure
    patch.max_runs_per_day = maxRunsPerDay.value
  }
  if (args.notifyFailures !== undefined) {
    const notifyFailures = optionalBoolean(args, "notifyFailures", "update")
    if (notifyFailures.failure !== undefined) return notifyFailures.failure
    patch.notify_failures = notifyFailures.value
  }
  if (Object.keys(patch).length === 0) {
    return failWithFix(
      "update",
      "at least one field to change is required besides id",
      "pass one or more of name, schedule, timezone, template, enabled, overlap, catchUp, graceMs, maxRunsPerDay, notifyFailures",
    )
  }
  const resolved = resolveRef(service, id.value, "update", false)
  if (resolved.failure !== undefined || resolved.trigger === undefined) return resolved.failure ?? failWithFix("update", "trigger not found", "use action=\"list\"")
  const updated = await service.updateTrigger(resolved.trigger.id, patch)
  notifyChange(onTriggerChange)
  return ok({
    updated: true,
    trigger: fullTrigger(updated),
    preview: previewOf(service, updated),
  })
}

async function itemAction(
  service: TriggerService,
  action: "pause" | "resume" | "run",
  args: Record<string, unknown>,
  onTriggerChange: (() => void) | undefined,
): Promise<ToolResult> {
  const id = requiredString(args, "id", action)
  if (id.failure !== undefined || id.value === undefined) return id.failure ?? failWithFix(action, "id is required", "pass id, exact name or unique id prefix")
  const resolved = resolveRef(service, id.value, action, false)
  if (resolved.failure !== undefined || resolved.trigger === undefined) return resolved.failure ?? failWithFix(action, "trigger not found", "use action=\"list\"")
  if (action === "pause") {
    const item = await service.pauseTrigger(resolved.trigger.id)
    notifyChange(onTriggerChange)
    return ok({ paused: true, id: item.id, name: item.name, enabled: item.enabled, nextRunAt: item.nextRunAt, trigger: fullTrigger(item) })
  }
  if (action === "resume") {
    const item = await service.resumeTrigger(resolved.trigger.id)
    notifyChange(onTriggerChange)
    return ok({ resumed: true, id: item.id, name: item.name, enabled: item.enabled, nextRunAt: item.nextRunAt, trigger: fullTrigger(item) })
  }
  const result = await service.runNow(resolved.trigger.id)
  notifyChange(onTriggerChange)
  return ok({
    ran: true,
    outcome: result.outcome,
    run: compactRun(result.run),
    trigger: fullTrigger(result.item),
  })
}

function runsAction(service: TriggerService, args: Record<string, unknown>): ToolResult {
  const id = requiredString(args, "id", "runs")
  if (id.failure !== undefined || id.value === undefined) return id.failure ?? failWithFix("runs", "id is required", "pass id, exact name or unique id prefix")
  const limit = optionalInteger(args, "limit", "runs", 1, RUNS_MAX_LIMIT)
  if (limit.failure !== undefined) return limit.failure
  const status = optionalEnum(args, "status", "runs", TRIGGER_RUN_STATUSES)
  if (status.failure !== undefined) return status.failure
  const cursor = optionalString(args, "cursor", "runs")
  if (cursor.failure !== undefined) return cursor.failure
  const resolved = resolveRef(service, id.value, "runs", false)
  if (resolved.failure !== undefined || resolved.trigger === undefined) return resolved.failure ?? failWithFix("runs", "trigger not found", "use action=\"list\"")
  const all = service.listRuns(resolved.trigger.id, RUNS_MAX_LIMIT)
  const filtered = status.value === undefined ? all : all.filter((run) => run.status === (status.value as TriggerRunStatus))
  let start = 0
  if (cursor.value !== undefined && cursor.value.trim() !== "") {
    const index = filtered.findIndex((run) => run.id === cursor.value?.trim())
    if (index < 0) {
      return failWithFix("runs", `cursor not found in recent runs: ${cursor.value}`, "omit cursor to start from the newest run, or pass the exact nextCursor from the previous runs result")
    }
    start = index + 1
  }
  const max = limit.value ?? RUNS_DEFAULT_LIMIT
  const page = filtered.slice(start, start + max)
  const hasMore = start + page.length < filtered.length
  const nextCursor = hasMore && page.length > 0 ? String(page[page.length - 1]?.id ?? "") : undefined
  return ok({
    trigger: { id: resolved.trigger.id, name: resolved.trigger.name },
    status: status.value ?? null,
    total: filtered.length,
    window: all.length,
    returned: page.length,
    runs: page.map(compactRun),
    nextCursor: nextCursor ?? null,
    hasMore,
  })
}

async function deleteAction(
  service: TriggerService,
  args: Record<string, unknown>,
  onTriggerChange: (() => void) | undefined,
): Promise<ToolResult> {
  const id = requiredString(args, "id", "delete")
  if (id.failure !== undefined || id.value === undefined) return id.failure ?? failWithFix("delete", "id is required", "pass the exact full trg-… id")
  const resolved = resolveRef(service, id.value, "delete", true)
  if (resolved.failure !== undefined || resolved.trigger === undefined) return resolved.failure ?? failWithFix("delete", "trigger not found", "use action=\"list\"")
  const target = resolved.trigger
  await service.deleteTrigger(target.id)
  notifyChange(onTriggerChange)
  return ok({ deleted: true, id: target.id, name: target.name })
}
