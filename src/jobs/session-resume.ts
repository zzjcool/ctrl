import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

export interface SessionResumeInput {
  sessionPath: string
  cwd: string
  targetDir: string
}

export function sessionCwd(file: string): string | undefined {
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  const end = raw.indexOf("\n")
  const header = end < 0 ? raw : raw.slice(0, end)
  try {
    const record: unknown = JSON.parse(header)
    if (record === null || typeof record !== "object") return undefined
    const line = record as { type?: unknown; cwd?: unknown }
    if (line.type !== "session") return undefined
    return typeof line.cwd === "string" ? line.cwd : undefined
  } catch {
    return undefined
  }
}

export function prepareSession(input: SessionResumeInput): string {
  const recorded = sessionCwd(input.sessionPath)
  if (recorded === undefined) return input.sessionPath
  if (path.resolve(recorded) === path.resolve(input.cwd)) return input.sessionPath
  if (isDirectory(recorded)) return input.sessionPath
  try {
    cloneWithCwd(input)
  } catch {
    return input.sessionPath
  }
  return path.join(input.targetDir, path.basename(input.sessionPath))
}

function cloneWithCwd(input: SessionResumeInput): void {
  const raw = readFileSync(input.sessionPath, "utf8")
  const end = raw.indexOf("\n")
  const header = end < 0 ? raw : raw.slice(0, end)
  const rest = end < 0 ? "" : raw.slice(end)
  const record = JSON.parse(header) as Record<string, unknown>
  const target = path.join(input.targetDir, path.basename(input.sessionPath))
  mkdirSync(input.targetDir, { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ ...record, cwd: input.cwd })}${rest}`, "utf8")
  renameSync(temp, target)
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}
