import type { ChildProcess } from "node:child_process"
import type { DatabaseSync } from "node:sqlite"
import type { Machine, MachineErrorCode, MachineForward, PortForwardRuntime } from "../shared/machine-types.ts"
import { maskProxyText } from "./proxy.ts"
import { formatForwardListenAddress } from "./port-forward-config.ts"
import { isAuthFailureCode } from "./ssh-core.ts"
import { classifySshStderr, scrubProxyDiagnostic } from "./ssh-exec.ts"

export type PortForwardErrorCode = MachineErrorCode | "PORT_IN_USE" | "FORWARD_FAILED"

export const PORT_FORWARD_READY_TIMEOUT_MS = 10_000

export const PORT_FORWARD_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]

export const PORT_FORWARD_STOP_TIMEOUT_MS = 1000

export const PORT_FORWARD_STDERR_MAX = 8192

export interface PortForwardManagerOptions {
  ctrlRoot: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  db: () => DatabaseSync | undefined
  now?: () => Date
  readyTimeoutMs?: number
  readyPollMs?: number
  stopTimeoutMs?: number
  reconnectDelaysMs?: number[]
  portFree?: (port: number) => Promise<boolean>
}

export interface ForwardAuditEvent {
  machineId: string
  actor: string
  action: string
  ok?: boolean
  detail?: Record<string, unknown>
}

export interface ForwardStartOptions {
  actor?: string
  reason?: "manual" | "autostart" | "reconnect" | "update"
  wait?: boolean
}

export interface ForwardStopOptions {
  actor?: string
  byUser?: boolean
  reason?: string
  wait?: boolean
  audit?: boolean
}

interface ManagedAttempt {
  generation: number
  machineId: string
  forwardId: string
  localPort: number
  targetHost: string
  targetPort: number
  startedAt: string
  child?: ChildProcess
  cleanup?: () => void
  exited: boolean
  ready: boolean
  done: boolean
  resolve: (runtime: PortForwardRuntime) => void
  promise: Promise<PortForwardRuntime>
}

interface ManagedEntry {
  machineId: string
  forwardId: string
  runtime: PortForwardRuntime
  desired: boolean
  suppressed: boolean
  generation: number
  consecutiveFailures: number
  retryTimer?: NodeJS.Timeout
  attempt?: ManagedAttempt
  killTimer?: NodeJS.Timeout
}

export function forwardRuntimeStopped(since: string): PortForwardRuntime {
  return { state: "stopped", since, attempts: 0 }
}

export function forwardViewOf(forward: MachineForward, runtime: PortForwardRuntime): Record<string, unknown> {
  return { ...forward, runtime: { ...runtime } }
}

export function cloneRuntime(runtime: PortForwardRuntime): PortForwardRuntime {
  return { ...runtime }
}

export function entryKey(machineId: string, forwardId: string): string {
  return `${machineId}\u0000${forwardId}`
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export function signalProcessTree(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (child === undefined) return
  const pid = child.pid
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, signal)
    } catch {}
  }
  try {
    child.kill(signal)
  } catch {}
}

export interface ForwardFailureDetail {
  code: PortForwardErrorCode
  message: string
  detail: string
}

export function sanitizeDetail(text: string, machine: Machine): string {
  const scrubbed = scrubProxyDiagnostic(maskProxyText(text), machine)
  return scrubbed
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240)
}

function stderrTail(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "")
  return lines.slice(-2).join(" · ")
}

export function classifyForwardFailure(
  stderr: string,
  machine: Machine,
  pinned: boolean,
  localMode: boolean,
  proxyActive: boolean,
  localPort: number,
): ForwardFailureDetail {
  const detail = sanitizeDetail(stderrTail(stderr), machine)
  if (/Address already in use|Could not request local forwarding|bind \[|forwarding failed/iu.test(stderr)) {
    return {
      code: "PORT_IN_USE",
      message: `local port ${localPort} is already in use on 127.0.0.1`,
      detail,
    }
  }
  const code = classifySshStderr(stderr, pinned, { local: localMode, proxy: proxyActive })
  return {
    code,
    message: forwardFailureMessage(code, localPort),
    detail: isAuthFailureCode(code) ? "" : detail,
  }
}

export function forwardFailureMessage(code: PortForwardErrorCode, localPort: number): string {
  switch (code) {
    case "PORT_IN_USE":
      return `local port ${localPort} is already in use on 127.0.0.1`
    case "HOST_KEY_UNKNOWN":
      return "host key is not trusted; test and trust the machine before starting forwards"
    case "HOST_KEY_CHANGED":
      return "host key changed; refusing to connect; verify the machine and re-trust it"
    case "AUTH_FAILED":
    case "AUTH_AGENT_UNAVAILABLE":
    case "AUTH_KEY_INVALID":
    case "AUTH_LOCAL_UNAVAILABLE":
      return "SSH authentication failed; check the machine credential"
    case "PROXY_FAILED":
      return "SSH proxy connection failed; check ProxyJump/ProxyCommand/SOCKS5 settings"
    case "MACHINE_OFFLINE":
      return "machine is unreachable"
    case "MACHINE_DISABLED":
      return "machine is disabled"
    case "TIMEOUT":
      return `local listener did not become ready on ${formatForwardListenAddress(localPort)}`
    case "CANCELLED":
      return "forward was cancelled"
    case "CONNECTION_LOST":
      return "SSH connection closed unexpectedly"
    default:
      return "SSH port forwarding failed"
  }
}

export function formattedError(failure: ForwardFailureDetail): string {
  return `${failure.code}: ${failure.message}${failure.detail === "" ? "" : ` (${failure.detail})`}`.slice(0, 500)
}
