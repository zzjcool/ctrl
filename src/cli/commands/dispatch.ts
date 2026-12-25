import { runAbortCommand } from "./abort.ts"
import { runAttachCommand } from "./attach.ts"
import { runAuthLoginCommand, runAuthStatusCommand } from "./auth.ts"
import { runCountsCommand } from "./counts.ts"
import { runDoctorCommand } from "./doctor.ts"
import {
  runFocusAckCommand,
  runFocusAmendCommand,
  runFocusDoneCommand,
  runFocusDropCommand,
  runFocusListCommand,
  runFocusLogsCommand,
  runFocusReopenCommand,
  runFocusSayCommand,
  runFocusShowCommand,
} from "./focus.ts"
import { runInboxCancelCommand, runInboxListCommand } from "./inbox.ts"
import { runJobsListCommand, runJobsShowCommand, runJobsSteerCommand, runJobsStopCommand } from "./jobs.ts"
import { runLogCommand } from "./log.ts"
import { runMemoryListCommand, runMemorySearchCommand } from "./memory.ts"
import { runObserveCommand } from "./observe.ts"
import {
  runProposalsApplyCommand,
  runProposalsDiscardCommand,
  runProposalsListCommand,
  runProposalsShowCommand,
} from "./proposals.ts"
import { runSayCommand } from "./say.ts"
import { runSettingsGetCommand, runSettingsListCommand, runSettingsSetCommand } from "./settings.ts"
import { runStatusCommand } from "./status.ts"
import { runTriggersCommand } from "./triggers.ts"
import type { ClientOptions } from "../http.ts"
import type { Flags, Mode } from "../flags.ts"

const CLIENT_MODES: readonly Mode[] = [
  "status",
  "log",
  "attach",
  "observe",
  "say",
  "abort",
  "inbox",
  "counts",
  "jobs-ls",
  "jobs-show",
  "jobs-stop",
  "jobs-steer",
  "focus-ls",
  "focus-show",
  "focus-done",
  "focus-amend",
  "focus-say",
  "focus-logs",
  "focus-drop",
  "focus-reopen",
  "focus-ack",
  "mem-search",
  "mem-ls",
  "proposals-ls",
  "proposals-show",
  "proposals-apply",
  "proposals-discard",
  "settings-ls",
  "settings-get",
  "settings-set",
  "triggers-ls",
  "triggers-show",
  "triggers-add",
  "triggers-update",
  "triggers-rm",
  "triggers-pause",
  "triggers-resume",
  "triggers-run",
  "triggers-runs",
  "doctor",
  "auth-login",
  "auth-status",
]

const CLIENT_MODE_SET: ReadonlySet<string> = new Set<string>(CLIENT_MODES)

export function isClientMode(mode: Mode): boolean {
  return CLIENT_MODE_SET.has(mode)
}

