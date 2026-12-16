import { statSync } from "node:fs"

export { appendNote } from "../util/file-note.ts"
import path from "node:path"
import { errorMessage } from "../shared/strings.ts"
import { PI_DIRNAME, isJobId, jobsDir } from "./store.ts"

export function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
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

export function lastModifiedMs(file: string): number | undefined {
  try {
    const info = statSync(file)
    return info.isFile() ? info.mtimeMs : undefined
  } catch {
    return undefined
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function warnExit(error: unknown): void {
  process.stderr.write(`ctrl: job exit listener failed: ${errorMessage(error)}\n`)
}

