export type Mode =
  | "serve"
  | "agent-list"
  | "agent-new"
  | "agent-rm"
  | "update"
  | "compaction"
  | "backup"
  | "restore"
  | "data-status"
  | "data-migrate"
  | "status"
  | "log"
  | "attach"
  | "observe"
  | "say"
  | "abort"
  | "inbox"
  | "jobs-ls"
  | "jobs-show"
  | "jobs-stop"
  | "jobs-steer"
  | "counts"
  | "focus-ls"
  | "focus-show"
  | "focus-done"
  | "focus-amend"
  | "focus-say"
  | "focus-logs"
  | "focus-drop"
  | "focus-reopen"
  | "focus-ack"
  | "mem-search"
  | "mem-ls"
  | "proposals-ls"
  | "proposals-show"
  | "proposals-apply"
  | "proposals-discard"
  | "settings-ls"
  | "settings-get"
  | "settings-set"
  | "triggers-ls"
  | "triggers-show"
  | "triggers-add"
  | "triggers-update"
  | "triggers-rm"
  | "triggers-pause"
  | "triggers-resume"
  | "triggers-run"
  | "triggers-runs"
  | "doctor"
  | "auth-login"
  | "auth-status"
  | "help"
  | "version"

export interface Flags {
  mode: Mode

  name?: string
  port?: number
  host?: string
  workspace?: string
  root?: string
  agent: string

  jobTimeoutMinutes?: number

  stallMinutes?: number

  heartbeatMinutes?: number

  heartbeatBudget?: number

  heartbeatMax?: number

  model?: string
  reasoningEffort?: string

  json: boolean

  purge: boolean

  dryRun?: boolean

  force: boolean

  redirect: boolean

  yes: boolean

  tail?: number

  followUp?: boolean

  lines?: number

  days?: number

  state?: string

  unread?: boolean

  all?: boolean

  output?: string

  archive?: string

  text?: string

  id?: string

  inboxSeq?: number

  idempotencyKey?: string

  query?: string

  key?: string

  value?: string

  kind?: "cron" | "every" | "once"

  expr?: string

  timezone?: string

  title?: string

  goal?: string

  stages?: string[]

  role?: string

  repo?: string

  cwd?: string

  tokenBudget?: number

  maxSteps?: number

  overlap?: "skip" | "allow"

  catchUp?: "skip" | "once_within"

  graceMs?: number

  maxRunsPerDay?: number

  notifyFailures?: boolean

  enabled?: boolean
}
