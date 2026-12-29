export const LOCAL_MACHINE_ID = "local"

export const MACHINE_NAME_MAX = 80

export const MACHINE_TAGS_MAX = 12

export const MACHINE_FORWARDS_MAX = 16

export const MACHINE_FORWARD_LABEL_MAX = 64

export const MACHINE_ERROR_CODES = [
  "MACHINE_UNKNOWN",
  "MACHINE_DISABLED",
  "MACHINE_OFFLINE",
  "AUTH_FAILED",
  "AUTH_AGENT_UNAVAILABLE",
  "AUTH_KEY_INVALID",
  "AUTH_LOCAL_UNAVAILABLE",
  "HOST_KEY_UNKNOWN",
  "HOST_KEY_CHANGED",
  "PROXY_FAILED",
  "PERMISSION_DENIED",
  "ROOT_NOT_FOUND",
  "PATH_DENIED",
  "CONNECTION_LOST",
  "TIMEOUT",
  "CANCELLED",
  "OUTPUT_TRUNCATED",
  "UNSUPPORTED",
] as const

export type MachineErrorCode = (typeof MACHINE_ERROR_CODES)[number]

export const LOCAL_SSH_AUTH_REF = "auth://local"

export type MachineKind = "local" | "ssh"

export type MachineState = "unknown" | "online" | "offline" | "auth_failed" | "host_key_changed" | "disabled"

export interface MachineAuth {
  type: "agent" | "local" | "key" | "secret-ref"
  ref?: string
}

export interface MachinePolicy {
  disabled: boolean
  allowedRoleIds: string[]
}

export interface MachineHealth {
  checkedAt: string
  latencyMs?: number
  os?: string
  arch?: string
  home?: string
  shell?: string
  cwd?: string
}

export interface MachineHostKey {
  algo: string
  fingerprint: string
  trustedAt: string
}

export interface MachineProxyJump {
  type: "jump"
  jump: string
}

export interface MachineProxyCommand {
  type: "command"
  command: string
}

export interface MachineProxySocks5 {
  type: "socks5"
  host: string
  port: number
  username?: string
  hasPassword?: boolean
}

export type MachineProxy = MachineProxyJump | MachineProxyCommand | MachineProxySocks5

export interface MachineForward {
  id: string
  label?: string
  localPort: number
  targetHost: string
  targetPort: number
  autoStart: boolean
}

export type PortForwardState = "stopped" | "starting" | "running" | "error"

export interface PortForwardRuntime {
  state: PortForwardState
  pid?: number
  lastError?: string
  errorCode?: string
  since: string
  lastAttempt?: string
  attempts: number
  nextRetryAt?: string
}

export interface Machine {
  id: string
  name: string
  kind: MachineKind
  host?: string
  port?: number
  username?: string
  auth?: MachineAuth
  credentialRef?: string
  hasCredential?: boolean
  credentialHint?: string
  proxy?: MachineProxy
  forwards?: MachineForward[]
  tags: string[]
  policy: MachinePolicy
  state: MachineState
  health?: MachineHealth
  hostKey?: MachineHostKey
  createdAt: string
  updatedAt: string
  builtin?: boolean
}

export function localMachine(now: string = new Date(0).toISOString()): Machine {
  return {
    id: LOCAL_MACHINE_ID,
    name: "本机",
    kind: "local",
    tags: [],
    policy: { disabled: false, allowedRoleIds: [] },
    state: "online",
    createdAt: now,
    updatedAt: now,
    builtin: true,
  }
}

export function maskFingerprint(fingerprint: string | undefined): string | undefined {
  if (fingerprint === undefined || fingerprint === "") return fingerprint
  const colon = fingerprint.indexOf(":")
  if (colon !== -1 && colon <= 12) {
    const head = fingerprint.slice(0, Math.min(colon + 9, fingerprint.length))
    return `${head}…${fingerprint.slice(-4)}`
  }
  if (fingerprint.length <= 10) return "••••"
  return `${fingerprint.slice(0, 8)}…${fingerprint.slice(-4)}`
}

export function maskSecretTail(secret: string | undefined): string {
  if (secret === undefined || secret.length === 0) return "••••"
  const trimmed = secret.trimEnd()
  if (trimmed.length <= 4) return "••••"
  return `••••${trimmed.slice(-4)}`
}

export function validateRemoteAbsolutePath(value: string): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "path must be a non-empty string"
  if (value.length > 4096) return "path is too long"
  if (value.includes("\u0000") || /[\u0000-\u001f\u007f]/u.test(value)) return "path contains control characters"
  if (!value.startsWith("/")) return "path must be an absolute remote path"
  return undefined
}

export function cleanRemotePath(base: string, input: string): string {
  const joined = input.startsWith("/") ? input : `${base.replace(/\/+$/u, "")}/${input}`
  const parts = joined.split("/")
  const stack: string[] = []
  for (const part of parts) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      stack.pop()
      continue
    }
    stack.push(part)
  }
  return `/${stack.join("/")}`
}

export const REMOTE_DEVELOPER_PROMPT = [
  "你在远端开发机上工作：所有 read/write/edit/bash/grep/find/ls 都在绑定的机器工作目录执行，失败不会回落本机。",
  "先探查环境与代码再修改；远端读写与命令均以 SSH 登录用户的 OS 权限运行。",
  "不要读取 ctrl 本机的数据、密钥或 .ctrl 目录；不要切换机器或回本机执行；不要尝试管理机器或信任主机密钥。",
  "改完在远端运行测试并在交付中附机器、cwd、测试数字与证据；交付默认纯文本。",
].join("\n")

export const READ_ONLY_INSPECTOR_PROMPT = [
  "你是只读巡检：只能使用 read/grep/find/ls（以及只调用这四个工具的 codemode），不修改任何文件、不执行 shell 命令。",
  "只观察日志、配置、版本与目录结构，结论必须附证据（文件路径/行号或命令输出）；需要执行诊断命令时说明这超出本角色权限。",
  "交付默认纯文本：结论 + 证据 + 未决项。",
].join("\n")

export const LOCAL_ASSISTANT_PROMPT = [
  "你在本机工作区工作，保持现有本机助手体验：先读后改、小步验证、交付纯文本。",
  "你没有远程机器权限；需要远程能力时请由人类创建/选择远程角色。",
].join("\n")

export interface RoleTemplate {
  id: string
  name: string
  description: string
  systemPrompt: string
  workdir: string
  builtinPreset: boolean
}

export function roleTemplates(): RoleTemplate[] {
  return [
    {
      id: "preset-local-assistant",
      name: "本机助手",
      description: "本机工作区助手；仅本机，不启用远程机器",
      systemPrompt: LOCAL_ASSISTANT_PROMPT,
      workdir: "",
      builtinPreset: true,
    },
    {
      id: "preset-remote-developer",
      name: "远程开发者",
      description: "在角色绑定的远程开发/测试机上读写文件、跑测试与构建；机器在角色里绑定",
      systemPrompt: REMOTE_DEVELOPER_PROMPT,
      workdir: "",
      builtinPreset: true,
    },
    {
      id: "preset-read-only-inspector",
      name: "只读巡检",
      description: "只读查看角色绑定的远程机器上的日志、配置与目录；无 write/edit/bash",
      systemPrompt: READ_ONLY_INSPECTOR_PROMPT,
      workdir: "",
      builtinPreset: true,
    },
  ]
}
