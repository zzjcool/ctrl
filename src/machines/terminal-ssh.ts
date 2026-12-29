import { createHash } from "node:crypto"
import { accessSync, chmodSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import type { Machine, MachineErrorCode } from "../shared/machine-types.ts"
import { LOCAL_SSH_AUTH_REF } from "../shared/machine-types.ts"
import { readMachineCredential, machineCredentialRef, machineProxyPasswordRef } from "./secrets.ts"
import { machineFailure, validateSshPrivateKey } from "./ssh-core.ts"
import { type SshBaseOptions, classifySshStderr, scrubProxyDiagnostic, sshBaseArgs } from "./ssh-exec.ts"
import { inspectLocalSshEnvironment, localIdentityArgs, localSshHome, localSshUnavailableMessage, readableLocalConfigPath } from "./ssh-local.ts"
import { inspectSshAgent, sshAgentUnavailableMessage } from "./ssh-tool.ts"

export interface TerminalTargetOptions {
  ctrlRoot: string
  env: NodeJS.ProcessEnv
  homeDir?: string
}

export interface TerminalTarget {
  argv: string[]
  env: NodeJS.ProcessEnv
  cwd?: string
  cleanup: () => void
}

interface PreparedKey {
  file: string
  dir: string
}

interface SshAuthSetup {
  keyFile?: string
  localConfig?: string
  defaultIdentityFiles: string[]
  authFingerprint: string
  cleanup: () => void
}

const LOCAL_ENV_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"] as const

const SSH_ENV_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "SSH_AUTH_SOCK", "SSH_AGENT_PID"] as const

const TERMINAL_FAILURE_PATTERN = /Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|changed and you have requested strict checking|host key is known for|Connection refused|Could not resolve|Connection timed out|Operation timed out|ProxyCommand|ProxyJump|CTRL_PROXY_ERROR|Connection closed|Connection reset|kex_exchange|Network is unreachable|No route to host|Host is unreachable|Name or service not known|Load key|bad permissions|UNPROTECTED PRIVATE KEY FILE|Permissions .* are too open|error in libcrypto|Could not open a connection to your authentication agent|Error connecting to agent|ssh-agent|Authentication failed|Too many authentication failures|no matching host key type/iu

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

function prepareKeyFile(value: string): PreparedKey {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-tkey-"))
  try { chmodSync(dir, 0o700) } catch {}
  const file = path.join(dir, "id")
  writeFileSync(file, value.endsWith("\n") ? value : `${value}\n`, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch {}
  return { file, dir }
}

function cleanupKeyFile(prepared: PreparedKey | undefined): void {
  if (prepared === undefined) return
  try {
    rmSync(prepared.dir, { recursive: true, force: true })
  } catch {}
}

function isExecutableFile(file: string): boolean {
  if (!path.isAbsolute(file) || file.includes("\u0000")) return false
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function chooseLocalShell(env: NodeJS.ProcessEnv): string {
  const preferred = typeof env.SHELL === "string" ? env.SHELL : ""
  if (isExecutableFile(preferred)) return preferred
  if (isExecutableFile("/bin/bash")) return "/bin/bash"
  return "/bin/sh"
}

function localShellArgv(shell: string): string[] {
  const name = path.basename(shell)
  return name === "bash" || name === "zsh" ? [shell, "-l"] : [shell]
}

function localShellEnv(shell: string, source: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of LOCAL_ENV_KEYS) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  env.HOME = home
  env.SHELL = shell
  env.TERM = "xterm-256color"
  env.COLORTERM = "truecolor"
  return env
}

function sshTerminalEnv(homeDir: string, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SSH_ENV_KEYS) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  env.HOME = homeDir
  env.TERM = "xterm-256color"
  env.COLORTERM = "truecolor"
  return env
}

function localTerminalTarget(options: TerminalTargetOptions): TerminalTarget {
  const shell = chooseLocalShell(options.env)
  const homeValue = options.env.HOME
  const home = typeof homeValue === "string" && homeValue !== "" ? homeValue : homedir()
  const env = localShellEnv(shell, options.env, home)
  return {
    argv: localShellArgv(shell),
    env,
    cwd: home,
    cleanup: () => undefined,
  }
}

function localAuthFingerprint(homeDir: string, localConfig: string | undefined, defaultIdentityFiles: string[]): string {
  const identityDigest = [...new Set(defaultIdentityFiles)].sort().map((file) => `${file}:${fileContentDigest(file)}`).join("|")
  const configDigest = localConfig === undefined ? "none" : `${localConfig}:${fileContentDigest(localConfig)}`
  return sha256Hex(`local\u0000${homeDir}\u0000${configDigest}\u0000${identityDigest}`)
}

