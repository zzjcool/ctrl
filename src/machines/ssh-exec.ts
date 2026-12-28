import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Machine, MachineErrorCode, MachineProxy } from "../shared/machine-types.ts"
import { LOCAL_SSH_AUTH_REF } from "../shared/machine-types.ts"
import { knownHostsAlias, knownHostsFile, machineCredentialRef, machineProxyPasswordRef, readMachineCredential } from "./secrets.ts"
import { proxySocksHostPort } from "./proxy.ts"
import { SSH_CONNECT_TIMEOUT_SEC, machineFailure, shellQuote, validateSshPrivateKey } from "./ssh-core.ts"
import { inspectLocalSshEnvironment, localIdentityArgs, localSshEnv, localSshHome, localSshUnavailableMessage, readableLocalConfigPath, resolveLocalSshConfig } from "./ssh-local.ts"
import { inspectSshAgent, sshAgentUnavailableMessage } from "./ssh-tool.ts"

export interface SshExecResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: Buffer
  timedOut: boolean
  aborted: boolean
  outputTruncated: boolean
}

export interface SshExecOptions {
  input?: Buffer | string
  signal?: AbortSignal
  timeoutMs?: number
  maxOutputBytes?: number
  onData?: (chunk: Buffer) => void
  streamOnly?: boolean
  credential?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  strictHostKeyChecking?: "yes" | "accept-new"
  proxyPassword?: string
  knownHostsRoot?: string
}

interface PreparedKey {
  file: string
  dir: string
}

function prepareKeyFile(value: string): PreparedKey {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-mkey-"))
  const file = path.join(dir, "id")
  writeFileSync(file, value.endsWith("\n") ? value : `${value}\n`, { mode: 0o600 })
  return { file, dir }
}

function cleanupKeyFile(prepared: PreparedKey | undefined): void {
  if (prepared === undefined) return
  try {
    rmSync(prepared.dir, { recursive: true, force: true })
  } catch {}
}

export interface SshBaseOptions {
  localConfig?: string
  defaultIdentityFiles?: string[]
  strictHostKeyChecking?: "yes" | "accept-new"
  knownHostsRoot?: string
}

function socks5HelperCommand(): string {
  const current = fileURLToPath(import.meta.url)
  const ext = path.extname(current)
  const helper = path.join(path.dirname(current), `socks5-connect${ext === ".ts" ? ".ts" : ".js"}`)
  const parts = ext === ".ts" ? [process.execPath, "--experimental-strip-types", helper] : [process.execPath, helper]
  return parts.map(shellQuote).join(" ")
}

export function socks5ProxyCommand(proxy: Extract<MachineProxy, { type: "socks5" }>): string {
  return `${socks5HelperCommand()} --proxy ${shellQuote(proxySocksHostPort(proxy))} '%h' '%p'`
}

function proxySshArgs(proxy: MachineProxy | undefined): string[] {
  if (proxy === undefined) return []
  if (proxy.type === "jump") return ["-J", proxy.jump]
  if (proxy.type === "command") return ["-o", `ProxyCommand=${proxy.command}`]
  return ["-o", `ProxyCommand=${socks5ProxyCommand(proxy)}`]
}

export function sshBaseArgs(machine: Machine, ctrlRoot: string, keyFile?: string, options: SshBaseOptions = {}): string[] {
  const host = machine.host ?? ""
  const port = machine.port ?? 22
  const username = machine.username ?? ""
  const alias = knownHostsAlias(machine.id)
  const knownHosts = knownHostsFile(options.knownHostsRoot ?? ctrlRoot)
  const localMode = keyFile === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
  const args: string[] = []
  if (!localMode) args.push("-F", "/dev/null")
  else if (options.localConfig !== undefined) args.push("-F", options.localConfig)
  args.push(...proxySshArgs(machine.proxy))
  args.push(
    "-o", "BatchMode=yes",
    "-o", `StrictHostKeyChecking=${options.strictHostKeyChecking ?? "yes"}`,
    "-o", `UserKnownHostsFile=${knownHosts}`,
    "-o", "GlobalKnownHostsFile=none",
    "-o", `HostKeyAlias=${alias}`,
    "-o", "ClearAllForwardings=yes",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "PermitLocalCommand=no",
    "-o", "SendEnv=-*",
    "-o", `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SEC}`,
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "LogLevel=ERROR",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "PreferredAuthentications=publickey",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
  )
  if (keyFile !== undefined) {
    args.push("-i", keyFile, "-o", "IdentitiesOnly=yes")
  } else if (localMode) {
    for (const file of options.defaultIdentityFiles ?? []) args.push("-i", file)
  } else {
    args.push("-o", "IdentityFile=none")
  }
  args.push("-p", String(port), "-l", username, "--", host)
  return args
}

function abortedSshResult(): SshExecResult {
  return {
    exitCode: null,
    signal: null,
    stdout: Buffer.alloc(0),
    stderr: Buffer.from("CANCELLED: operation aborted before start"),
    timedOut: false,
    aborted: true,
    outputTruncated: false,
  }
}

