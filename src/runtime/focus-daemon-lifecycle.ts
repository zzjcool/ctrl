import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export function focusDaemonEntryPath(moduleUrl: string = import.meta.url): string {
  const self = fileURLToPath(moduleUrl)
  const extension = path.extname(self) === ".js" ? ".js" : ".ts"
  return path.join(path.dirname(self), `focus-daemon${extension}`)
}

export function focusDaemonEntryArgv(entry: string, configJson: string): string[] {
  return entry.endsWith(".ts") ? ["--experimental-strip-types", entry, configJson] : [entry, configJson]
}

export function positive(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

export function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function spawnFocusDaemonProcess(input: {
  argv: string[]
  agentHome: string
  env: NodeJS.ProcessEnv
  cwd: string
  logFile: string
}): void {
  let stderrFd: number | undefined
  try {
    mkdirSync(input.agentHome, { recursive: true })
    mkdirSync(path.dirname(input.logFile), { recursive: true, mode: 0o700 })
    stderrFd = openSync(input.logFile, "a")
  } catch {
    stderrFd = undefined
  }
  const child = spawn(process.execPath, input.argv, {
    detached: true,
    stdio: stderrFd === undefined ? "ignore" : ["ignore", "ignore", stderrFd],
    env: input.env,
    cwd: input.cwd,
  })
  if (stderrFd !== undefined) {
    try {
      closeSync(stderrFd)
    } catch {}
  }
  child.on("error", () => undefined)
  child.unref()
}

export class FocusDaemonRequestError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = "FocusDaemonRequestError"
    this.code = code
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function logFocusDaemon(line: string): void {
  process.stderr.write(`ctrl: focus-daemon ${line}\n`)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const closing = stat.lastIndexOf(")")
    const state = closing >= 0 ? stat.slice(closing + 2, closing + 3) : ""
    if (state === "Z" || state === "X") return false
  } catch {}
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  if (pid === process.pid) return
  try {
    process.kill(pid, signal)
  } catch {}
}

export async function terminateStaleDaemon(input: {
  pid: number
  retireGraceMs: number
  terminateWaitMs: number
  shutdown: () => Promise<unknown>
}): Promise<void> {
  await input.shutdown()
  if (input.pid === process.pid) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    return
  }
  await waitForProcessExit(input.pid, input.retireGraceMs)
  if (isPidAlive(input.pid)) {
    logFocusDaemon(`old pid=${input.pid} ignored graceful shutdown; sending SIGTERM`)
    signalPid(input.pid, "SIGTERM")
    await waitForProcessExit(input.pid, input.terminateWaitMs)
  }
  if (isPidAlive(input.pid)) {
    logFocusDaemon(`old pid=${input.pid} still alive after SIGTERM; sending SIGKILL`)
    signalPid(input.pid, "SIGKILL")
    await waitForProcessExit(input.pid, 1_000)
  }
  if (isPidAlive(input.pid)) throw new Error(`stale focus daemon pid ${input.pid} did not exit`)
}
