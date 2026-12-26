import type { Mode } from "../flags.ts"

export const AGENT_SUBCOMMANDS = ["list", "new", "rm"] as const

export const JOB_SUBCOMMANDS = ["ls", "show", "stop", "steer"] as const

export const GROUP_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  data: ["status", "migrate"],
  focus: ["ls", "show", "done", "amend", "ack", "say", "logs", "drop", "reopen"],
  mem: ["search", "ls"],
  proposals: ["ls", "show", "apply", "discard"],
  settings: ["ls", "get", "set"],
  auth: ["login", "status"],
  triggers: ["ls", "show", "add", "update", "rm", "pause", "resume", "run", "runs"],
}

export const LOCAL_COMMANDS: Readonly<Record<string, Mode>> = {
  update: "update",
  compaction: "compaction",
  backup: "backup",
  restore: "restore",
}

export const CLIENT_COMMANDS: Readonly<Record<string, Mode>> = {
  status: "status",
  log: "log",
  attach: "attach",
  observe: "observe",
  say: "say",
  abort: "abort",
  inbox: "inbox",
  counts: "counts",
  doctor: "doctor",
}
