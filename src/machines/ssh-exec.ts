import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import net from "node:net"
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
import { formatForwardTargetHost } from "./port-forward-config.ts"

export const SSH_CONTROL_PERSIST_SEC = 120
export const SSH_CONTROL_PATH_MAX = 100
const SSH_CONTROL_HASH_LENGTH = 32
const LOCAL_IDENTITY_FINGERPRINT_NAMES = ["id_rsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk", "id_xmss"] as const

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
  reuse?: boolean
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

export interface SshLocalForwardSpec {
  localPort: number
  targetHost: string
  targetPort: number
}

export interface SshBaseOptions {
  localConfig?: string
  defaultIdentityFiles?: string[]
  strictHostKeyChecking?: "yes" | "accept-new"
  knownHostsRoot?: string
  reuse?: boolean
  controlPersistSec?: number
  authFingerprint?: string
  proxyPasswordDigest?: string
  clearAllForwardings?: boolean
  localForward?: SshLocalForwardSpec
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

function fileContentDigest(file: string): string {
  try {
    return sha256Hex(readFileSync(file))
  } catch {
    return "missing"
  }
}

export function sshControlDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0
  const base = process.platform === "win32" ? tmpdir() : "/tmp"
  return path.join(base, `ctrl-ssh-mux-${uid}`)
}

export function ensureSshControlDir(): string | undefined {
  const dir = sshControlDir()
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return undefined
    if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
    return dir
  } catch {
    return undefined
  }
}

export function sshControlPath(machine: Machine, ctrlRoot: string, options: SshBaseOptions = {}): string {
  const proxy = machine.proxy
  const proxyDescriptor =
    proxy === undefined
      ? null
      : proxy.type === "jump"
        ? { type: "jump", jump: proxy.jump }
        : proxy.type === "command"
          ? { type: "command", commandDigest: sha256Hex(proxy.command) }
          : { type: "socks5", host: proxy.host, port: proxy.port, usernameDigest: sha256Hex(proxy.username ?? "") }
  const knownRoot = options.knownHostsRoot ?? ctrlRoot
  const payload = {
    version: 1,
    machineId: machine.id,
    host: machine.host ?? "",
    port: machine.port ?? 22,
    username: machine.username ?? "",
    credentialRef: machine.credentialRef ?? "",
    authFingerprint: options.authFingerprint ?? "",
    proxy: proxyDescriptor,
    proxyPasswordDigest: options.proxyPasswordDigest ?? "",
    knownHostsRoot: path.resolve(knownRoot),
    knownHostsFile: knownHostsFile(knownRoot),
    hostKeyAlias: knownHostsAlias(machine.id),
    strictHostKeyChecking: options.strictHostKeyChecking ?? "yes",
    localConfig: options.localConfig ?? "",
    defaultIdentityFiles: options.defaultIdentityFiles ?? [],
  }
  const hash = sha256Hex(JSON.stringify(payload)).slice(0, SSH_CONTROL_HASH_LENGTH)
  return path.join(sshControlDir(), hash)
}

export async function removeStaleSshControlSocket(controlPath: string): Promise<boolean> {
  let stat
  try {
    stat = lstatSync(controlPath)
  } catch {
    return false
  }
  if (stat.isSymbolicLink() || stat.isDirectory()) return false
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false
  if (stat.isSocket()) {
    const live = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ path: controlPath })
      const timer = setTimeout(() => {
        socket.destroy()
        resolve(true)
      }, 150)
      timer.unref?.()
      socket.once("connect", () => {
        clearTimeout(timer)
        socket.destroy()
        resolve(true)
      })
      socket.once("error", () => {
        clearTimeout(timer)
        resolve(false)
      })
    })
    if (live) return false
  } else if (!stat.isFile()) {
    return false
  }
  try {
    unlinkSync(controlPath)
    return true
  } catch {
    return false
  }
}

export function isSshMuxFailure(stderr: string): boolean {
  return /ControlSocket|ControlPath|multiplex|mux_client_|muxserver_/iu.test(stderr)
}

function localAuthFingerprint(homeDir: string, localConfig: string | undefined, defaultIdentityFiles: string[]): string {
  const identityPaths = new Set(defaultIdentityFiles)
  for (const name of LOCAL_IDENTITY_FINGERPRINT_NAMES) identityPaths.add(path.join(homeDir, ".ssh", name))
  const identityDigest = [...identityPaths].sort().map((file) => `${file}:${fileContentDigest(file)}`).join("|")
  const configDigest = localConfig === undefined ? "none" : `${localConfig}:${fileContentDigest(localConfig)}`
  return sha256Hex(`local\u0000${homeDir}\u0000${configDigest}\u0000${identityDigest}`)
}

