import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Machine, MachineErrorCode, MachineHealth, MachineHostKey } from "../shared/machine-types.ts"
import { LOCAL_SSH_AUTH_REF } from "../shared/machine-types.ts"
import { knownHostsAlias, machineCredentialRef, knownHostsFile, readMachineCredential } from "./secrets.ts"
import { encryptedPrivateKey, looksLikePrivateKey } from "./ssh-config.ts"
import { inspectLocalSshEnvironment, localIdentityArgs, localSshEnv, localSshHome, localSshUnavailableMessage, readableLocalConfigPath, resolveLocalSshHostname } from "./ssh-local.ts"
import { inspectSshAgent, runTool, sshAgentUnavailableMessage } from "./ssh-tool.ts"

export { inspectSshAgent, type SshAgentStatus, type SshAgentUnavailableReason } from "./ssh-tool.ts"
export { inspectLocalSshEnvironment, localSshUnavailableMessage, resolveLocalSshHostname, type LocalSshConfigStatus, type LocalSshEnvironmentStatus, type LocalSshIdentityStatus } from "./ssh-local.ts"

export const SSH_CONNECT_TIMEOUT_SEC = 15
export const MAX_PRIVATE_KEY_BYTES = 128 * 1024

export interface MachineFailure extends Error {
  code: MachineErrorCode
}

export function machineFailure(code: MachineErrorCode, message: string): MachineFailure {
  const error = new Error(`${code}: ${message}`) as MachineFailure
  error.name = "MachineFailure"
  error.code = code
  return error
}

export function isMachineFailure(error: unknown): error is MachineFailure {
  return error instanceof Error && error.name === "MachineFailure" && typeof (error as MachineFailure).code === "string"
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function base64Text(value: string): string {
  return Buffer.from(value, "utf8").toString("base64")
}

export function knownHostsEntryName(machine: Pick<Machine, "id">): string {
  return knownHostsAlias(machine.id)
}

export interface HostKeyCandidate {
  algo: string
  key: string
  fingerprint: string
}

export function fingerprintOfKeyBlob(blobBase64: string): string {
  const digest = createHash("sha256").update(Buffer.from(blobBase64, "base64")).digest("base64")
  return `SHA256:${digest.replace(/=+$/u, "")}`
}

const KEY_TYPE_RANK = new Map<string, number>([
  ["ssh-ed25519", 0],
  ["ecdsa-sha2-nistp256", 1],
  ["ecdsa-sha2-nistp384", 2],
  ["ecdsa-sha2-nistp521", 3],
  ["ssh-rsa", 4],
])

export function tcpReach(host: string, port: number, timeoutMs = 5_000): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const started = Date.now()
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ ok, latencyMs: Math.max(0, Date.now() - started), ...(error === undefined ? {} : { error }) })
    }
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => finish(false, "connect timeout"), timeoutMs)
    timer.unref?.()
    socket.once("connect", () => finish(true))
    socket.once("error", (error) => finish(false, error.message))
  })
}

export function validateSshPrivateKey(privateKey: string): string | undefined {
  if (typeof privateKey !== "string" || privateKey.trim() === "") return "private key credential is empty; re-import the private key"
  if (Buffer.byteLength(privateKey, "utf8") > MAX_PRIVATE_KEY_BYTES) return "private key is too large; import a private key within 128 KiB"
  if (!looksLikePrivateKey(privateKey)) return "private key is not a valid OpenSSH or PEM private key; re-import a valid unencrypted private key"
  if (encryptedPrivateKey(privateKey)) return "encrypted private keys are not supported; decrypt the key or use ssh-agent"
  return undefined
}

export function isAuthFailureCode(code: MachineErrorCode | undefined): boolean {
  return code === "AUTH_FAILED" || code === "AUTH_AGENT_UNAVAILABLE" || code === "AUTH_KEY_INVALID" || code === "AUTH_LOCAL_UNAVAILABLE"
}

