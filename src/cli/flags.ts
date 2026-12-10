export type Mode =
  | "serve"
  | "agent-list"
  | "agent-new"
  | "agent-rm"
  | "update"
  | "compaction"
  | "status"
  | "log"
  | "say"
  | "abort"
  | "jobs-ls"
  | "jobs-show"
  | "jobs-stop"
  | "counts"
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

  piBin: string

  piProvider: string

  maxWorkers?: number

  jobTimeoutMinutes?: number

  stallMinutes?: number

  heartbeatMinutes?: number

  heartbeatBudget?: number

  heartbeatMax?: number

  model?: string
  reasoningEffort?: string

  json: boolean

  purge: boolean

  force: boolean

  yes: boolean

  tail?: number

  lines?: number

  state?: string

  text?: string

  id?: string
}