async function runExecSsh(
  machine: Machine,
  ctrlRoot: string,
  baseOptions: SshBaseOptions,
  reuse: boolean,
  remoteCommand: string,
  keyFile: string | undefined,
  timeoutMs: number,
  maxOutputBytes: number,
  options: SshExecOptions,
  env: NodeJS.ProcessEnv,
): Promise<SshExecResult> {
  const buildArgs = (reuseEnabled: boolean): string[] => [...sshBaseArgs(machine, ctrlRoot, keyFile, { ...baseOptions, reuse: reuseEnabled }), remoteCommand]
  let result = await runSshProcess(buildArgs(reuse), timeoutMs, maxOutputBytes, options, env)
  if (reuse && !result.aborted && !result.timedOut && result.exitCode === 255 && options.signal?.aborted !== true) {
    const stderrText = result.stderr.toString("utf8")
    if (isSshMuxFailure(stderrText)) {
      await removeStaleSshControlSocket(sshControlPath(machine, ctrlRoot, baseOptions))
      result = await runSshProcess(buildArgs(false), timeoutMs, maxOutputBytes, options, env)
    }
  }
  return result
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
  else args.push("-F", options.localConfig ?? "/dev/null")
  args.push(...proxySshArgs(machine.proxy))
  const forward = options.localForward
  const reuse = forward === undefined && options.reuse !== false
  const controlPath = reuse ? sshControlPath(machine, ctrlRoot, options) : undefined
  const persistSec = Math.max(1, Math.floor(options.controlPersistSec ?? SSH_CONTROL_PERSIST_SEC))
  const clearAll = forward !== undefined ? false : options.clearAllForwardings !== false
  args.push(
    "-o", "BatchMode=yes",
    "-o", `StrictHostKeyChecking=${options.strictHostKeyChecking ?? "yes"}`,
    "-o", `UserKnownHostsFile=${knownHosts}`,
    "-o", "GlobalKnownHostsFile=none",
    "-o", `HostKeyAlias=${alias}`,
    "-o", `ClearAllForwardings=${clearAll ? "yes" : "no"}`,
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "PermitLocalCommand=no",
    "-o", "SendEnv=-*",
    "-o", `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SEC}`,
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "LogLevel=ERROR",
    ...(controlPath === undefined
      ? ["-o", "ControlMaster=no", "-o", "ControlPath=none"]
      : ["-o", "ControlMaster=auto", "-o", `ControlPath=${controlPath}`, "-o", `ControlPersist=${persistSec}`]),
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
  if (forward !== undefined) {
    args.push(
      "-N",
      "-o", "ExitOnForwardFailure=yes",
      "-L", `127.0.0.1:${forward.localPort}:${formatForwardTargetHost(forward.targetHost)}:${forward.targetPort}`,
    )
  }
  args.push("-p", String(port), "-l", username, "--", host)
  return args
}

export function sshForwardArgs(
  machine: Machine,
  ctrlRoot: string,
  keyFile: string | undefined,
  forward: SshLocalForwardSpec,
  options: SshBaseOptions = {},
): string[] {
  return sshBaseArgs(machine, ctrlRoot, keyFile, { ...options, reuse: false, clearAllForwardings: false, localForward: forward })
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
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (state.settled) return
      state.settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      resolve(buildSshResult(state, code, signal))
    }
    child.stdout?.on("data", (chunk: Buffer) => consumeSshChunk(state, chunk, "out", maxOutputBytes, options))
    child.stderr?.on("data", (chunk: Buffer) => consumeSshChunk(state, chunk, "err", maxOutputBytes, options))
    child.once("error", (error) => {
      if (state.settled) return
      state.settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      reject(machineFailure("CONNECTION_LOST", error.message))
    })
    child.once("exit", (code, signal) => {
      if (!state.timedOut && !state.aborted) return
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
      finish(code, signal as NodeJS.Signals | null)
    })
    child.once("close", (code, signal) => {
      finish(code, signal as NodeJS.Signals | null)
    })
    try {
      child.stdin?.on("error", () => undefined)
      if (options.input !== undefined) child.stdin?.end(options.input)
      else child.stdin?.end()
    } catch {}
  })
}

