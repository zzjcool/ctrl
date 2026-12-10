import { runAbortCommand } from "./abort.ts"
import { runCountsCommand } from "./counts.ts"
import { runJobsListCommand, runJobsShowCommand, runJobsStopCommand } from "./jobs.ts"
import { runLogCommand } from "./log.ts"
import { runSayCommand } from "./say.ts"
import { runStatusCommand } from "./status.ts"
import type { ClientOptions } from "../http.ts"
import type { Flags, Mode } from "../flags.ts"

export const CLIENT_MODES: readonly Mode[] = [
  "status",
  "log",
  "say",
  "abort",
  "counts",
  "jobs-ls",
  "jobs-show",
  "jobs-stop",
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
  switch (flags.mode) {
    case "status":
      return await runStatusCommand(clientOptions(flags, io))
    case "log":
      return await runLogCommand({ ...clientOptions(flags, io), tail: flags.tail })
    case "say":
      return await runSayCommand({ ...clientOptions(flags, io), text: flags.text ?? "" })
    case "abort":
      return await runAbortCommand(clientOptions(flags, io))
    case "counts":
      return await runCountsCommand(clientOptions(flags, io))
    case "jobs-ls":
      return await runJobsListCommand({ ...clientOptions(flags, io), state: flags.state })
    case "jobs-show":
      return await runJobsShowCommand({ ...clientOptions(flags, io), id: flags.id ?? "", lines: flags.lines })
    case "jobs-stop":
      return await runJobsStopCommand({ ...clientOptions(flags, io), id: flags.id ?? "" })
    default:
      throw new Error(`not a server command: ${flags.mode}`)
  }
}