interface SshProcessState {
  settled: boolean
  timedOut: boolean
  aborted: boolean
  outputTruncated: boolean
  stdout: Buffer[]
  stderr: Buffer[]
  stdoutBytes: number
  stderrBytes: number
}

function consumeSshChunk(
  state: SshProcessState,
  chunk: Buffer,
  kind: "out" | "err",
  maxOutputBytes: number,
  options: SshExecOptions,
): void {
  if (options.streamOnly === true) {
    options.onData?.(chunk)
    return
  }
  const used = kind === "out" ? state.stdoutBytes : state.stderrBytes
  const remaining = maxOutputBytes - used
  if (remaining <= 0) {
    state.outputTruncated = true
    return
  }
  const kept = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
  if (chunk.length > remaining) state.outputTruncated = true
  if (kind === "out") state.stdoutBytes += kept.length
  else state.stderrBytes += kept.length
  if (kind === "out") state.stdout.push(kept)
  else state.stderr.push(kept)
  if (kept.length > 0) options.onData?.(kept)
}

function buildSshResult(state: SshProcessState, code: number | null, signal: NodeJS.Signals | null): SshExecResult {
  return {
    exitCode: code,
    signal,
    stdout: Buffer.concat(state.stdout),
    stderr: Buffer.concat(state.stderr),
    timedOut: state.timedOut,
    aborted: state.aborted,
    outputTruncated: state.outputTruncated,
  }
}

function runSshProcess(
  args: string[],
  prepared: PreparedKey | undefined,
  timeoutMs: number,
  maxOutputBytes: number,
  options: SshExecOptions,
  env: NodeJS.ProcessEnv,
): Promise<SshExecResult> {
  return new Promise<SshExecResult>((resolve, reject) => {
    const state: SshProcessState = { settled: false, timedOut: false, aborted: false, outputTruncated: false, stdout: [], stderr: [], stdoutBytes: 0, stderrBytes: 0 }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], env })
    } catch (error) {
      cleanupKeyFile(prepared)
      reject(machineFailure("MACHINE_OFFLINE", error instanceof Error ? error.message : String(error)))
      return
    }
    const kill = (): void => {
      try { child.kill("SIGTERM") } catch {}
      const killTimer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 750)
      killTimer.unref?.()
    }
    const onAbort = (): void => { state.aborted = true; kill() }
    options.signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => { state.timedOut = true; kill() }, timeoutMs)
    timer.unref?.()
    child.stdout?.on("data", (chunk: Buffer) => consumeSshChunk(state, chunk, "out", maxOutputBytes, options))
    child.stderr?.on("data", (chunk: Buffer) => consumeSshChunk(state, chunk, "err", maxOutputBytes, options))
    child.once("error", (error) => {
      if (state.settled) return
      state.settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      cleanupKeyFile(prepared)
      reject(machineFailure("CONNECTION_LOST", error.message))
    })
    child.once("close", (code, signal) => {
      if (state.settled) return
      state.settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      cleanupKeyFile(prepared)
      resolve(buildSshResult(state, code, signal as NodeJS.Signals | null))
    })
    try {
      child.stdin?.on("error", () => undefined)
      if (options.input !== undefined) child.stdin?.end(options.input)
      else child.stdin?.end()
    } catch {}
  })
}

export async function execSsh(
  machine: Machine,
  ctrlRoot: string,
  remoteCommand: string,
  options: SshExecOptions = {},
): Promise<SshExecResult> {
  if (machine.kind !== "ssh" || machine.host === undefined || machine.host === "") {
    throw machineFailure("MACHINE_UNKNOWN", "not an SSH machine")
  }
  if (options.signal?.aborted) return abortedSshResult()
  const localMode = options.credential === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
  const usesKey = options.credential !== undefined || (!localMode && machine.credentialRef !== undefined && machine.credentialRef !== "")
  const homeDir = localSshHome(options.env, options.homeDir)
  const env = localSshEnv(homeDir, options.env)
  const socks5 = machine.proxy?.type === "socks5" ? machine.proxy : undefined
  if (socks5 !== undefined) {
    const proxyPassword = options.proxyPassword ?? readMachineCredential(ctrlRoot, machineProxyPasswordRef(machine.id))
    if (proxyPassword !== undefined && proxyPassword !== "") {
      env.CTRL_SOCKS5_USER = socks5.username ?? ""
      env.CTRL_SOCKS5_PASSWORD = proxyPassword
    }
  }
  let prepared: PreparedKey | undefined
  let localConfig: string | undefined
  let defaultIdentityFiles: string[] = []
  if (usesKey) {
    const credential = options.credential !== undefined
      ? options.credential
      : readMachineCredential(ctrlRoot, machine.credentialRef ?? machineCredentialRef(machine.id))
    if (credential === undefined) {
      throw machineFailure("AUTH_KEY_INVALID", "private key credential is missing or unreadable; re-import the private key")
    }
    const invalid = validateSshPrivateKey(credential)
    if (invalid !== undefined) throw machineFailure("AUTH_KEY_INVALID", invalid)
    prepared = prepareKeyFile(credential)
  } else if (localMode) {
    const status = await inspectLocalSshEnvironment(env, homeDir)
    if (!status.available) {
      throw machineFailure("AUTH_LOCAL_UNAVAILABLE", localSshUnavailableMessage(status))
    }
    localConfig = readableLocalConfigPath(homeDir)
    defaultIdentityFiles = localIdentityArgs(homeDir)
    if (options.signal?.aborted) return abortedSshResult()
  } else {
    const agent = await inspectSshAgent(env)
    if (!agent.available) {
      throw machineFailure("AUTH_AGENT_UNAVAILABLE", sshAgentUnavailableMessage(agent.reason ?? "unavailable"))
    }
    if (options.signal?.aborted) return abortedSshResult()
  }
  const baseOptions: SshBaseOptions = {
    ...(localConfig === undefined ? {} : { localConfig }),
    ...(defaultIdentityFiles.length === 0 ? {} : { defaultIdentityFiles }),
    ...(options.strictHostKeyChecking === undefined ? {} : { strictHostKeyChecking: options.strictHostKeyChecking }),
    ...(options.knownHostsRoot === undefined ? {} : { knownHostsRoot: options.knownHostsRoot }),
  }
  const args = [...sshBaseArgs(machine, ctrlRoot, prepared?.file, baseOptions), remoteCommand]
  return await runSshProcess(args, prepared, options.timeoutMs ?? 20_000, options.maxOutputBytes ?? Number.POSITIVE_INFINITY, options, env)
}