export async function scanHostKeys(host: string, port: number, timeoutMs = 8_000): Promise<HostKeyCandidate[]> {
  const result = await runTool(
    "ssh-keyscan",
    ["-T", "5", "-p", String(port), "-t", "ed25519,ecdsa,rsa", host],
    timeoutMs,
  )
  if (result.timedOut) throw machineFailure("MACHINE_OFFLINE", `host key scan timed out for ${host}:${port}`)
  const text = result.stdout.toString("utf8")
  const byKey = new Map<string, HostKeyCandidate>()
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const parts = trimmed.split(/\s+/u)
    if (parts.length < 3) continue
    const algo = parts[1] as string
    const key = parts[2] as string
    if (!KEY_TYPE_RANK.has(algo)) continue
    if (!/^[A-Za-z0-9+/=]+$/u.test(key)) continue
    try {
      const fingerprint = fingerprintOfKeyBlob(key)
      byKey.set(`${algo}:${key}`, { algo, key, fingerprint })
    } catch {
      continue
    }
  }
  const candidates = [...byKey.values()]
  candidates.sort((left, right) => (KEY_TYPE_RANK.get(left.algo) ?? 99) - (KEY_TYPE_RANK.get(right.algo) ?? 99))
  if (candidates.length === 0) {
    const detail = result.stderr.toString("utf8").trim() || `ssh-keyscan exited with ${String(result.code)}`
    throw machineFailure("MACHINE_OFFLINE", `could not read host key for ${host}:${port}: ${detail}`)
  }
  return candidates
}

export interface PinnedHostKey {
  name: string
  algo: string
  key: string
  fingerprint: string
}

export function readPinnedHostKey(ctrlRoot: string, machine: Pick<Machine, "id" | "port">): PinnedHostKey | undefined {
  let text: string
  try {
    text = readFileSync(knownHostsFile(ctrlRoot), "utf8")
  } catch {
    return undefined
  }
  const alias = knownHostsAlias(machine.id)
  const entryName = knownHostsEntryName(machine)
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const parts = trimmed.split(/\s+/u)
    if (parts.length < 3) continue
    const name = parts[0] as string
    if (name !== entryName && name !== alias) continue
    const algo = parts[1] as string
    const key = parts[2] as string
    return { name, algo, key, fingerprint: fingerprintOfKeyBlob(key) }
  }
  return undefined
}

export function formatKnownHostsLine(machine: Pick<Machine, "id">, candidate: { algo: string; key: string }): string {
  return `${knownHostsEntryName(machine)} ${candidate.algo} ${candidate.key}\n`
}

export interface WriteKnownHostResult {
  previous?: PinnedHostKey
  line: string
}

export function writeKnownHostsEntry(
  ctrlRoot: string,
  machine: Pick<Machine, "id">,
  candidate: { algo: string; key: string },
): WriteKnownHostResult {
  const file = knownHostsFile(ctrlRoot)
  const alias = knownHostsAlias(machine.id)
  const entryName = knownHostsEntryName(machine)
  let existing = ""
  try {
    existing = readFileSync(file, "utf8")
  } catch {
    existing = ""
  }
  const previous = readPinnedHostKey(ctrlRoot, machine)
  const kept = existing
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trim()
      if (trimmed === "" || trimmed.startsWith("#")) return false
      const parts = trimmed.split(/\s+/u)
      if (parts.length < 3) return false
      return parts[0] !== entryName && parts[0] !== alias
    })
  const line = formatKnownHostsLine(machine, candidate).trimEnd()
  const next = [...kept, line, ""].join("\n")
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  writeFileSync(file, next, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch {}
  return { previous, line }
}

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
}

export function sshBaseArgs(machine: Machine, ctrlRoot: string, keyFile?: string, options: SshBaseOptions = {}): string[] {
  const host = machine.host ?? ""
  const port = machine.port ?? 22
  const username = machine.username ?? ""
  const alias = knownHostsAlias(machine.id)
  const knownHosts = knownHostsFile(ctrlRoot)
  const localMode = keyFile === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
  const args: string[] = []
  if (!localMode) args.push("-F", "/dev/null")
  else if (options.localConfig !== undefined) args.push("-F", options.localConfig)
  args.push(
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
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
  }
  const args = [...sshBaseArgs(machine, ctrlRoot, prepared?.file, baseOptions), remoteCommand]
  return await runSshProcess(args, prepared, options.timeoutMs ?? 20_000, options.maxOutputBytes ?? Number.POSITIVE_INFINITY, options, env)
}