export interface SshPreparedInvocation {
  keyFile?: string
  env: NodeJS.ProcessEnv
  baseOptions: SshBaseOptions
  localMode: boolean
  cleanup: () => void
}

export async function prepareSshInvocation(
  machine: Machine,
  ctrlRoot: string,
  options: SshExecOptions = {},
): Promise<SshPreparedInvocation> {
  if (machine.kind !== "ssh" || machine.host === undefined || machine.host === "") {
    throw machineFailure("MACHINE_UNKNOWN", "not an SSH machine")
  }
  const localMode = options.credential === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
  const usesKey = options.credential !== undefined || (!localMode && machine.credentialRef !== undefined && machine.credentialRef !== "")
  const homeDir = localSshHome(options.env, options.homeDir)
  const env = localSshEnv(homeDir, options.env)
  const socks5 = machine.proxy?.type === "socks5" ? machine.proxy : undefined
  const proxyPassword = socks5 === undefined ? undefined : options.proxyPassword ?? readMachineCredential(ctrlRoot, machineProxyPasswordRef(machine.id))
  if (socks5 !== undefined && proxyPassword !== undefined && proxyPassword !== "") {
    env.CTRL_SOCKS5_USER = socks5.username ?? ""
    env.CTRL_SOCKS5_PASSWORD = proxyPassword
  }
  const proxyPasswordDigest = socks5 === undefined ? "" : sha256Hex(proxyPassword ?? "")
  let authFingerprint = ""
  let prepared: PreparedKey | undefined
  let localConfig: string | undefined
  let defaultIdentityFiles: string[] = []
  try {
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
      authFingerprint = sha256Hex(`key\u0000${credential}`)
    } else if (localMode) {
      const status = await inspectLocalSshEnvironment(env, homeDir)
      if (!status.available) {
        throw machineFailure("AUTH_LOCAL_UNAVAILABLE", localSshUnavailableMessage(status))
      }
      localConfig = readableLocalConfigPath(homeDir)
      defaultIdentityFiles = localIdentityArgs(homeDir)
      authFingerprint = localAuthFingerprint(homeDir, localConfig, defaultIdentityFiles)
    } else {
      const agent = await inspectSshAgent(env)
      if (!agent.available) {
        throw machineFailure("AUTH_AGENT_UNAVAILABLE", sshAgentUnavailableMessage(agent.reason ?? "unavailable"))
      }
      authFingerprint = sha256Hex(`agent\u0000${env.SSH_AUTH_SOCK ?? ""}`)
    }
  } catch (error) {
    cleanupKeyFile(prepared)
    throw error
  }
  const reuseAllowed = options.reuse !== false && options.strictHostKeyChecking !== "accept-new" && (options.knownHostsRoot === undefined || path.resolve(options.knownHostsRoot) === path.resolve(ctrlRoot))
  const reuse = reuseAllowed && ensureSshControlDir() !== undefined
  const baseOptions: SshBaseOptions = {
    ...(localConfig === undefined ? {} : { localConfig }),
    ...(defaultIdentityFiles.length === 0 ? {} : { defaultIdentityFiles }),
    ...(options.strictHostKeyChecking === undefined ? {} : { strictHostKeyChecking: options.strictHostKeyChecking }),
    ...(options.knownHostsRoot === undefined ? {} : { knownHostsRoot: options.knownHostsRoot }),
    reuse,
    authFingerprint,
    proxyPasswordDigest,
  }
  return {
    ...(prepared === undefined ? {} : { keyFile: prepared.file }),
    env,
    baseOptions,
    localMode,
    cleanup: () => cleanupKeyFile(prepared),
  }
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
  const prepared = await prepareSshInvocation(machine, ctrlRoot, options)
  if (options.signal?.aborted) {
    prepared.cleanup()
    return abortedSshResult()
  }
  const reuse = prepared.baseOptions.reuse !== false
  const timeoutMs = options.timeoutMs ?? 20_000
  const maxOutputBytes = options.maxOutputBytes ?? Number.POSITIVE_INFINITY
  try {
    return await runExecSsh(machine, ctrlRoot, prepared.baseOptions, reuse, remoteCommand, prepared.keyFile, timeoutMs, maxOutputBytes, options, prepared.env)
  } finally {
    prepared.cleanup()
  }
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
