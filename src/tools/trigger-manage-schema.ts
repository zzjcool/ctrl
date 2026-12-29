import type { JsonSchema } from "../engine/types.ts"

export const TRIGGER_MANAGE_ACTIONS = ["list", "get", "preview", "create", "update", "pause", "resume", "run", "runs", "delete"] as const

export type TriggerManageAction = (typeof TRIGGER_MANAGE_ACTIONS)[number]

export const TRIGGER_KINDS = ["cron", "every", "once"] as const

export const TRIGGER_OVERLAPS = ["skip", "allow"] as const

export const TRIGGER_CATCH_UPS = ["skip", "once_within"] as const

export const TRIGGER_RUN_STATUSES = ["created", "skipped", "failed", "missed"] as const

export const TEMPLATE_KEYS = [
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
  "precheck",
] as const

export const SCHEDULE_KEYS = ["kind", "expr"] as const

export const ALL_KEYS = [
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

export const ACTION_KEYS: Record<TriggerManageAction, readonly string[]> = {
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

export const TRIGGER_MANAGE_DESCRIPTION =
  "Manage scheduled Focus triggers directly with action (no Focus or HTTP needed): list/get/preview/create/update/pause/resume/run/runs/delete. " +
  "list filters by query/enabled (limit 1–200); get resolves id, exact name or unique id prefix and returns the full template, policy, next time and recent runs; " +
  "preview returns the next runs for schedule {kind:\"cron\"|\"every\"|\"once\", expr} + timezone + count 1–10; " +
  "create requires name, schedule, template {title, goal, stages 2–6 short names, optional role name/id, machine id/name, repo, cwd, checks, deployRequired, tokenBudget, maxSteps, precheck} and optional enabled/overlap/catchUp/graceMs/maxRunsPerDay/notifyFailures; remote templates validate cwd over SSH (explicit cwd, else role workdir, else repo) to exist and be a directory; " +
  "template.precheck is an optional {command, timeoutMs? 100–120000 (default 10000), onError? \"run\"|\"fail\" (default \"run\")} shell script run at every due slot and manual run (local machine/cwd/repo, or over SSH on template.machine) before opening a Focus: exit 0 with empty stdout or {\"run\":true} runs; exit 0 with {\"run\":false,\"reason\":\"…\"} or {\"skip\":true,\"reason\":\"…\"} or exit code 10 skips this slot (history status skipped with the reason, no Focus/tokens/notice); other exit codes, timeouts and invalid JSON are errors: onError run still opens the Focus (default fail-safe, warning saved on the run), onError fail records a failed run, increments the failure streak and notifies; skip updates nextRunAt and honors overlap/daily-limit/missed rules; update template.precheck:null clears it; " +
  "update patches only the provided fields (id plus at least one field) and recomputes nextRunAt; pause/resume change enabled state; " +
  "run immediately creates a real Focus, spends tokens and may notify (warning: only when the human asked or the task needs it now); precheck is still evaluated for action=run; " +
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

const PRECHECK_SCHEMA = {
  type: ["object", "null"],
  description:
    "Optional precheck script run before opening a Focus at each due slot and manual run. exit 0 + empty output or {\"run\":true} runs; exit 0 + {\"run\":false,\"reason\":\"…\"} or {\"skip\":true,\"reason\":\"…\"} or exit 10 skips (history skipped, no Focus/tokens/notice). Other exit codes/timeouts/invalid JSON follow onError: run (default fail-safe, still opens Focus with warning) or fail (failed run + notify). Runs locally in template cwd/repo or over SSH on template.machine/cwd. Pass null on update to clear.",
  properties: {
    command: { type: "string", description: "Shell command or script (bash -lc locally; sh -lc over SSH)." },
    timeoutMs: { type: "integer", minimum: 100, maximum: 120000, description: "Timeout in ms 100–120000 (default 10000)." },
    onError: { type: "string", enum: ["run", "fail"], description: "On error/timeout/invalid output: run (default) or fail." },
  },
  required: ["command"],
  additionalProperties: false,
}

const TEMPLATE_SCHEMA = {
  type: "object",
  description:
    "Focus template. create requires title, goal and stages (2–6 unique short names, each ≤24 chars); optional role (existing role name or id), machine (machine id/name or local, requires the role to allow it), repo, cwd, checks, deployRequired, tokenBudget, maxSteps, precheck. update merges the provided fields into the existing template; precheck:null clears precheck.",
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
    precheck: PRECHECK_SCHEMA,
  },
  required: [],
  additionalProperties: false,
}

export const TRIGGER_MANAGE_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...TRIGGER_MANAGE_ACTIONS],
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
