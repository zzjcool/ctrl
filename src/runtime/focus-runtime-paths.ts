import { createHash } from "node:crypto"
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { resolveTmpDir } from "../shared/data-dirs.ts"

export const FOCUS_SOCKET_FILENAME = "focus-runtime.sock"
const FOCUS_PID_FILENAME = "focus-runtime.pid"
export const FOCUS_SOCKET_BUDGET_BYTES = 96
export const FOCUS_SOCKET_DIR = path.join(resolveTmpDir(), "ctrl-focus")

export function focusRuntimeSocketPath(agentHome: string): string {
  const root = path.resolve(agentHome)
  const direct = path.join(root, FOCUS_SOCKET_FILENAME)
  if (Buffer.byteLength(direct, "utf8") <= FOCUS_SOCKET_BUDGET_BYTES) return direct
  mkdirSync(FOCUS_SOCKET_DIR, { recursive: true, mode: 0o700 })
  const digest = createHash("sha256").update(root).digest("hex").slice(0, 16)
  return path.join(FOCUS_SOCKET_DIR, `${digest}.sock`)
}

export function focusRuntimePidPath(agentHome: string): string {
  return path.join(path.resolve(agentHome), FOCUS_PID_FILENAME)
}

export function writeFocusRuntimePid(agentHome: string, pid: number = process.pid): void {
  const file = focusRuntimePidPath(agentHome)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${pid}\n`, { mode: 0o600 })
}

export function clearFocusRuntimePid(agentHome: string): void {
  const file = focusRuntimePidPath(agentHome)
  if (!existsSync(file)) return
  try {
    unlinkSync(file)
  } catch {

  }
}

export function clearFocusSocket(socketPath: string): void {
  if (!existsSync(socketPath)) return
  try {
    unlinkSync(socketPath)
  } catch {

  }
}