async function resolveSshAuth(machine: Machine, ctrlRoot: string, homeDir: string, env: NodeJS.ProcessEnv): Promise<SshAuthSetup> {
  const localMode = machine.credentialRef === LOCAL_SSH_AUTH_REF
  const usesKey = !localMode && machine.credentialRef !== undefined && machine.credentialRef !== ""
  if (usesKey) {
    const credential = readMachineCredential(ctrlRoot, machine.credentialRef ?? machineCredentialRef(machine.id))
    if (credential === undefined) {
      throw machineFailure("AUTH_KEY_INVALID", "private key credential is missing or unreadable; re-import the private key")
    }
    const invalid = validateSshPrivateKey(credential)
    if (invalid !== undefined) throw machineFailure("AUTH_KEY_INVALID", invalid)
    const prepared = prepareKeyFile(credential)
    return {
      keyFile: prepared.file,
      defaultIdentityFiles: [],
      authFingerprint: sha256Hex(`key\u0000${credential}`),
      cleanup: () => cleanupKeyFile(prepared),
    }
  }
  if (localMode) {
    const status = await inspectLocalSshEnvironment(env, homeDir)
    if (!status.available) {
      throw machineFailure("AUTH_LOCAL_UNAVAILABLE", localSshUnavailableMessage(status))
    }
    const localConfig = readableLocalConfigPath(homeDir)
    const defaultIdentityFiles = localIdentityArgs(homeDir)
    return {
      ...(localConfig === undefined ? {} : { localConfig }),
      defaultIdentityFiles,
      authFingerprint: localAuthFingerprint(homeDir, localConfig, defaultIdentityFiles),
      cleanup: () => undefined,
    }
  }
  const agent = await inspectSshAgent(env)
  if (!agent.available) {
    throw machineFailure("AUTH_AGENT_UNAVAILABLE", sshAgentUnavailableMessage(agent.reason ?? "unavailable"))
  }
  return {
    defaultIdentityFiles: [],
    authFingerprint: sha256Hex(`agent\u0000${env.SSH_AUTH_SOCK ?? ""}`),
    cleanup: () => undefined,
  }
}

function terminalSshArgv(machine: Machine, ctrlRoot: string, setup: SshAuthSetup, proxyPasswordDigest: string): string[] {
  const baseOptions: SshBaseOptions = {
    ...(setup.localConfig === undefined ? {} : { localConfig: setup.localConfig }),
    ...(setup.defaultIdentityFiles.length === 0 ? {} : { defaultIdentityFiles: setup.defaultIdentityFiles }),
    reuse: false,
    authFingerprint: setup.authFingerprint,
    proxyPasswordDigest,
  }
  const argv = ["ssh", ...sshBaseArgs(machine, ctrlRoot, setup.keyFile, baseOptions)]
  const separator = argv.lastIndexOf("--")
  const additions = ["-tt", "-o", "EscapeChar=none"]
  if (separator === -1) argv.push(...additions)
  else argv.splice(separator, 0, ...additions)
  return argv
}

async function sshTerminalTarget(
  machine: Machine,
  options: TerminalTargetOptions,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<TerminalTarget> {
  const socks5 = machine.proxy?.type === "socks5" ? machine.proxy : undefined
  const proxyPassword = socks5 === undefined ? undefined : readMachineCredential(options.ctrlRoot, machineProxyPasswordRef(machine.id))
  if (socks5 !== undefined && proxyPassword !== undefined && proxyPassword !== "") {
    env.CTRL_SOCKS5_USER = socks5.username ?? ""
    env.CTRL_SOCKS5_PASSWORD = proxyPassword
  }
  const proxyPasswordDigest = socks5 === undefined ? "" : sha256Hex(proxyPassword ?? "")
  const setup = await resolveSshAuth(machine, options.ctrlRoot, homeDir, env)
  try {
    const argv = terminalSshArgv(machine, options.ctrlRoot, setup, proxyPasswordDigest)
    return { argv, env, cleanup: setup.cleanup }
  } catch (error) {
    setup.cleanup()
    throw error
  }
}

export async function prepareTerminalTarget(machine: Machine, options: TerminalTargetOptions): Promise<TerminalTarget> {
  if (machine.policy.disabled) throw machineFailure("MACHINE_DISABLED", "machine is disabled")
  if (machine.kind === "local") return localTerminalTarget(options)
  if (machine.kind !== "ssh" || machine.host === undefined || machine.host.trim() === "") {
    throw machineFailure("MACHINE_UNKNOWN", "not an SSH machine")
  }
  const homeDir = localSshHome(options.env, options.homeDir)
  const env = sshTerminalEnv(homeDir, options.env)
  return sshTerminalTarget(machine, options, env, homeDir)
}

function terminalFailureSummary(tail: string, machine: Machine): string {
  const scrubbed = scrubProxyDiagnostic(tail, machine).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
  const lines = scrubbed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "")
  const matching = [...lines].reverse().find((line) => TERMINAL_FAILURE_PATTERN.test(line))
  const chosen = matching ?? lines[lines.length - 1] ?? "SSH connection failed"
  const compact = chosen.replace(/\s+/gu, " ")
  return compact.length <= 240 ? compact : `${compact.slice(0, 237)}...`
}

export function classifyTerminalFailure(
  exitCode: number | null,
  tail: string,
  machine: Machine,
  options?: { local?: boolean; proxy?: boolean },
): { code: MachineErrorCode; message: string } | undefined {
  if (exitCode !== 255) return undefined
  if (!TERMINAL_FAILURE_PATTERN.test(tail)) return undefined
  const local = options?.local ?? machine.credentialRef === LOCAL_SSH_AUTH_REF
  const proxy = options?.proxy === true || machine.proxy !== undefined
  const changed = /REMOTE HOST IDENTIFICATION HAS CHANGED|changed and you have requested strict checking/iu.test(tail)
  const pinned = machine.hostKey !== undefined || changed
  const code = classifySshStderr(tail, pinned, { local, proxy })
  return { code, message: `${code}: ${terminalFailureSummary(tail, machine)}` }
}