export function classifySshStderr(stderr: string, pinned: boolean, options: { local?: boolean; proxy?: boolean } = {}): MachineErrorCode {
  if (/CTRL_PROXY_ERROR:/u.test(stderr)) return "PROXY_FAILED"
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|changed and you have requested strict checking/iu.test(stderr)) {
    if (pinned) return "HOST_KEY_CHANGED"
    return options.proxy === true ? "PROXY_FAILED" : "HOST_KEY_UNKNOWN"
  }
  if (/Host key verification failed|host key is known for/iu.test(stderr)) {
    if (options.proxy === true) return "PROXY_FAILED"
    return pinned ? "HOST_KEY_CHANGED" : "HOST_KEY_UNKNOWN"
  }
  if (/Load key|bad permissions|UNPROTECTED PRIVATE KEY FILE|Permissions .* are too open|invalid format|error in libcrypto/iu.test(stderr)) {
    return "AUTH_KEY_INVALID"
  }
  if (!options.local && /Could not open a connection to your authentication agent|Error connecting to agent/iu.test(stderr)) {
    return "AUTH_AGENT_UNAVAILABLE"
  }
  if (/Permission denied|Authentication failed|Too many authentication failures|no matching host key type/iu.test(stderr)) {
    return "AUTH_FAILED"
  }
  if (options.proxy === true && /Connection closed by UNKNOWN|Connection closed by remote host|kex_exchange_identification|ProxyCommand/iu.test(stderr)) {
    return "PROXY_FAILED"
  }
  if (/Could not resolve hostname|Connection refused|Connection timed out|Operation timed out|timed out|No route to host|Network is unreachable/iu.test(stderr)) {
    return "MACHINE_OFFLINE"
  }
  return "CONNECTION_LOST"
}

export interface EffectiveProxyInfo {
  hasProxy: boolean
  explicit?: MachineProxy
  fromConfig?: boolean
  proxyCommand?: string
  proxyJump?: string
}

export async function resolveEffectiveProxy(
  machine: Pick<Machine, "host" | "proxy" | "credentialRef">,
  options: { localAuth?: boolean; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<EffectiveProxyInfo> {
  if (machine.proxy !== undefined) return { hasProxy: true, explicit: machine.proxy }
  const localAuth = options.localAuth ?? machine.credentialRef === LOCAL_SSH_AUTH_REF
  if (!localAuth || machine.host === undefined || machine.host === "") return { hasProxy: false }
  const resolved = await resolveLocalSshConfig(machine.host, {
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  if (resolved.proxyCommand === undefined && resolved.proxyJump === undefined) return { hasProxy: false }
  return {
    hasProxy: true,
    fromConfig: true,
    ...(resolved.proxyCommand === undefined ? {} : { proxyCommand: resolved.proxyCommand }),
    ...(resolved.proxyJump === undefined ? {} : { proxyJump: resolved.proxyJump }),
  }
}

export function scrubProxyDiagnostic(text: string, machine: Machine): string {
  const command = machine.proxy?.type === "command" ? machine.proxy.command : ""
  let out = command.length >= 8 ? text.split(command).join("[redacted]") : text
  out = out.replace(/:\/\/[^:@/\s]+:[^@/\s]+@/gu, "://[redacted]@")
  out = out.replace(/([?&](?:pass|passwd|pwd|token|secret)=)[^&\s'"]+/giu, "$1[redacted]")
  return out
}