export function classifySshStderr(stderr: string, pinned: boolean, options: { local?: boolean } = {}): MachineErrorCode {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key is known for|changed and you have requested strict checking/iu.test(stderr)) {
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
  if (/Could not resolve hostname|Connection refused|Connection timed out|Operation timed out|timed out|No route to host|Network is unreachable/iu.test(stderr)) {
    return "MACHINE_OFFLINE"
  }
  return "CONNECTION_LOST"
}

export interface ProbeResult {
  os?: string
  arch?: string
  home?: string
  shell?: string
  cwd?: string
}

const PROBE_SCRIPT = [
  "printf '__CTRL_PROBE__\\n'",
  "printf 'os=%s\\n' \"$(uname -s 2>/dev/null)\"",
  "printf 'arch=%s\\n' \"$(uname -m 2>/dev/null)\"",
  "printf 'home=%s\\n' \"$HOME\"",
  "printf 'shell=%s\\n' \"${SHELL:-/bin/sh}\"",
  "printf 'cwd=%s\\n' \"$(pwd 2>/dev/null)\"",
  "printf '__CTRL_PROBE_END__\\n'",
].join("; ")

export function parseProbeOutput(stdout: string): ProbeResult {
  const result: ProbeResult = {}
  const lines = stdout.split(/\r?\n/u)
  let active = false
  for (const line of lines) {
    if (line === "__CTRL_PROBE__") {
      active = true
      continue
    }
    if (line === "__CTRL_PROBE_END__") break
    if (!active) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq)
    const value = line.slice(eq + 1)
    if (key === "os" || key === "arch" || key === "home" || key === "shell" || key === "cwd") {
      result[key] = value
    }
  }
  return result
}

export interface SshProbeOutcome {
  ok: boolean
  exitCode: number | null
  probe?: ProbeResult
  latencyMs: number
  errorCode?: MachineErrorCode
  error?: string
  stderr: string
  localHome?: string
}