export interface CommandIo {
  out?: (line: string) => void
  err?: (line: string) => void
  env?: NodeJS.ProcessEnv
  token?: string | null
  home?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export function clientOptions(flags: Flags, io: CommandIo): ClientOptions {
  return {
    host: flags.host,
    port: flags.port,
    json: flags.json,
    out: io.out,
    err: io.err,
    env: io.env,
    token: io.token,
    home: io.home,
    timeoutMs: io.timeoutMs,
    fetch: io.fetch,
  }
}

export async function runClientCommand(flags: Flags, io: CommandIo = {}): Promise<number> {
  const options = clientOptions(flags, io)
  switch (flags.mode) {
    case "status": return await runStatusCommand(options)
    case "log":
      return await runLogCommand({ ...options, tail: flags.tail })
    case "attach":
      return await runAttachCommand({
        ...options,
        ...(flags.tail === undefined ? {} : { tail: flags.tail }),
        ...(io.signal === undefined ? {} : { signal: io.signal }),
      })
    case "observe":
      return await runObserveCommand({ ...options, ...(flags.days === undefined ? {} : { days: flags.days }) })
    case "say":
      return await runSayCommand({
        ...options,
        text: flags.text ?? "",
        ...(flags.idempotencyKey === undefined ? {} : { idempotencyKey: flags.idempotencyKey }),
      })
    case "abort": return await runAbortCommand(options)
    case "inbox":
      return flags.inboxSeq === undefined
        ? await runInboxListCommand(options)
        : await runInboxCancelCommand({ ...options, seq: flags.inboxSeq })
    case "counts":
      return await runCountsCommand(options)
    case "jobs-ls":
      return await runJobsListCommand({ ...options, state: flags.state })
    case "jobs-show":
      return await runJobsShowCommand({ ...options, id: flags.id ?? "", lines: flags.lines })
    case "jobs-stop":
      return await runJobsStopCommand({ ...options, id: flags.id ?? "" })
    case "jobs-steer":
      return await runJobsSteerCommand({
        ...options,
        id: flags.id ?? "",
        text: flags.text ?? "",
        followUp: flags.followUp === true,
      })
    case "focus-ls":
    case "focus-show":
    case "focus-done":
    case "focus-amend":
    case "focus-say":
    case "focus-logs":
    case "focus-drop":
    case "focus-reopen":
    case "focus-ack":
      return await runFocusClientCommand(flags, options)
    case "mem-search":
      return await runMemorySearchCommand({ ...options, query: flags.query ?? "" })
    case "mem-ls":
      return await runMemoryListCommand(options)
    case "proposals-ls":
      return await runProposalsListCommand(options)
    case "proposals-show":
      return await runProposalsShowCommand({ ...options, id: flags.id ?? "" })
    case "proposals-apply":
      return await runProposalsApplyCommand({ ...options, id: flags.id ?? "" })
    case "proposals-discard":
      return await runProposalsDiscardCommand({ ...options, id: flags.id ?? "" })
    case "settings-ls":
      return await runSettingsListCommand(options)
    case "settings-get":
      return await runSettingsGetCommand({ ...options, key: flags.key ?? "" })
    case "settings-set":
      return await runSettingsSetCommand({ ...options, key: flags.key ?? "", value: flags.value ?? "" })
    case "doctor":
      return await runDoctorCommand(options)
    case "auth-login":
      return await runAuthLoginCommand(options)
    case "auth-status":
      return await runAuthStatusCommand(options)
    default:
      if (flags.mode.startsWith("triggers-")) return await runTriggersCommand(flags, options)
      throw new Error(`not a server command: ${flags.mode}`)
  }
}

async function runFocusClientCommand(flags: Flags, options: ClientOptions): Promise<number> {
  switch (flags.mode) {
    case "focus-ls":
      return await runFocusListCommand({ ...options, state: flags.state, unread: flags.unread === true })
    case "focus-show":
      return await runFocusShowCommand({ ...options, id: flags.id ?? "" })
    case "focus-done":
      return await runFocusDoneCommand({ ...options, id: flags.id ?? "" })
    case "focus-amend":
      return await runFocusAmendCommand({ ...options, id: flags.id ?? "", text: flags.text ?? "", redirect: flags.redirect === true })
    case "focus-say":
      return await runFocusSayCommand({ ...options, id: flags.id ?? "", text: flags.text ?? "", redirect: flags.redirect === true })
    case "focus-logs":
      return await runFocusLogsCommand({ ...options, id: flags.id ?? "" })
    case "focus-drop":
      return await runFocusDropCommand({ ...options, id: flags.id ?? "", reason: flags.text ?? "" })
    case "focus-reopen":
      return await runFocusReopenCommand({ ...options, id: flags.id ?? "" })
    case "focus-ack":
      return await runFocusAckCommand({
        ...options,
        ...(flags.all === true ? { all: true } : { all: false, id: flags.id ?? "" }),
      })
    default:
      throw new Error(`not a focus command: ${flags.mode}`)
  }
}
