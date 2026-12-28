import { spawn } from "node:child_process"
import { statSync } from "node:fs"

export function runTool(command: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean }> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let timedOut = false
    let settled = false
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env })
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.once("error", () => finish(null))
    child.once("close", (code) => finish(code))
  })
}

export type SshAgentUnavailableReason = "unset" | "unreachable" | "empty" | "unavailable"

export interface SshAgentStatus {
  available: boolean
  reason?: SshAgentUnavailableReason
}

export async function inspectSshAgent(env: NodeJS.ProcessEnv = process.env, timeoutMs = 4_000): Promise<SshAgentStatus> {
  const socket = typeof env.SSH_AUTH_SOCK === "string" ? env.SSH_AUTH_SOCK.trim() : ""
  if (socket === "") return { available: false, reason: "unset" }
  try {
    if (!statSync(socket).isSocket()) return { available: false, reason: "unreachable" }
  } catch {
    return { available: false, reason: "unreachable" }
  }
  const result = await runTool("ssh-add", ["-l"], timeoutMs, env)
  if (result.timedOut) return { available: false, reason: "unavailable" }
  if (result.code === 0) return { available: true }
  if (result.code === 1) return { available: false, reason: "empty" }
  if (result.code === 2) return { available: false, reason: "unreachable" }
  return { available: false, reason: "unavailable" }
}

export function sshAgentUnavailableMessage(reason: SshAgentUnavailableReason): string {
  if (reason === "unset") return "ssh-agent is not available in the ctrl service environment (SSH_AUTH_SOCK is not set); import a private key or SSH config instead"
  if (reason === "empty") return "ssh-agent on the ctrl service has no loaded keys; add a key on the ctrl host or import a private key or SSH config instead"
  if (reason === "unreachable") return "ssh-agent is not reachable from the ctrl service (SSH_AUTH_SOCK is stale or inaccessible); import a private key or SSH config instead"
  return "ssh-agent is not available in the ctrl service environment; import a private key or SSH config instead"
}
