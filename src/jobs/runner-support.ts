import { accessSync, constants as fsConstants, existsSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { getSetting } from "../settings/settings.ts"
import { errorMessage } from "../shared/strings.ts"
import { DEFAULT_WORKER_PROTOCOL, WORKER_PROTOCOL_ENV, WORKER_PROTOCOL_SETTING, isWorkerProtocol } from "./limits.ts"
import type { WorkerProtocol } from "./limits.ts"
import { PI_DIRNAME, isJobId, jobsDir } from "./store.ts"

export function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

export function resolveWorkerProtocol(env: NodeJS.ProcessEnv = process.env): WorkerProtocol {
  const requested = nonEmpty(env[WORKER_PROTOCOL_ENV])
  if (requested !== undefined && isWorkerProtocol(requested)) return requested
  const stored = getSetting(WORKER_PROTOCOL_SETTING)
  return isWorkerProtocol(stored) ? stored : DEFAULT_WORKER_PROTOCOL
}

export function resolveBinary(requested: string): string | undefined {
  if (requested.includes(path.sep)) return isExecutableFile(requested) ? requested : undefined
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue
    const candidate = path.join(dir, requested)
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

export function sessionOwnerId(agentHome: string, sessionPath: string | undefined): string | undefined {
  if (sessionPath === undefined) return undefined
  const dir = path.dirname(path.resolve(sessionPath))
  if (path.basename(dir) !== PI_DIRNAME) return undefined
  const jobDir = path.dirname(dir)
  if (path.dirname(jobDir) !== path.resolve(jobsDir(agentHome))) return undefined
  const id = path.basename(jobDir)
  return isJobId(id) ? id : undefined
}

export function resolveCwd(requested: string | undefined, fallback: string): string | undefined {
  const raw = nonEmpty(requested) ?? nonEmpty(fallback)
  if (raw === undefined) return undefined
  const resolved = path.resolve(fallback, raw)
  try {
    return statSync(resolved).isDirectory() ? resolved : undefined
  } catch {
    return undefined
  }
}

export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(-pid, signal)
    return
  } catch {

  }
  try {
    process.kill(pid, signal)
  } catch {

  }
}

export function lastModifiedMs(file: string): number | undefined {
  try {
    const info = statSync(file)
    return info.isFile() ? info.mtimeMs : undefined
  } catch {
    return undefined
  }
}

export function appendNote(logFile: string, note: string): void {
  if (!existsSync(logFile)) return
  try {
    writeFileSync(logFile, `${note}\n`, { encoding: "utf8", flag: "a" })
  } catch {

  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function warnExit(error: unknown): void {
  process.stderr.write(`ctrl: job exit listener failed: ${errorMessage(error)}\n`)
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}