export async function probeSshMachine(
  machine: Machine,
  ctrlRoot: string,
  options: { signal?: AbortSignal; timeoutMs?: number; pinned?: boolean; credential?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<SshProbeOutcome> {
  const started = Date.now()
  const pinned = options.pinned ?? readPinnedHostKey(ctrlRoot, machine) !== undefined
  const localMode = options.credential === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
  const homeDir = localSshHome(options.env, options.homeDir)
  let result: SshExecResult
  try {
    result = await execSsh(machine, ctrlRoot, PROBE_SCRIPT, {
      timeoutMs: options.timeoutMs ?? 20_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.credential === undefined ? {} : { credential: options.credential }),
      homeDir,
      ...(options.env === undefined ? {} : { env: options.env }),
      maxOutputBytes: 64 * 1024,
    })
  } catch (error) {
    const failure = isMachineFailure(error) ? error : machineFailure("CONNECTION_LOST", error instanceof Error ? error.message : String(error))
    return { ok: false, exitCode: null, latencyMs: Date.now() - started, errorCode: failure.code, error: failure.message, stderr: "", ...(localMode ? { localHome: homeDir } : {}) }
  }
  const stderr = result.stderr.toString("utf8")
  if (result.aborted) {
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: "CANCELLED", error: "CANCELLED: operation aborted", stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  if (result.timedOut) {
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: "TIMEOUT", error: "TIMEOUT: connection timed out", stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  if (result.exitCode !== 0) {
    const code = classifySshStderr(stderr, pinned, { local: localMode })
    const detail = stderr.trim().split(/\r?\n/u).filter((line) => line.trim() !== "").slice(-2).join(" ") || `ssh exited with ${String(result.exitCode)}`
    const prefix = code === "HOST_KEY_CHANGED"
      ? "host key changed; refusing to connect; verify the machine and re-trust from Machines UI"
      : code === "AUTH_FAILED"
        ? localMode
          ? `local SSH authentication failed; check ~/.ssh/config and default keys under ${homeDir}/.ssh, username and remote authorized_keys, or import a private key`
          : "SSH authentication failed; check local SSH config/default keys, the selected private key, username and remote authorized_keys"
        : code === "AUTH_AGENT_UNAVAILABLE"
          ? sshAgentUnavailableMessage("unavailable")
          : code === "AUTH_KEY_INVALID"
            ? localMode
              ? `local SSH key failed validation or has unsafe permissions; check default keys under ${homeDir}/.ssh (chmod 600) or import a private key`
              : "private key authentication failed; re-import a valid unencrypted private key"
            : code === "MACHINE_OFFLINE"
              ? "machine is unreachable"
              : "SSH connection failed"
    const suffix = isAuthFailureCode(code) ? "" : ` (${detail})`
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: code, error: `${code}: ${prefix}${suffix}`, stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  const probe = parseProbeOutput(result.stdout.toString("utf8"))
  if (probe.os === undefined) {
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: "CONNECTION_LOST", error: "CONNECTION_LOST: probe returned no data", stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  return { ok: true, exitCode: 0, probe, latencyMs: Date.now() - started, stderr }
}

export interface ConnectionTestSteps {
  reach: { ok: boolean; latencyMs?: number; error?: string }
  hostKey: {
    ok: boolean
    state: "trusted" | "needs_trust" | "changed" | "error"
    algo?: string
    fingerprint?: string
    pinnedFingerprint?: string
    error?: string
  }
  auth: { ok: boolean; skipped?: boolean; error?: string }
  probe: { ok: boolean; skipped?: boolean; os?: string; arch?: string; home?: string; shell?: string; cwd?: string; latencyMs?: number; error?: string }
}

export interface ConnectionTestResult {
  state: Machine["state"]
  needsTrust: boolean
  steps: ConnectionTestSteps
  health?: MachineHealth
  hostKey?: MachineHostKey
  errorCode?: MachineErrorCode
  error?: string
  localHome?: string
}

async function checkSshHostKey(
  machine: Machine,
  ctrlRoot: string,
  pinned: PinnedHostKey | undefined,
  steps: ConnectionTestSteps,
  hostOverride?: string,
): Promise<{ ok: true; pinned: PinnedHostKey } | { ok: false; result: ConnectionTestResult }> {
  const host = hostOverride ?? (machine.host as string)
  let candidates: HostKeyCandidate[]
  try {
    candidates = await scanHostKeys(host, machine.port ?? 22)
  } catch (error) {
    const failure = isMachineFailure(error) ? error : machineFailure("MACHINE_OFFLINE", error instanceof Error ? error.message : String(error))
    steps.hostKey = { ok: false, state: "error", error: failure.message, ...(pinned === undefined ? {} : { pinnedFingerprint: pinned.fingerprint }) }
    return { ok: false, result: { state: "offline", needsTrust: false, steps, errorCode: failure.code, error: failure.message } }
  }
  const current = candidates[0] as HostKeyCandidate
  if (pinned === undefined) {
    steps.hostKey = {
      ok: false,
      state: "needs_trust",
      algo: current.algo,
      fingerprint: current.fingerprint,
      error: "HOST_KEY_UNKNOWN: host key is not trusted yet; confirm it from Machines UI",
    }
    return {
      ok: false,
      result: {
        state: "unknown",
        needsTrust: true,
        steps,
        hostKey: { algo: current.algo, fingerprint: current.fingerprint, trustedAt: "" },
        errorCode: "HOST_KEY_UNKNOWN",
        error: "HOST_KEY_UNKNOWN: host key needs human trust confirmation",
      },
    }
  }
  const matchesPinned = candidates.some((candidate) => candidate.key === pinned.key && candidate.algo === pinned.algo)
  if (!matchesPinned) {
    steps.hostKey = {
      ok: false,
      state: "changed",
      algo: current.algo,
      fingerprint: current.fingerprint,
      pinnedFingerprint: pinned.fingerprint,
      error: "HOST_KEY_CHANGED: host key differs from the trusted fingerprint; connection blocked",
    }
    return {
      ok: false,
      result: {
        state: "host_key_changed",
        needsTrust: false,
        steps,
        errorCode: "HOST_KEY_CHANGED",
        error: "HOST_KEY_CHANGED: host key changed; re-confirm from Machines UI",
      },
    }
  }
  steps.hostKey = { ok: true, state: "trusted", algo: pinned.algo, fingerprint: pinned.fingerprint }
  return { ok: true, pinned }
}

function probeFailureResult(
  probe: SshProbeOutcome,
  steps: ConnectionTestSteps,
  pinned: PinnedHostKey,
): ConnectionTestResult {
  const code = probe.errorCode ?? "CONNECTION_LOST"
  if (isAuthFailureCode(code) || code === "HOST_KEY_CHANGED" || code === "HOST_KEY_UNKNOWN") {
    steps.auth = { ok: false, error: probe.error }
    if (code === "HOST_KEY_CHANGED") {
      steps.hostKey = { ...steps.hostKey, ok: false, state: "changed", error: probe.error }
    }
    return {
      state: isAuthFailureCode(code) ? "auth_failed" : "host_key_changed",
      needsTrust: false,
      steps,
      errorCode: code,
      error: probe.error,
      ...(probe.localHome === undefined ? {} : { localHome: probe.localHome }),
    }
  }
  steps.auth = { ok: false, error: probe.error }
  steps.probe = { ok: false, error: probe.error }
  return { state: "offline", needsTrust: false, steps, errorCode: code, error: probe.error, ...(probe.localHome === undefined ? {} : { localHome: probe.localHome }) }
}

export async function testSshConnection(machine: Machine, ctrlRoot: string, options: { signal?: AbortSignal; timeoutMs?: number; homeDir?: string; env?: NodeJS.ProcessEnv } = {}): Promise<ConnectionTestResult> {
  const steps: ConnectionTestSteps = {
    reach: { ok: false },
    hostKey: { ok: false, state: "error" },
    auth: { ok: false, skipped: true },
    probe: { ok: false, skipped: true },
  }
  if (machine.host === undefined || machine.host === "" || machine.username === undefined || machine.username === "") {
    return { state: "offline", needsTrust: false, steps, errorCode: "MACHINE_UNKNOWN", error: "MACHINE_UNKNOWN: machine host/username is missing" }
  }
  const localMode = machine.credentialRef === LOCAL_SSH_AUTH_REF
  const connectHost = localMode
    ? await resolveLocalSshHostname(machine.host, { ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }), ...(options.env === undefined ? {} : { env: options.env }) })
    : machine.host
  const reach = await tcpReach(connectHost, machine.port ?? 22, Math.min(options.timeoutMs ?? 5_000, 8_000))
  steps.reach = { ok: reach.ok, latencyMs: reach.latencyMs, ...(reach.error === undefined ? {} : { error: reach.error }) }
  if (!reach.ok) {
    return { state: "offline", needsTrust: false, steps, errorCode: "MACHINE_OFFLINE", error: `MACHINE_OFFLINE: ${reach.error ?? "cannot reach host"}` }
  }
  const pinned = readPinnedHostKey(ctrlRoot, machine)
  const hostKeyCheck = await checkSshHostKey(machine, ctrlRoot, pinned, steps, connectHost)
  if (!hostKeyCheck.ok) return hostKeyCheck.result
  const probe = await probeSshMachine(machine, ctrlRoot, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
    pinned: true,
  })
  if (!probe.ok) return probeFailureResult(probe, steps, hostKeyCheck.pinned)
  steps.auth = { ok: true }
  steps.probe = { ok: true, latencyMs: probe.latencyMs, ...probe.probe }
  const health: MachineHealth = {
    checkedAt: new Date().toISOString(),
    latencyMs: probe.latencyMs,
    ...(probe.probe?.os === undefined ? {} : { os: probe.probe.os }),
    ...(probe.probe?.arch === undefined ? {} : { arch: probe.probe.arch }),
    ...(probe.probe?.home === undefined ? {} : { home: probe.probe.home }),
    ...(probe.probe?.shell === undefined ? {} : { shell: probe.probe.shell }),
    ...(probe.probe?.cwd === undefined ? {} : { cwd: probe.probe.cwd }),
  }
  return {
    state: "online",
    needsTrust: false,
    steps,
    health,
    hostKey: { algo: hostKeyCheck.pinned.algo, fingerprint: hostKeyCheck.pinned.fingerprint, trustedAt: new Date().toISOString() },
  }
}

export function sshErrorText(error: unknown): string {
  if (isMachineFailure(error)) return error.message
  return error instanceof Error ? error.message : String(error)
}

export function ensureKnownHostsDir(ctrlRoot: string): void {
  const dir = path.dirname(knownHostsFile(ctrlRoot))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
}
