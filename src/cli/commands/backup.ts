import { createBackup, type BackupResult } from "../../backup/create.ts"
import { restoreBackup, type RestoreResult } from "../../backup/restore.ts"
import { resolveRoot } from "../../server/agents.ts"
import { errorMessage } from "../../shared/strings.ts"

export interface BackupCommandOptions {
  root?: string
  agent: string
  output?: string
  json: boolean
  env?: NodeJS.ProcessEnv
  now?: Date
  write?: (line: string) => void
  fail?: (line: string) => void
}

export interface RestoreCommandOptions {
  root?: string
  agent: string
  archive: string
  force: boolean
  json: boolean
  env?: NodeJS.ProcessEnv
  now?: Date
  write?: (line: string) => void
  fail?: (line: string) => void
}

interface Writers {
  write: (line: string) => void
  fail: (line: string) => void
}

function writers(options: { write?: (line: string) => void; fail?: (line: string) => void }): Writers {
  return {
    write: options.write ?? ((line: string) => process.stdout.write(`${line}\n`)),
    fail: options.fail ?? ((line: string) => process.stderr.write(line)),
  }
}

export async function runBackupCommand(options: BackupCommandOptions): Promise<number> {
  const { write, fail } = writers(options)
  const root = resolveRoot(options.root, options.env ?? process.env)
  try {
    const result = await createBackup({
      root,
      agent: options.agent,
      ...(options.output !== undefined ? { out: options.output } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
    write(options.json ? JSON.stringify(result, null, 2) : formatBackup(result))
    return 0
  } catch (error) {
    fail(`ctrl: ${errorMessage(error)}\n`)
    return 1
  }
}

export async function runRestoreCommand(options: RestoreCommandOptions): Promise<number> {
  const { write, fail } = writers(options)
  const root = resolveRoot(options.root, options.env ?? process.env)
  try {
    const result = await restoreBackup({
      root,
      agent: options.agent,
      archive: options.archive,
      force: options.force,
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
    write(options.json ? JSON.stringify(result, null, 2) : formatRestore(result))
    return 0
  } catch (error) {
    fail(`ctrl: ${errorMessage(error)}\n`)
    return 1
  }
}

export function formatBackup(result: BackupResult): string {
  return (
    `backed up ${result.agent} to ${result.archive}\n` +
    `  ${result.files} files, ${result.bytes} bytes, ${result.events} events`
  )
}

export function formatRestore(result: RestoreResult): string {
  const replaced = result.replaced ? " (replaced the previous home)" : ""
  return (
    `restored ${result.agent} from ${result.archive}${replaced}\n` +
    `  ${result.home}\n` +
    `  ${result.files} files, ${result.bytes} bytes, ${result.events} events`
  )
}
