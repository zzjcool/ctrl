import { accessSync, constants, statSync } from "node:fs"
import { userInfo } from "node:os"
import path from "node:path"
import { sshConfigHome } from "./ssh-config.ts"
import { inspectSshAgent, runTool, type SshAgentStatus } from "./ssh-tool.ts"

const DEFAULT_LOCAL_IDENTITY_NAMES = ["id_rsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk", "id_xmss"] as const

export interface LocalSshIdentityStatus {
  name: string
  path: string
  displayPath: string
  exists: boolean
  regularFile: boolean
  readable: boolean
  modeOk: boolean
  usable: boolean
}

export interface LocalSshConfigStatus {
  path: string
  displayPath: string
  exists: boolean
  regularFile: boolean
  readable: boolean
}

export interface LocalSshEnvironmentStatus {
  home: string
  sshDir: string
  config: LocalSshConfigStatus
  identities: LocalSshIdentityStatus[]
  agent: SshAgentStatus
  available: boolean
  hasConfig: boolean
  hasUsableIdentity: boolean
  reason?: "config-unreadable" | "no-identity-or-config"
}

export function localSshHome(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  return path.resolve(homeDir ?? sshConfigHome(env))
}

export function localSshEnv(homeDir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, HOME: homeDir }
}

function statLocalFile(file: string): { exists: boolean; regularFile: boolean; readable: boolean; modeOk: boolean } {
  try {
    const stat = statSync(file)
    let readable = false
    if (stat.isFile()) {
      try {
        accessSync(file, constants.R_OK)
        readable = true
      } catch {}
    }
    return { exists: true, regularFile: stat.isFile(), readable, modeOk: (stat.mode & 0o077) === 0 }
  } catch {
    return { exists: false, regularFile: false, readable: false, modeOk: false }
  }
}

export function readableLocalConfigPath(homeDir: string): string | undefined {
  const configPath = path.join(homeDir, ".ssh", "config")
  const info = statLocalFile(configPath)
  return info.exists && info.regularFile && info.readable ? configPath : undefined
}

function defaultLocalIdentityFiles(homeDir: string): string[] {
  const sshDir = path.join(homeDir, ".ssh")
  const files: string[] = []
  for (const name of DEFAULT_LOCAL_IDENTITY_NAMES) {
    const file = path.join(sshDir, name)
    const info = statLocalFile(file)
    if (info.exists && info.regularFile) files.push(file)
  }
  return files
}

function passwdHomeDir(): string | undefined {
  try {
    return path.resolve(userInfo().homedir)
  } catch {
    return undefined
  }
}

export function localIdentityArgs(homeDir: string): string[] {
  if (passwdHomeDir() === path.resolve(homeDir)) return []
  return defaultLocalIdentityFiles(homeDir)
}

export async function inspectLocalSshEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  timeoutMs = 4_000,
): Promise<LocalSshEnvironmentStatus> {
  const home = localSshHome(env, homeDir)
  const sshDir = path.join(home, ".ssh")
  const configPath = path.join(sshDir, "config")
  const configInfo = statLocalFile(configPath)
  const config: LocalSshConfigStatus = {
    path: configPath,
    displayPath: "~/.ssh/config",
    exists: configInfo.exists,
    regularFile: configInfo.regularFile,
    readable: configInfo.readable,
  }
  const identities: LocalSshIdentityStatus[] = DEFAULT_LOCAL_IDENTITY_NAMES.map((name) => {
    const file = path.join(sshDir, name)
    const info = statLocalFile(file)
    return {
      name,
      path: file,
      displayPath: `~/.ssh/${name}`,
      exists: info.exists,
      regularFile: info.regularFile,
      readable: info.readable,
      modeOk: info.modeOk,
      usable: info.exists && info.regularFile && info.readable && info.modeOk,
    }
  })
  const agent = await inspectSshAgent(env, timeoutMs)
  const hasConfig = config.exists && config.regularFile && config.readable
  const hasUsableIdentity = identities.some((identity) => identity.usable)
  const hasIdentityFile = identities.some((identity) => identity.exists && identity.regularFile)
  const available = hasConfig || hasIdentityFile || agent.available
  const reason = available ? undefined : config.exists && !hasConfig ? "config-unreadable" : "no-identity-or-config"
  return {
    home,
    sshDir,
    config,
    identities,
    agent,
    available,
    hasConfig,
    hasUsableIdentity,
    ...(reason === undefined ? {} : { reason }),
  }
}

export function localSshUnavailableMessage(status: LocalSshEnvironmentStatus): string {
  if (status.reason === "config-unreadable") {
    return `local SSH config ${status.config.path} is not readable and no default SSH key was found under ${status.sshDir} (ctrl HOME is ${status.home}); fix permissions or place a key at ${status.sshDir}/id_rsa, or import a private key`
  }
  return `no SSH config or default SSH key was found under ${status.sshDir} (ctrl HOME is ${status.home}); place your key/config in ${status.sshDir} (for example id_rsa or config), or import a private key`
}

export interface LocalSshResolvedConfig {
  hostname: string
  proxyCommand?: string
  proxyJump?: string
}

export async function resolveLocalSshConfig(
  host: string,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<LocalSshResolvedConfig> {
  const home = localSshHome(options.env, options.homeDir)
  const env = localSshEnv(home, options.env)
  const configPath = readableLocalConfigPath(home)
  if (configPath === undefined) return { hostname: host }
  const args = ["-G", "-F", configPath, "-o", "BatchMode=yes", "--", host]
  const result = await runTool("ssh", args, options.timeoutMs ?? 4_000, env)
  if (result.timedOut || result.code !== 0) return { hostname: host }
  let hostname = host
  let proxyCommand: string | undefined
  let proxyJump: string | undefined
  for (const line of result.stdout.toString("utf8").split(/\r?\n/u)) {
    if (line.startsWith("hostname ")) {
      const value = line.slice("hostname ".length).trim()
      if (value !== "" && value.length <= 255 && !/[\s\u0000-\u001f\u007f]/u.test(value)) hostname = value
      continue
    }
    if (line.startsWith("proxycommand ")) {
      const value = line.slice("proxycommand ".length).trim()
      if (value !== "" && value.length <= 2048 && value.toLowerCase() !== "none" && !/[\u0000-\u001f\u007f]/u.test(value)) proxyCommand = value
      continue
    }
    if (line.startsWith("proxyjump ")) {
      const value = line.slice("proxyjump ".length).trim()
      if (value !== "" && value.length <= 512 && value.toLowerCase() !== "none" && !/[\s\u0000-\u001f\u007f]/u.test(value)) proxyJump = value
    }
  }
  return {
    hostname,
    ...(proxyCommand === undefined ? {} : { proxyCommand }),
    ...(proxyJump === undefined ? {} : { proxyJump }),
  }
}

export async function resolveLocalSshHostname(
  host: string,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string> {
  return (await resolveLocalSshConfig(host, options)).hostname
}
